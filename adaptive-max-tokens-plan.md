# Plan: Adaptive max_tokens based on prompt complexity

## Context
Nimbus successfully routes requests from OpenCode, but complex prompts (like multi-task stress tests) get truncated because the default `max_tokens` for `code` tasks is a flat **4096**. The model responds with "I'm unable to provide that level of detail within the response limits." Rather than blindly increasing the cap (which wastes rate limits on simple requests and can filter out providers), we'll make the router smart about sizing output based on prompt complexity.

## Changes

### 1. Add adaptive `maxTokens` helper in `src/router.ts`
Add a new function `adaptiveMaxTokens(task, promptTokens)` before `freeRoute()`:

```typescript
function adaptiveMaxTokens(task: TaskType, promptTokens: number): number {
  if (task === 'chat') {
    if (promptTokens < 200) return 1024;
    if (promptTokens < 1000) return 2048;
    return 4096;
  }
  // code task
  if (promptTokens < 500) return 4096;
  if (promptTokens < 2000) return 6144;
  return 8192;
}
```

**Rationale:** Short IDE requests (fix this, explain that) stay cheap and fast at 4096. Medium prompts get 6144. Heavy stress-test prompts (2000+ tokens) get 8192 — enough for detailed multi-task answers but still safe for all providers except GitHub Models (8192 context, but those would already be filtered by prompt size anyway).

### 2. Wire it into `freeRoute()` in `src/router.ts` (line 181-185)
Replace the static defaults:

**Current:**
```typescript
const {
  maxTokens = task === 'chat' ? 500 : 4096,
  systemPrompt,
  timeoutMs = task === 'chat' ? 5_000 : 15_000,
} = options;
```

**New:**
```typescript
const { systemPrompt } = options;

const messages: Array<{ role: string; content: string }> = [];
if (systemPrompt) messages.push({ role: 'system', content: systemPrompt });
messages.push({ role: 'user', content: prompt });

const promptTokens = estimateTokenCount(messages);
const maxTokens = options.maxTokens ?? adaptiveMaxTokens(task, promptTokens);
const timeoutMs = options.timeoutMs ?? (maxTokens > 4096 ? 20_000 : (task === 'chat' ? 5_000 : 15_000));
```

Note: `messages` construction and `estimateTokenCount` must move up before the destructuring, since `adaptiveMaxTokens` needs `promptTokens`. The existing duplicate lines (187-191) get removed.

### 3. Scale global timeout proportionally in `src/router.ts` (line 241)
**Current:** `GLOBAL_TIMEOUT_MS = 8000`
**New:** Make it dynamic based on maxTokens. Replace the constant with a computed value inside `freeRoute()`:
```typescript
const GLOBAL_TIMEOUT_MS = maxTokens > 4096 ? 45_000 : 15_000;
```

### 4. Add adaptive info to console log
Update the existing log line (line 204) to include the resolved maxTokens:
```typescript
console.log(`[Router] Task: ${task}, Prompt: ${promptTokens}tok, MaxOut: ${maxTokens}tok, Candidates: ${validCandidates.map(c => c.provider).join(', ')}`);
```

### 5. Recreate `opencode.json` with safe output limit
Set output limit to `8192` (matching the new adaptive ceiling):
```json
{
  "$schema": "https://opencode.ai/config.json",
  "provider": {
    "nimbus": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "Nimbus",
      "options": {
        "baseURL": "http://localhost:7766/v1",
        "apiKey": "sk-fr-89bafc49be6a28f16a710fd44c2a9ca6"
      },
      "models": {
        "code": {
          "name": "Nimbus Code",
          "limit": { "context": 128000, "output": 8192 }
        },
        "chat": {
          "name": "Nimbus Chat",
          "limit": { "context": 128000, "output": 4096 }
        }
      }
    }
  },
  "model": "nimbus/code"
}
```

## Files to modify
- `src/router.ts` — add `adaptiveMaxTokens()`, refactor `freeRoute()` lines 181-204, make global timeout dynamic (line 241)
- `opencode.json` — recreate with updated output limits

## Verification
1. Restart Nimbus: `bun start`
2. Test a **simple** prompt — confirm maxTokens stays at 4096 and response is fast:
   ```bash
   curl -s -X POST http://localhost:7766/v1/chat/completions \
     -H "Content-Type: application/json" \
     -d '{"model":"code","messages":[{"role":"user","content":"What is 2+2?"}]}'
   ```
3. Test a **complex** prompt — confirm maxTokens scales up and response is complete:
   ```bash
   curl -s -X POST http://localhost:7766/v1/chat/completions \
     -H "Content-Type: application/json" \
     -d '{"model":"code","messages":[{"role":"user","content":"Design a complete key-value store with file format, indexing strategy, concurrency model, cache invalidation approach, and a proof-of-concept code skeleton. Be thorough."}]}'
   ```
4. Check Nimbus logs — verify adaptive token sizing in log output
5. Restart OpenCode, re-run the stress test — confirm full multi-task response
6. Run existing tests: `bun test`
