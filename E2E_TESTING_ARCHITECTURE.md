# FreeRouter — End-to-End Testing Architecture

> **Author:** Principal Staff QA Engineer (Architectural Audit)
> **Date:** 2026-02-20
> **Scope:** Holistic testing strategy for a non-deterministic, edge-distributed LLM proxy
> **Runtime:** `bun test` — zero external dependencies

---

## 0. Executive Summary

FreeRouter is **not** a REST API — it is a **non-deterministic real-time routing engine** sitting between an IDE and N upstream LLM providers. Traditional E2E testing ("send request, assert response body") is insufficient because:

1. Responses are **non-deterministic** (LLM outputs change on every call).
2. The system under test has **emergent behavior** (cooldowns + dead keys + `Promise.any()` staggering create combinatorial state).
3. **Protocol correctness** is binary — one malformed SSE chunk crashes Cursor hard.

Therefore, we test **routing decisions, fallback cascades, latency invariants, state mutations, and protocol wire-format** — never the semantic content of the LLM output.

---

## 1. The Chaos Matrix — Mock Provider Architecture

### 1.1 Design: `MockProviderServer`

A lightweight Bun HTTP server that **simulates any upstream LLM provider** with programmable behavior. One instance, multiple "personalities" controlled per-request via the model name or a custom header.

```
┌─────────────────────────────────────────┐
│         Bun Test Process                │
│                                         │
│  ┌─────────────┐  ┌──────────────────┐  │
│  │ MockProvider │  │  FreeRouter      │  │
│  │ :19100      │◀─│  (under test)    │  │
│  │             │  │  :19200          │  │
│  └─────────────┘  └──────────────────┘  │
│         ▲                  ▲            │
│         │    Test Harness  │            │
│         └──────────────────┘            │
└─────────────────────────────────────────┘
```

### 1.2 Behavior Matrix (configurable per-request)

| Scenario | Trigger | Mock Behavior |
|---|---|---|
| **Happy 200** | model contains `"ok"` | 200 + valid OpenAI JSON, configurable latency (50-2000ms) |
| **Slow 200** | model contains `"slow"` | 200 after 5000ms delay |
| **Rate Limit 429** | model contains `"ratelimit"` | 429 + `Retry-After: 60` header |
| **Dead Key 401** | model contains `"deadkey"` | 401 + `{ "error": "invalid_api_key" }` |
| **Forbidden 403** | model contains `"forbidden"` | 403 + `{ "error": "access_denied" }` |
| **Malformed JSON** | model contains `"badjson"` | 200 but body is `{broken: json!!!` |
| **Empty choices** | model contains `"empty"` | 200 but `{ "choices": [] }` |
| **Think-bleed** | model contains `"thinkbleed"` | 200 but content is `<think>reasoning</think>` only |
| **Timeout** | model contains `"hang"` | Never responds (connection hangs until abort) |
| **Partial body** | model contains `"partial"` | Sends half the body, then kills socket |

### 1.3 Implementation Contract

```typescript
// test/mock-provider.ts

interface MockProviderOptions {
  port: number;
  defaultLatencyMs?: number;  // default: 50ms
}

type RequestLog = {
  timestamp: number;
  model: string;
  path: string;
  headers: Record<string, string>;
  bodyPreview: string;
};

class MockProviderServer {
  logs: RequestLog[];           // Full request log for assertions
  start(): Promise<void>;       // Spin up the mock server
  stop(): void;                 // Tear down cleanly
  reset(): void;                // Clear logs between tests
  getRequestCount(): number;    // How many requests were received
  getRequestsForModel(model: string): RequestLog[];  // Filter by model
}
```

### 1.4 Critical Design Decision: Config Injection, Not Monkey-Patching

The existing `ROUTES` constant in `router.ts` is **module-scoped** and hardcoded. We have two options:

| Approach | Pros | Cons |
|---|---|---|
| **A. Export a setter for ROUTES (test-only)** | Clean, explicit | Pollutes production exports |
| **B. Environment-variable override for base URLs** | Zero code change | Brittle, string parsing |
| **C. Extract ROUTES into `config.json` and inject at test time** | Architecturally clean, already have config infra | Requires refactor |
| **✅ D. Test-only `setRoutes()` + `resetRoutes()` behind `if (process.env.NODE_ENV === 'test')`** | Minimal prod impact, explicit test contract | One `if` guard |

**Recommendation: Option D.** Export `_testSetRoutes(routes)` and `_testResetRoutes()` gated behind `process.env.NODE_ENV === 'test'`. This lets tests rewire all provider URLs to `localhost:19100` without touching production paths.

Additionally, tests must write a **temporary `config.json`** to an isolated temp directory (not `~/.free-router/`) to avoid polluting the developer's real state. Override `CONFIG_DIR` via env var or test-only setter.

---

## 2. The Core E2E Test Scenarios

### Scenario 1: **Happy Path — Fastest Provider Wins**

**What we're testing:** `Promise.any()` staggering resolves the genuinely fastest responder, not just the first-fired.

**Setup:**
- 3 mock providers: Provider A (200ms), Provider B (50ms, but staggered 800ms later), Provider C (100ms, staggered 1600ms later)
- All return 200 OK with distinct marker content ("PROVIDER_A", "PROVIDER_B", "PROVIDER_C")

**Assertions:**
- Response content === "PROVIDER_A" (fastest wall-clock including stagger)
- Mock server received exactly 1 request (Provider A) — providers B and C should not have been reached because A resolved before their stagger delay elapsed
- Latency < 500ms (A's 200ms + overhead, not 800ms+ from B's stagger)

**Blind spot this exposes:** Does `Promise.any()` actually cancel the timeout timers and abort signals of the staggered promises that haven't fired yet? If not, we leak `setTimeout` handles and `AbortController`s on every single request.

---

### Scenario 2: **429 Cascade — Cooldown Propagation**

**What we're testing:** When Provider A returns 429, its cooldown is persisted to `config.json`, *and* the staggered Provider B re-reads config before firing (the "double-check" on line 265-270 of `router.ts`).

**Setup:**
- Provider A: returns 429 immediately
- Provider B: returns 200 OK after 100ms
- Stagger delay: reduced to 200ms for test speed

**Assertions:**
- Response is from Provider B (success)
- `config.json` on disk now has a cooldown entry for Provider A's `envKey`
- A subsequent call (within 60s) **skips** Provider A entirely → mock server receives 0 requests to Provider A on second call
- Mock server log shows Provider B received exactly 2 requests total (one per test call)

**Blind spot this exposes:** The cooldown write uses `readConfig()` + mutate + `writeConfig()` — this is a **read-modify-write race condition** under concurrent requests. Two simultaneous 429s from different providers could clobber each other's cooldown entries.

---

### Scenario 3: **Dead Key Quarantine — Permanent Removal**

**What we're testing:** A 401/403 from any provider permanently quarantines the `envKey` (not just the specific model), and the dead-key warning is appended to successful responses.

**Setup:**
- Provider A (envKey: `FREE_TEST_KEY_1`): returns 401
- Provider B (envKey: `FREE_TEST_KEY_2`): returns 200 OK

**Assertions:**
- Response contains Provider B's content
- Response **also** contains the `⚠️ FreeRouter Warning` string (dead key detected)
- `config.json` has `FREE_TEST_KEY_1` in `deadKeys[]`
- On subsequent calls, Provider A is **never** contacted (mock server log: 0 requests)
- All other models sharing `FREE_TEST_KEY_1` (e.g., if triage and extract both use Groq) are also skipped

**Blind spot this exposes:** Dead key quarantine is by `envKey`, not by provider. If Groq's key dies, *every* Groq model across *all* task types is killed simultaneously. This is correct behavior but could be catastrophic — it nukes 60%+ of the routing table in one shot. The test should verify the system doesn't throw "No available providers" if at least one non-Groq fallback exists.

---

### Scenario 4: **Context Window Exhaustion — Oversized Prompt Filtering**

**What we're testing:** When estimated tokens exceed `maxContext` for some but not all providers, only valid providers are contacted.

**Setup:**
- Provider A: `maxContext: 8192` (will be filtered out)
- Provider B: `maxContext: 128000` (should receive the request)
- Prompt: 30,000 characters (~8,571 tokens at 3.5 chars/token)

**Assertions:**
- Only Provider B receives a request (mock server log)
- Response is successful from Provider B
- Provider A's mock server received exactly 0 requests

**Edge case — ALL providers filtered:**
- Prompt: 500,000 characters (~142,857 tokens)
- All providers have `maxContext: 128000`
- Expected: error thrown with message `No available providers for task "code" with context size NNNNN`

**Edge case — context + cooldown overlap:**
- All 128k providers are in cooldown, only an 8k provider is available, prompt is 10k tokens
- Expected: error thrown (the 8k provider can't handle it, and the 128k providers are cooled down)

**Blind spot this exposes:** The `estimateTokenCount` heuristic (chars/3.5) is **not conservative enough**. CJK characters, code with long variable names, and structured data (JSON/XML) tokenize very differently. A 3.5 ratio underestimates tokens for dense code, potentially sending prompts that get truncated by the upstream provider silently.

---

### Scenario 5: **Pseudo-Streamer Protocol Compliance**

**What we're testing:** The SSE stream generated by `handleOpenAI` when `stream: true` is byte-perfect for the OpenAI streaming protocol, which Cursor parses with zero tolerance.

**Setup:**
- Route to a mock provider that returns a known 500-character string
- Call `/v1/chat/completions` with `stream: true`

**Assertions:**
1. Response header `Content-Type` is `text/event-stream`
2. Response header `Cache-Control` is `no-cache`
3. First SSE frame is: `data: {"id":"chatcmpl-123","object":"chat.completion.chunk","choices":[{"delta":{"role":"assistant"}}]}\n\n`
4. Each subsequent frame matches format: `data: {"choices":[{"delta":{"content":"..."}}]}\n\n`
5. Every frame is valid JSON when you strip the `data: ` prefix
6. Every frame ends with exactly `\n\n` (double newline) — not `\n`, not `\r\n\r\n`
7. Concatenating all `delta.content` values reproduces the original 500-character string **exactly** (no truncation, no duplication at chunk boundaries)
8. Second-to-last frame is: `data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n`
9. Last frame is exactly: `data: [DONE]\n\n`
10. Total chunk count = `ceil(500 / 25)` = 20 content chunks + 1 init + 1 stop + 1 DONE = 23 frames

**Blind spot this exposes:**
- The SSE chunks use `JSON.stringify` but the **init chunk on line 163 is a raw string literal**, not `JSON.stringify`'d. If any value in that template ever needs escaping, it will produce invalid JSON.
- There is no `id` field on the content delta chunks (line 169). Some IDE clients may require consistent `id` fields across all chunks in a stream.
- The `finish_reason` chunk (line 177) has no `index` field in its choice. Some parsers expect `choices[0].index`.

---

### Scenario 6: **Model Aliasing — IDE Compatibility Matrix**

**What we're testing:** `modelToTask()` correctly maps every model name an IDE might send to the right internal task type.

**Setup:** Pure unit test, no server needed.

**Test matrix:**

| Input Model | Expected Task | Rationale |
|---|---|---|
| `gpt-4o` | `code` | Contains "gpt-4" |
| `gpt-4-turbo` | `code` | Contains "gpt-4" |
| `gpt-4.1-mini` | `code` | Contains "gpt-4" |
| `gpt-3.5-turbo` | `triage` | Contains "gpt-3.5" |
| `claude-3.5-sonnet` | `code` | Contains "claude" |
| `claude-3-haiku` | `triage` | Contains "haiku" — **BUT also contains "claude"!** |
| `deepseek-coder` | `code` | Contains "deepseek" |
| `deepseek-v3` | `code` | Contains "deepseek" |
| `fr-triage` | `triage` | Contains "triage" |
| `fr-extract` | `extract` | Contains "extract" |
| `fr-analyze` | `analyze` | Default |
| `llama-3.1-8b` | `analyze` | Default (no matching keyword) |
| `o1-mini` | `analyze` | Default — **but should this be `code`?** |
| `(empty string)` | `analyze` | Default |

**Blind spot this exposes:**
- **`claude-3-haiku`** matches BOTH `claude` (→ code) AND `haiku` (→ triage). Since `claude` is checked first on line 111, it resolves to `code`. But the developer intent of `haiku` is clearly triage/fast. This is a **priority conflict bug**.
- The function uses `.includes()` which means `gpt-4` matches `gpt-4o`, `gpt-4-turbo`, `chatgpt-4o-latest`, etc. — this is correct but should be documented.
- There's no mapping for `o1`, `o1-mini`, `o1-pro` which Cursor sends when configured for those models.

---

### Scenario 7: **Total Blackout — All Providers Dead**

**What we're testing:** Graceful error propagation when every single provider fails, with correct error messages and no hanging connections.

**Setup:**
- Provider A: 429 (rate limited)
- Provider B: 401 (dead key)
- Provider C: Timeout (7s hang, exceeds 8s timeout)

**Assertions:**
- Error thrown with message `All providers failed for task "XXX"`
- Error message contains individual failure reasons for ALL providers
- `config.json` has cooldown for A and dead key for B
- Total wall time is bounded: < `(stagger_count * max_stagger) + timeout` — not infinity
- Server returns 503 with proper error JSON to the client
- No dangling promises or unresolved timers (important for Bun's process.exit)

**Blind spot this exposes:** `Promise.any()` with all rejections throws `AggregateError`, but the catch on line 294 constructs the error from the manually-maintained `errors[]` array. If a staggered promise's stagger delay hasn't elapsed yet when all other promises reject, `Promise.any()` waits for ALL promises to settle — **including the sleepers**. This means total blackout takes `N * stagger_delay + timeout` wall time, which could be **20+ seconds** for 5 candidates. That's an IDE timeout for sure.

---

### Scenario 8: **Authentication Gate**

**What we're testing:** The `checkAuth` middleware correctly gate-keeps all endpoints.

**Setup:** Start server with `ROUTER_API_KEYS=sk-test-valid`

**Test matrix:**

| Endpoint | Auth Header | Expected |
|---|---|---|
| `POST /v1/chat/completions` | `Bearer sk-test-valid` | 200 (routed) |
| `POST /v1/chat/completions` | `Bearer sk-test-WRONG` | 401 |
| `POST /v1/chat/completions` | (none) | 401 |
| `POST /route` | `Bearer sk-test-valid` | 200 |
| `POST /route` | (none) | 401 |
| `GET /health` | (none) | 200 (**health is unauthenticated!**) |
| `GET /` | (none) | 200 |

**Blind spot this exposes:** `/health` and `/` **bypass authentication entirely** — they don't call `checkAuth()`. This means anyone on the network can enumerate your cooldown state, see which providers are dead, and discover the port. In a localhost-only context this is probably fine, but it's worth documenting.

---

## 3. Tooling & Execution Strategy

### 3.1 Test Suite Structure

```
tests/
├── setup.ts              # Shared lifecycle: start mock, start router, create temp config
├── teardown.ts           # Kill servers, clean temp files
├── mock-provider.ts      # MockProviderServer class
├── helpers.ts            # Shared utilities (makePrompt, parseSSE, etc.)
├── e2e/
│   ├── happy-path.test.ts        # Scenario 1
│   ├── cooldown-cascade.test.ts  # Scenario 2
│   ├── dead-key.test.ts          # Scenario 3
│   ├── context-window.test.ts    # Scenario 4
│   ├── sse-streaming.test.ts     # Scenario 5
│   ├── model-aliasing.test.ts    # Scenario 6
│   ├── total-blackout.test.ts    # Scenario 7
│   └── auth.test.ts              # Scenario 8
└── unit/
    ├── token-estimator.test.ts   # estimateTokenCount edge cases
    └── config-io.test.ts         # readConfig/writeConfig atomicity
```

### 3.2 Test Lifecycle (No Race Conditions)

```typescript
// tests/setup.ts — called in beforeAll()

import { MockProviderServer } from './mock-provider';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

const MOCK_PORT = 19100;
const ROUTER_PORT = 19200;

let mockServer: MockProviderServer;
let routerProcess: Subprocess;
let tempConfigDir: string;

export async function setupTestEnv() {
  // 1. Create isolated temp config directory
  tempConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'freerouter-test-'));
  const configFile = path.join(tempConfigDir, 'config.json');
  fs.writeFileSync(configFile, JSON.stringify({
    keys: {
      FREE_TEST_KEY_1: 'test-key-alpha',
      FREE_TEST_KEY_2: 'test-key-beta',
      FREE_TEST_KEY_3: 'test-key-gamma',
    },
    deadKeys: [],
    cooldowns: {},
  }));

  // 2. Start mock provider server
  mockServer = new MockProviderServer({ port: MOCK_PORT });
  await mockServer.start();

  // 3. Start FreeRouter as a subprocess pointing at mock + temp config
  routerProcess = Bun.spawn({
    cmd: ['bun', 'src/server.ts'],
    env: {
      ...process.env,
      FREE_ROUTER_PORT: String(ROUTER_PORT),
      FREE_ROUTER_CONFIG_DIR: tempConfigDir,     // Override config path
      NODE_ENV: 'test',
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });

  // 4. Wait for router to be ready (poll /health)
  await waitForReady(`http://localhost:${ROUTER_PORT}/health`, 5000);
}

export async function teardownTestEnv() {
  routerProcess?.kill();
  mockServer?.stop();
  // Clean temp config
  fs.rmSync(tempConfigDir, { recursive: true, force: true });
}

async function waitForReady(url: string, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch { /* server not up yet */ }
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error(`Server did not become ready at ${url} within ${timeoutMs}ms`);
}
```

### 3.3 Per-Test Isolation

```typescript
// In each test file:

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import { setupTestEnv, teardownTestEnv, getMockServer, getRouterUrl } from '../setup';

describe('Cooldown Cascade', () => {
  beforeAll(async () => {
    await setupTestEnv();
  });

  afterAll(async () => {
    await teardownTestEnv();
  });

  beforeEach(() => {
    getMockServer().reset();       // Clear request logs
    // Reset config.json to clean state between tests
    resetTestConfig();
  });

  it('should persist 429 cooldowns and skip on retry', async () => {
    // ... test body
  });
});
```

### 3.4 CI/CD Execution

```yaml
# .github/workflows/e2e.yml
name: E2E Tests
on: [push, pull_request]
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: oven-sh/setup-bun@v2
        with:
          bun-version: latest
      - run: bun test --timeout 30000
```

Key CI considerations:
- **No real API keys in CI.** Tests use mock providers exclusively.
- **`--timeout 30000`** — the total blackout scenario can take 20s+ by design.
- **Port conflicts:** Use high ephemeral ports (19100, 19200) unlikely to collide.
- **Process cleanup:** `afterAll` must `kill()` the router subprocess — a leaked background Bun process will hang the CI runner.

---

## 4. Blind Spots & Architectural Risks

### 4.1 CRITICAL — Read-Modify-Write Race on `config.json`

**File:** `router.ts` lines 154-168

```typescript
// This pattern appears twice (401/403 and 429 handlers):
const currentConfig = readConfig();   // READ
currentConfig.deadKeys.push(key);     // MODIFY
writeConfig(currentConfig);           // WRITE
```

Under concurrent speculative execution (`Promise.any` with staggering), two racing promises can both `readConfig()` before either writes, causing one to overwrite the other's mutations. This is a **lost update** bug.

**Impact:** Cooldowns or dead keys silently un-persist. A provider that returned 429 gets contacted again on the next request.

**Fix:** Use atomic file operations or a mutex. Simplest for Bun: `Bun.write()` is atomic by default, but the read-modify-write sequence still isn't. A file-lock or in-memory cache with periodic flush would fix this.

### 4.2 HIGH — Stagger Delay Leaks Time on Total Failure

When all providers fail, `Promise.any()` must wait for every staggered promise to settle. With 5 candidates, the worst case is:

```
Candidate 0:   fire immediately → fails at 100ms
Candidate 1:   fire at 800ms   → fails at 900ms
Candidate 2:   fire at 1600ms  → fails at 1700ms
Candidate 3:   fire at 2400ms  → fails at 2500ms
Candidate 4:   fire at 3200ms  → timeout at 11200ms (3200 + 8000)
```

**Total wall time: 11.2 seconds** — during which the IDE shows a spinner. If timeoutMs = 15000 for analyze tasks: **18.2 seconds** total.

**Fix:** Wrap the entire `Promise.any()` in a global deadline timer, e.g., `Promise.race([Promise.any(promises), globalTimeout])`.

### 4.3 HIGH — SSE Init Chunk is a String Literal, Not JSON.stringify

**File:** `server.ts` line 163

The first SSE frame is a template literal string, not a `JSON.stringify()` call:
```typescript
controller.enqueue(new TextEncoder().encode(
  `data: {"id":"chatcmpl-123","object":"chat.completion.chunk","choices":[{"delta":{"role":"assistant"}}]}\n\n`
));
```

This works today but is fragile. More importantly, the `id` is hardcoded to `"chatcmpl-123"` for every single stream. Some IDE clients may deduplicate or cache based on this ID.

### 4.4 MEDIUM — `modelToTask` Priority Ambiguity

`claude-3-haiku` hits the `claude` check before the `haiku` check, routing a fast/cheap model intent to the heavyweight `code` tier. The function needs ordered specificity — more specific matches first.

### 4.5 MEDIUM — Token Estimation Heuristic

The 3.5 chars/token ratio is a rough average for English prose. It significantly underestimates for:
- **Chinese/Japanese/Korean:** CJK characters often map 1:1 to tokens
- **Code:** variable names like `calculateFibonacciSequence` tokenize to 3-4 tokens but are 29 characters
- **JSON/XML:** structured data with repeated keys tokenizes poorly

The test suite should include edge cases with code, JSON, and CJK content to benchmark the heuristic's error rate.

### 4.6 LOW — Health Endpoint Leaks Internal State

`/health` returns cooldown data without authentication. An attacker on the same network can poll `/health` to discover which providers are rate-limited and time their own requests accordingly. Irrelevant for localhost-only, but worth noting if the server is ever bound to `0.0.0.0`.

### 4.7 LOW — No Request Deduplication

If two IDE tabs send identical prompts simultaneously, FreeRouter fires speculative requests for BOTH — potentially `2 × N` upstream calls. There's no request coalescing or dedup cache.

---

## 5. Implementation Priority

| Priority | Scenario | Why First |
|---|---|---|
| 🔴 **P0** | Scenario 5: SSE Streaming | If the wire format is wrong, Cursor **crashes**. Binary pass/fail, easy to test, highest user impact. |
| 🔴 **P0** | Scenario 2: 429 Cascade | Rate limiting is the #1 runtime event. If cooldowns don't persist, keys get banned. |
| 🟠 **P1** | Scenario 3: Dead Key Quarantine | Permanent key death is the #2 runtime event. Must verify the nuclear option works. |
| 🟠 **P1** | Scenario 7: Total Blackout | Must confirm the IDE gets a clean 503, not a hang. |
| 🟡 **P2** | Scenario 1: Happy Path | Validates the core routing logic works at all. |
| 🟡 **P2** | Scenario 4: Context Window | Important for code tasks with large prompts. |
| 🟢 **P3** | Scenario 6: Model Aliasing | Pure unit test, quick to add. |
| 🟢 **P3** | Scenario 8: Auth | Important but straightforward. |

---

## 6. Refactoring Requirements (Pre-Test)

Before the E2E suite can run, the production code needs minimal surgical changes:

### 6.1 Make `CONFIG_DIR` overridable for test isolation

```typescript
// server.ts — change from:
export const CONFIG_DIR = path.join(os.homedir(), '.free-router');

// to:
export const CONFIG_DIR = process.env.FREE_ROUTER_CONFIG_DIR
  ?? path.join(os.homedir(), '.free-router');
```

### 6.2 Make ROUTES injectable for testing

```typescript
// router.ts — add at the bottom, gated for test:
let _activeRoutes = ROUTES;
export function _testSetRoutes(routes: Record<TaskType, ProviderTarget[]>) {
  if (process.env.NODE_ENV !== 'test') throw new Error('Test-only API');
  _activeRoutes = routes;
}
export function _testResetRoutes() {
  _activeRoutes = ROUTES;
}
```

Then change `freeRoute()` to use `_activeRoutes` instead of `ROUTES`.

### 6.3 Export `ProviderTarget` type

For tests to construct mock route tables, the `ProviderTarget` interface must be exported:

```typescript
export interface ProviderTarget { ... }
```

### 6.4 Decouple `runSetupWizard` from server startup

The wizard blocks server startup with interactive `prompt()` calls. Tests need to bypass it:

```typescript
if (process.env.NODE_ENV !== 'test') {
  await runSetupWizard();
}
```

---

## 7. Recommended First Implementation

**Start with Scenario 5 (SSE Streaming Protocol Compliance).**

Why:
1. It's the **highest-impact, lowest-effort** test — no mock provider server needed (we intercept at the handler level).
2. A single byte wrong in the SSE format crashes every IDE client.
3. It validates the pseudo-streamer end-to-end: response chunking, frame format, termination sequence.
4. It can be implemented as a **pure integration test** hitting the running server via `fetch()`.
5. The assertions are **deterministic** — we're testing wire format, not AI output.

Once SSE is verified, implement the `MockProviderServer` and tackle Scenario 2 (429 Cascade) next.

---

## Appendix A: `modelToTask` Recommended Fix

```typescript
function modelToTask(model: string): TaskType {
  const m = model.toLowerCase();

  // Specific cheap model overrides FIRST (before provider checks)
  if (m.includes('haiku') || m.includes('gpt-3.5') || m.includes('mini'))
    return 'triage';

  // Provider-class mappings
  if (m.includes('gpt-4') || m.includes('claude') || m.includes('deepseek') || m.includes('o1'))
    return 'code';

  // Explicit task names
  if (m.includes('triage')) return 'triage';
  if (m.includes('extract')) return 'extract';

  return 'analyze';
}
```

## Appendix B: SSE Frame Parser (Test Utility)

```typescript
// tests/helpers.ts
export function parseSSEStream(raw: string): Array<{ event?: string; data: string }> {
  return raw
    .split('\n\n')
    .filter(block => block.trim().length > 0)
    .map(block => {
      const lines = block.split('\n');
      const frame: { event?: string; data: string } = { data: '' };
      for (const line of lines) {
        if (line.startsWith('data: ')) {
          frame.data = line.slice(6);
        } else if (line.startsWith('event: ')) {
          frame.event = line.slice(7);
        }
      }
      return frame;
    });
}

export function validateSSEFrame(frame: { data: string }): boolean {
  if (frame.data === '[DONE]') return true;
  try {
    JSON.parse(frame.data);
    return true;
  } catch {
    return false;
  }
}
```
