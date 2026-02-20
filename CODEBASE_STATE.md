# FreeRouter v1.0 Codebase Snapshot

## 1. Directory Structure

```text
|--DELTA_ANALYSIS.md
|--E2E_TESTING_ARCHITECTURE.md
|--README.md
|--bun.lock
|--node_modules
|--package.json
|--scripts
|--|  keygen.ts
|--|  stress.ts
|--src
|--|  config.ts
|--|  router.test.ts
|--|  router.ts
|--|  server.ts
|--tests
|--|  sse.test.ts
```

## 2. Core Files (Full Source Code)

### `package.json`
```json
{
  "name": "free-router",
  "version": "0.1.0",
  "description": "Local OpenRouter alternative. Routes AI tasks to the best available free LLM provider.",
  "type": "module",
  "scripts": {
    "start": "bun src/server.ts",
    "keygen": "bun scripts/keygen.ts",
    "test": "bun test"
  },
  "engines": {
    "bun": ">=1.0"
  },
  "devDependencies": {
    "@types/bun": "^1.3.9"
  }
}
```

### `src/server.ts`
```typescript
/**
 * server.ts
 *
 * HTTP API wrapping the router — lets any process call the best available
 * free LLM without importing TypeScript, including Cursor / Kilo Code / Continue.dev.
 *
 * Usage:
 *   bun run start              # start on port 7766
 *   FREE_ROUTER_PORT=8000 bun run start
 *
 * Auth:
 *   Set ROUTER_API_KEYS=sk-fr-xxxx,sk-fr-yyyy in .env
 *   Requests must include: Authorization: Bearer sk-fr-xxxx
 *   If ROUTER_API_KEYS is unset, server accepts all requests (localhost only).
 *   Generate a key: bun run keygen
 *
 * Endpoints:
 *   POST /v1/chat/completions  OpenAI-compatible (Cursor, Kilo Code, Continue.dev)
 *   POST /route                { task, prompt, options? } → { result, latencyMs }
 *   GET  /health               { status, cooldowns, timestamp }
 *   GET  /                     same as /health
 *
 * Model → task mapping (for /v1/chat/completions):
 *   anything containing "triage"  → triage  (fast, ~150ms)
 *   anything containing "extract" → extract (structured output, ~500ms)
 *   anything else                 → analyze (best quality, ~1.5s)
 */

// Bun automatically loads .env at startup — no dotenv package needed.
import { freeRoute, routerStatus, type TaskType, type RouteOptions } from './router.js';
import { readConfig, writeConfig, updateConfigSafe, CONFIG_DIR, CONFIG_FILE, type RouterConfig } from './config.js';
import { exec } from 'child_process';
import * as crypto from 'crypto';

// Re-export config utilities so existing consumers of server.ts don't break
export { readConfig, writeConfig, updateConfigSafe, CONFIG_DIR, CONFIG_FILE, type RouterConfig };


async function runSetupWizard() {
  if (process.env.NODE_ENV === 'test') return; // Skip interactive wizard in test mode
  const currentKeys = readConfig().keys;
  if (currentKeys.FREE_GROQ_API_KEY || currentKeys.FREE_NIM_API_KEY || process.env.FREE_GROQ_API_KEY || process.env.FREE_NIM_API_KEY) return;

  console.log('\n🚀 Welcome to FreeRouter! Let\'s get you unlimited free AI.');
  console.log('We need to grab at least one free API key to get started.\n');

  const setupGroq = prompt('Press Enter to open Groq (Free Llama3/OSS models) in your browser, or type "skip":');

  if (setupGroq?.toLowerCase() !== 'skip') {
    const url = 'https://console.groq.com/keys';
    // Cross-platform browser opening without npm packages
    const startCmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start' : 'xdg-open';
    exec(`${startCmd} ${url}`);

    const key = prompt('Paste your Groq API Key here:');
    if (key) {
      const config = readConfig();
      config.keys.FREE_GROQ_API_KEY = key.trim();
      writeConfig(config);
      console.log('✅ Groq Key Saved to config.json!');
    }
  }
  console.log('\n✨ Setup complete! Starting FreeRouter...\n');
}

const PORT = parseInt(process.env.FREE_ROUTER_PORT ?? '7766', 10);

// ─── Auth ─────────────────────────────────────────────────────────────────────

const validKeys = new Set<string>(
  (process.env.ROUTER_API_KEYS ?? '').split(',').map(k => k.trim()).filter(Boolean),
);

function checkAuth(req: Request): boolean {
  if (validKeys.size === 0) return true; // open if no keys configured

  const auth = req.headers.get('Authorization') ?? req.headers.get('authorization') ?? '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  return validKeys.has(token);
}

// ─── Model name → task type ───────────────────────────────────────────────────

function modelToTask(model: string): TaskType {
  const m = model.toLowerCase();
  // Specific cheap/fast model overrides FIRST (before broad provider checks)
  // This prevents e.g. "claude-3-haiku" from matching "claude" → code
  if (m.includes('haiku') || m.includes('gpt-3.5') || m.includes('mini')) return 'triage';

  // Broad provider-class mappings → heavyweight code tier
  if (m.includes('gpt-4') || m.includes('claude') || m.includes('deepseek') || m.includes('o1')) return 'code';

  // Explicit FreeRouter task names
  if (m.includes('triage')) return 'triage';
  if (m.includes('extract')) return 'extract';
  return 'analyze'; // default: best quality
}

// ─── Handlers ─────────────────────────────────────────────────────────────────

/** OpenAI-compatible endpoint for Cursor, Kilo Code, Continue.dev, etc. */
async function handleOpenAI(req: Request): Promise<Response> {
  if (!checkAuth(req)) {
    return Response.json({ error: { message: 'Invalid API key', type: 'invalid_request_error' } }, { status: 401 });
  }

  type OpenAIBody = {
    model?: string;
    messages?: Array<{ role: string; content: string }>;
    max_tokens?: number;
    stream?: boolean;
  };

  let body: OpenAIBody;
  try {
    body = await req.json() as OpenAIBody;
  } catch {
    return Response.json({ error: { message: 'Invalid JSON', type: 'invalid_request_error' } }, { status: 400 });
  }

  const messages = body.messages ?? [];
  if (messages.length === 0) {
    return Response.json({ error: { message: 'messages array is empty', type: 'invalid_request_error' } }, { status: 400 });
  }

  const systemMsg = messages.find(m => m.role === 'system')?.content ?? '';
  const userMsgs = messages.filter(m => m.role === 'user');
  const lastUser = userMsgs[userMsgs.length - 1]?.content ?? '';
  const prompt = systemMsg ? `${systemMsg}\n\n${lastUser}` : lastUser;

  const task = modelToTask(body.model ?? '');
  const opts: RouteOptions = {};
  if (body.max_tokens) opts.maxTokens = body.max_tokens;

  const apiKeys = readConfig().keys;

  if (body.stream) {
    const resultText = await freeRoute(task, prompt, opts, apiKeys);
    const streamId = `chatcmpl-${crypto.randomUUID()}`;

    const stream = new ReadableStream({
      async start(controller) {
        // Send the standard OpenAI stream initialization (proper JSON.stringify, unique ID)
        const initPayload = JSON.stringify({
          id: streamId,
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: { role: 'assistant' } }],
        });
        controller.enqueue(new TextEncoder().encode(`data: ${initPayload}\n\n`));

        // Artificially chunk the text into 25-character pieces to simulate streaming
        const chunkSize = 25;
        for (let i = 0; i < resultText.length; i += chunkSize) {
          const chunk = resultText.slice(i, i + chunkSize);
          const payload = JSON.stringify({
            id: streamId,
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: { content: chunk } }],
          });
          controller.enqueue(new TextEncoder().encode(`data: ${payload}\n\n`));

          // Wait 10ms between chunks to keep the IDE connection alive and simulate typing
          await new Promise(r => setTimeout(r, 10));
        }

        // Send the finish signal (proper JSON.stringify, consistent ID)
        const finishPayload = JSON.stringify({
          id: streamId,
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        });
        controller.enqueue(new TextEncoder().encode(`data: ${finishPayload}\n\n`));
        controller.enqueue(new TextEncoder().encode(`data: [DONE]\n\n`));
        controller.close();
      }
    });

    return new Response(stream, {
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
      },
    });
  }

  const start = Date.now();
  let result: string;
  try {
    result = await freeRoute(task, prompt, opts, apiKeys);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return Response.json({ error: { message: msg, type: 'server_error' } }, { status: 503 });
  }

  const model = body.model ?? 'fr-analyze';
  return Response.json({
    id: `chatcmpl-fr-${Date.now()}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message: { role: 'assistant', content: result }, finish_reason: 'stop' }],
    usage: {
      prompt_tokens: Math.ceil(prompt.length / 4),
      completion_tokens: Math.ceil(result.length / 4),
      total_tokens: Math.ceil((prompt.length + result.length) / 4),
    },
    _router: { task, latencyMs: Date.now() - start },
  });
}

/** Raw endpoint for scripts */
async function handleRoute(req: Request): Promise<Response> {
  if (!checkAuth(req)) {
    return Response.json({ error: 'Invalid API key' }, { status: 401 });
  }

  type RouteBody = { task: TaskType; prompt: string; options?: RouteOptions };
  let body: RouteBody;
  try {
    body = await req.json() as RouteBody;
  } catch {
    return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const { task, prompt, options } = body;
  if (!task || !prompt) {
    return Response.json({ error: 'Missing required fields: task, prompt' }, { status: 400 });
  }
  if (!['triage', 'extract', 'analyze', 'code'].includes(task)) {
    return Response.json({ error: 'task must be: triage | extract | analyze | code' }, { status: 400 });
  }

  const start = Date.now();
  try {
    const result = await freeRoute(task, prompt, options ?? {}, readConfig().keys);
    return Response.json({ result, latencyMs: Date.now() - start });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return Response.json({ error: msg }, { status: 503 });
  }
}

function handleHealth(): Response {
  return Response.json({
    status: 'ok',
    port: PORT,
    auth: validKeys.size > 0 ? `${validKeys.size} key(s) configured` : 'open (no keys set)',
    cooldowns: routerStatus(),
    timestamp: new Date().toISOString(),
  });
}

// ─── Server ───────────────────────────────────────────────────────────────────

await runSetupWizard();

const server = Bun.serve({
  port: PORT,
  async fetch(req) {
    const url = new URL(req.url);
    if (req.method === 'POST' && url.pathname === '/v1/chat/completions') return handleOpenAI(req);
    if (req.method === 'POST' && url.pathname === '/route') return handleRoute(req);
    if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/')) return handleHealth();
    return Response.json({ error: 'Not found' }, { status: 404 });
  },
});

console.log(`[free-router] Listening on http://localhost:${PORT}`);
console.log(`[free-router] Auth: ${validKeys.size > 0 ? `${validKeys.size} key(s) active` : 'open (set ROUTER_API_KEYS to enable)'}`);
console.log('[free-router] POST /v1/chat/completions  OpenAI-compatible (Cursor, Kilo Code)');
console.log('[free-router] POST /route                { task, prompt } → { result, latencyMs }');
console.log('[free-router] GET  /health               status + cooldowns');

process.on('SIGINT', () => { server.stop(); process.exit(0); });
```

### `src/router.ts`
```typescript
/**
 * free-router.ts
 *
 * Local OpenRouter replacement — routes AI tasks to the best available free provider.
 * Capability-first: always tries the best model, falls back only on 429 / timeout / error.
 *
 * Usage:
 *   import { freeRoute } from './free-router';
 *   const result = await freeRoute('triage', prompt);
 *   const result = await freeRoute('extract', prompt, { maxTokens: 500 });
 *   const result = await freeRoute('analyze', prompt);
 */

import { readConfig, updateConfigSafe } from './config.js';

export type TaskType = 'triage' | 'extract' | 'analyze' | 'code';

export interface RouteOptions {
  maxTokens?: number;
  systemPrompt?: string;
  timeoutMs?: number;
}

export interface ProviderTarget {
  provider: string;
  baseUrl: string;
  envKey: string;    // env var name
  model: string;
  noThink?: boolean; // for Qwen3/thinking models — adds chat_template_kwargs
  maxContext: number;
}

// ─── Provider Registry ────────────────────────────────────────────────────────
// Ordered by: capability × speed for each task type.
// Groq keys come from GROQ_API_KEY, NIM from NIM_API_KEY, etc.
// All provider API keys must be set in .env

// Benchmark evidence for these choices:
// - sambanova: DeepSeek-V3.2 3.6s, structured quality, good analyze fallback
//              DeepSeek-R1-0528 7s+ and think-bleed, too slow for any task type
// - triage:  Scout-17B 115ms, correct JSON priorities, no think-tag issues
//            8B 552ms same quality, immediate fallback
// - extract: GPT-OSS-120B 771ms best clean structured output, no think-tags
//            Kimi-K2 1128ms best comprehension/insight, captures "why" not just "what"
// - analyze: Groq Kimi-K2 1121ms, most specific+quantitative output, beats NIM Kimi-K2 (1305ms, generic)
//            NIM Qwen3-235B bleeds thinking even in no-think mode + 8.5s — demoted to last resort
const ROUTES: Record<TaskType, ProviderTarget[]> = {
  // NOTE: _activeRoutes (below) is what freeRoute() actually reads.
  //       In test mode, _testSetRoutes() can override it.
  /**
   * triage — event classification, heartbeat checks, urgency detection
   * Needs: fast, accurate JSON, simple reasoning. Quality-tested: Scout/8B identical output.
   */
  triage: [
    { provider: 'groq', baseUrl: 'https://api.groq.com/openai/v1', envKey: 'FREE_GROQ_API_KEY', model: 'meta-llama/llama-4-scout-17b-16e-instruct', maxContext: 128000 },
    { provider: 'groq', baseUrl: 'https://api.groq.com/openai/v1', envKey: 'FREE_GROQ_API_KEY', model: 'llama-3.1-8b-instant', maxContext: 128000 },
    { provider: 'hf', baseUrl: 'https://router.huggingface.co/v1', envKey: 'FREE_HF_API_KEY', model: 'meta-llama/Llama-3.1-8B-Instruct', maxContext: 8192 },
    { provider: 'nim', baseUrl: 'https://integrate.api.nvidia.com/v1', envKey: 'FREE_NIM_API_KEY', model: 'meta/llama-3.3-70b-instruct', maxContext: 32768 },
    { provider: 'mistral', baseUrl: 'https://api.mistral.ai/v1', envKey: 'FREE_MISTRAL_API_KEY', model: 'open-mistral-7b', maxContext: 32768 },
  ],

  /**
   * extract — session summarization, memory compression, structured extraction
   * Needs: quality reasoning, 200-500 token output, clean format.
   * Quality-tested: GPT-OSS-120B best structure, Kimi-K2 best comprehension.
   */
  extract: [
    { provider: 'groq', baseUrl: 'https://api.groq.com/openai/v1', envKey: 'FREE_GROQ_API_KEY', model: 'openai/gpt-oss-120b', maxContext: 128000 },
    { provider: 'groq', baseUrl: 'https://api.groq.com/openai/v1', envKey: 'FREE_GROQ_API_KEY', model: 'moonshotai/kimi-k2-instruct', maxContext: 128000 },
    { provider: 'groq', baseUrl: 'https://api.groq.com/openai/v1', envKey: 'FREE_GROQ_API_KEY', model: 'llama-3.3-70b-versatile', maxContext: 128000 },
    { provider: 'hf', baseUrl: 'https://router.huggingface.co/v1', envKey: 'FREE_HF_API_KEY', model: 'meta-llama/Llama-3.3-70B-Instruct', maxContext: 8192 },
    { provider: 'nim', baseUrl: 'https://integrate.api.nvidia.com/v1', envKey: 'FREE_NIM_API_KEY', model: 'meta/llama-3.3-70b-instruct', maxContext: 32768 },
    { provider: 'mistral', baseUrl: 'https://api.mistral.ai/v1', envKey: 'FREE_MISTRAL_API_KEY', model: 'mistral-small-latest', maxContext: 32768 },
  ],

  /**
   * analyze — weekly pattern analysis, strategic synthesis, deep reflection
   * Needs: highest reasoning quality, latency ok up to 10s.
   * Quality-tested: Groq Kimi-K2 wins — specific, quantitative, faster than NIM.
   * NIM Qwen3-235B: thinking bleeds through + 8.5s → last resort only.
   */
  analyze: [
    { provider: 'groq', baseUrl: 'https://api.groq.com/openai/v1', envKey: 'FREE_GROQ_API_KEY', model: 'moonshotai/kimi-k2-instruct', maxContext: 128000 },
    { provider: 'groq', baseUrl: 'https://api.groq.com/openai/v1', envKey: 'FREE_GROQ_API_KEY', model: 'openai/gpt-oss-120b', maxContext: 128000 },
    { provider: 'github', baseUrl: 'https://models.inference.ai.azure.com', envKey: 'FREE_GITHUB_API_KEY', model: 'gpt-4.1-mini', maxContext: 8192 },
    { provider: 'nim', baseUrl: 'https://integrate.api.nvidia.com/v1', envKey: 'FREE_NIM_API_KEY', model: 'moonshotai/kimi-k2-instruct', maxContext: 32768 },
    { provider: 'hf', baseUrl: 'https://router.huggingface.co/v1', envKey: 'FREE_HF_API_KEY', model: 'Qwen/Qwen2.5-72B-Instruct', maxContext: 8192 },
    { provider: 'sambanova', baseUrl: 'https://api.sambanova.ai/v1', envKey: 'FREE_SAMBANOVA_API_KEY', model: 'DeepSeek-V3.2', maxContext: 128000 },
    { provider: 'nim', baseUrl: 'https://integrate.api.nvidia.com/v1', envKey: 'FREE_NIM_API_KEY', model: 'qwen/qwen3-235b-a22b', noThink: true, maxContext: 32768 },
  ],

  /**
   * code — high-reasoning coding tasks
   * Needs: deep context, state-of-the-art coding logic, reliable fallbacks.
   */
  code: [
    // 1. SambaNova DeepSeek V3.2 (Massive context, state-of-the-art coding)
    { provider: 'sambanova', baseUrl: 'https://api.sambanova.ai/v1', envKey: 'FREE_SAMBANOVA_API_KEY', model: 'deepseek-ai/DeepSeek-V3.2', maxContext: 128000 },
    // 2. NIM Qwen3 235B (Top tier open weight, requires noThink for speed)
    { provider: 'nim', baseUrl: 'https://integrate.api.nvidia.com/v1', envKey: 'FREE_NIM_API_KEY', model: 'qwen/qwen3-235b-a22b', maxContext: 32768, noThink: true },
    // 3. Groq OpenAI OSS 120B (Extremely fast reasoning)
    { provider: 'groq', baseUrl: 'https://api.groq.com/openai/v1', envKey: 'FREE_GROQ_API_KEY', model: 'openai/gpt-oss-120b', maxContext: 128000 },
    // 4. GitHub Models DeepSeek V3 (Strict limits, great fallback)
    { provider: 'github', baseUrl: 'https://models.inference.ai.azure.com', envKey: 'FREE_GITHUB_API_KEY', model: 'DeepSeek-V3-0324', maxContext: 8192 },
    // 5. Groq Qwen3 32B (Fast, reliable coder)
    { provider: 'groq', baseUrl: 'https://api.groq.com/openai/v1', envKey: 'FREE_GROQ_API_KEY', model: 'qwen/qwen3-32b', maxContext: 128000 }
  ],
};

const USER_AGENTS = [
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.3.1 Safari/605.1.15',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:123.0) Gecko/20100101 Firefox/123.0'
];
const INSTANCE_USER_AGENT = USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)];

// ─── Core fetch ───────────────────────────────────────────────────────────────
async function callProvider(
  target: ProviderTarget,
  messages: Array<{ role: string; content: string }>,
  maxTokens: number,
  timeoutMs: number,
  apiKeys: Record<string, string>,
): Promise<string> {
  const apiKey = apiKeys[target.envKey];
  if (!apiKey) throw new Error(`Missing API key for ${target.envKey}`);

  const body: Record<string, unknown> = {
    model: target.model,
    messages,
    max_tokens: maxTokens,
    stream: false, // explicitly disable streaming — some providers (SambaNova) default to SSE
  };

  // Qwen3 and other NIM thinking models need no-think mode for fast responses
  if (target.noThink) {
    body.chat_template_kwargs = { thinking_mode: 'no-think' };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(`${target.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'User-Agent': INSTANCE_USER_AGENT,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    if (res.status === 401 || res.status === 403) {
      updateConfigSafe((config) => {
        if (!config.deadKeys.includes(target.envKey)) {
          config.deadKeys.push(target.envKey);
        }
      });
      throw new Error(`DEAD_KEY: ${target.provider}`);
    }

    if (res.status === 429) {
      updateConfigSafe((config) => {
        config.cooldowns[target.envKey] = Date.now() + 60000;
      });
      throw new Error(`429 rate limit: ${target.provider}/${target.model}`);
    }

    if (!res.ok) {
      const errBody = await res.text();
      console.log(`[Router] HTTP ${res.status} from ${target.provider}/${target.model} - ${errBody.slice(0, 100)}`);
      throw new Error(`HTTP ${res.status}: ${errBody.slice(0, 200)}`);
    }

    const data = await res.json() as {
      choices: Array<{
        message: { content: string | null; reasoning_content?: string };
      }>;
    };

    const msg = data.choices?.[0]?.message;
    if (!msg) throw new Error('Empty response from provider');

    // Thinking models put final answer in content (after enough tokens),
    // intermediate in reasoning_content. We always want the final content.
    const raw = msg.content ?? msg.reasoning_content ?? '';
    if (!raw.trim()) throw new Error('Empty content in response');

    // Strip <think>...</think> blocks (Qwen3, DeepSeek-R1 on Groq include these inline)
    const content = raw.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
    if (!content) throw new Error('Response was all thinking, no final content');

    return content;
  } finally {
    clearTimeout(timer);
  }
}

export function estimateTokenCount(messages: Array<{ role: string; content: string }>): number {
  const combinedText = messages.map(m => m.content).join('\n\n');
  // Brutal but effective zero-dependency heuristic: ~3.5 chars per token
  return Math.ceil(combinedText.length / 3.5);
}

// ─── Public interface ─────────────────────────────────────────────────────────

/**
 * Route a task to the best available free LLM provider.
 *
 * @param task     - Task type determines model priority: triage | extract | analyze
 * @param prompt   - User prompt
 * @param options  - maxTokens, systemPrompt, timeoutMs
 * @returns        - Model response text
 * @throws         - Error if all providers exhausted
 */
export async function freeRoute(
  task: TaskType,
  prompt: string,
  options: RouteOptions = {},
  apiKeys: Record<string, string> = {}, // Added for hot-reloading
): Promise<string> {
  const {
    maxTokens = task === 'triage' ? 100 : task === 'extract' ? 500 : 1000,
    systemPrompt,
    timeoutMs = task === 'analyze' ? 15_000 : 8_000,
  } = options;

  const messages: Array<{ role: string; content: string }> = [];
  if (systemPrompt) messages.push({ role: 'system', content: systemPrompt });
  messages.push({ role: 'user', content: prompt });

  const promptTokens = estimateTokenCount(messages);
  const requiredTokens = promptTokens + maxTokens;

  const config = readConfig();
  const now = Date.now();

  const validCandidates = _activeRoutes[task].filter(target => {
    if (config.deadKeys.includes(target.envKey)) return false;
    const cooldownExpiry = config.cooldowns[target.envKey] || 0;
    if (now < cooldownExpiry) return false;
    return requiredTokens <= target.maxContext;
  });

  console.log(`[Router] Task: ${task}, Prompt Tokens: ${promptTokens}, Valid Candidates: ${validCandidates.map(c => c.provider).join(', ')}`);

  if (validCandidates.length === 0) {
    throw new Error(`No available providers for task "${task}" with context size ${requiredTokens}`);
  }

  const errors: string[] = [];

  const promises = validCandidates.map(async (target, index) => {
    // Base 800ms stagger + up to 400ms of random jitter
    const staggerDelay = 800 + Math.floor(Math.random() * 400);

    // Wait for our turn in the stagger sequence
    if (index > 0) {
      await new Promise(resolve => setTimeout(resolve, index * staggerDelay));
    }

    // Double-check cooldown AFTER the wait, in case a faster concurrent request just tripped a 429
    const currentConfig = readConfig();
    const cooldownExpiry = currentConfig.cooldowns[target.envKey] || 0;
    if (Date.now() < cooldownExpiry || currentConfig.deadKeys.includes(target.envKey)) {
      console.log(`[Router] ${target.provider}/${target.model} Cooled down or dead during stagger`);
      throw new Error(`[${target.provider}/${target.model}] Cooled down or dead during stagger`);
    }

    try {
      console.log(`[Router] Calling ${target.provider}/${target.model}...`);
      const res = await callProvider(target, messages, maxTokens, timeoutMs, apiKeys);
      console.log(`[Router] Success: ${target.provider}/${target.model}`);
      return res;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(`[${target.provider}/${target.model}] ${msg}`);
      throw err; // Must throw so Promise.any knows this specific promise failed
    }
  });

  const GLOBAL_TIMEOUT_MS = 8000;

  // Create a promise that strictly rejects after 8 seconds
  const globalTimeout = new Promise<never>((_, reject) => {
    setTimeout(() => reject(new Error(`503_TIMEOUT: All providers hung or failed to respond within ${GLOBAL_TIMEOUT_MS / 1000}s`)), GLOBAL_TIMEOUT_MS);
  });

  try {
    // Race the staggered provider promises against the global timeout
    let result = await Promise.race([
      Promise.any(promises),
      globalTimeout
    ]);

    const hadDeadKey = errors.some(e => e.includes('DEAD_KEY'));
    if (hadDeadKey) {
      result += '\n\n// ⚠️ FreeRouter Warning: One of your API keys has expired. Run "free-router setup" to update it.';
    }

    return result;
  } catch (aggregateErr) {
    const isTimeout = aggregateErr instanceof Error && aggregateErr.message.includes('503_TIMEOUT');
    if (isTimeout) {
      throw aggregateErr; // Throw the clean 503 timeout
    }
    throw new Error(`All providers failed for task "${task}":\n${errors.join('\n')}`);
  }
}

/**
 * Convenience wrappers for specific task types.
 */
export const triageRoute = (prompt: string, opts?: RouteOptions) => freeRoute('triage', prompt, opts);
export const extractRoute = (prompt: string, opts?: RouteOptions) => freeRoute('extract', prompt, opts);
export const analyzeRoute = (prompt: string, opts?: RouteOptions) => freeRoute('analyze', prompt, opts);
export const codeRoute = (prompt: string, opts?: RouteOptions) => freeRoute('code', prompt, opts);

/**
 * Returns current cooldown state — useful for health checks.
 */
export function routerStatus(): Record<string, { cooledUntil: string }> {
  const out: Record<string, { cooledUntil: string }> = {};
  const config = readConfig();
  for (const [envKey, until] of Object.entries(config.cooldowns)) {
    if (Date.now() < until) {
      out[envKey] = { cooledUntil: new Date(until).toISOString() };
    }
  }
  return out;
}

// ─── Test-only infrastructure ─────────────────────────────────────────────────
// Allows the E2E test suite to rewire ROUTES to point at a mock provider server
// without monkey-patching or modifying production code paths.

let _activeRoutes: Record<TaskType, ProviderTarget[]> = ROUTES;

export function _testSetRoutes(newRoutes: Record<TaskType, ProviderTarget[]>) {
  if (process.env.NODE_ENV !== 'test') throw new Error('_testSetRoutes is test-only');
  _activeRoutes = newRoutes;
}

export function _testResetRoutes() {
  _activeRoutes = ROUTES;
}
```

### `scripts/stress.ts`
```typescript
// scripts/stress.ts
async function runStressTest() {
    console.log('🔥 Starting FreeRouter Stress Test...');
    const CONCURRENT_REQUESTS = 20;
    const API_KEY = process.env.ROUTER_API_KEYS?.split(',')[0] ?? '';

    if (!API_KEY) {
        console.log('⚠️  No ROUTER_API_KEYS found in env — requests will run unauthenticated.');
    }

    const payload = {
        model: 'code',
        messages: [{ role: 'user', content: 'Write a python script to calculate the fibonacci sequence.' }]
    };

    const start = Date.now();
    const promises = Array.from({ length: CONCURRENT_REQUESTS }).map((_, i) => {
        const reqStart = Date.now();
        return fetch('http://localhost:7766/v1/chat/completions', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                ...(API_KEY ? { 'Authorization': `Bearer ${API_KEY}` } : {})
            },
            body: JSON.stringify(payload)
        })
            .then(res => res.json())
            .then(data => {
                const latency = ((Date.now() - reqStart) / 1000).toFixed(2);
                const preview = data.choices?.[0]?.message?.content?.substring(0, 50) ?? '';
                const task = data._router?.task ?? '?';
                console.log(`  ✅ #${String(i).padStart(2, '0')} [${latency}s] task=${task} "${preview}..."`);
                return { id: i, success: true, preview };
            })
            .catch(err => {
                const latency = ((Date.now() - reqStart) / 1000).toFixed(2);
                console.log(`  ❌ #${String(i).padStart(2, '0')} [${latency}s] ${err.message}`);
                return { id: i, success: false, error: err.message };
            });
    });

    const results = await Promise.all(promises);
    const end = Date.now();

    const successes = results.filter(r => r.success).length;
    console.log(`\n📊 Results: ${successes}/${CONCURRENT_REQUESTS} succeeded in ${(end - start) / 1000}s`);

    if (successes === CONCURRENT_REQUESTS) {
        console.log('✅ STRESS TEST PASSED. The proxy is indestructible.');
    } else {
        console.log('❌ STRESS TEST FAILED. Check server logs for cascading 429s or timeouts.');
    }
}

runStressTest();
```

### `tests/sse.test.ts`
```typescript
/**
 * tests/sse.test.ts
 *
 * E2E Scenario 5: SSE Protocol Compliance
 *
 * Validates that FreeRouter's pseudo-streamer produces byte-perfect
 * OpenAI-compatible Server-Sent Events. If any frame is malformed,
 * Cursor / Continue.dev / OpenCode will crash or hang.
 *
 * Strategy:
 *   1. Spin up a minimal mock LLM provider (returns a known string).
 *   2. Rewire ROUTES so FreeRouter talks to the mock instead of real APIs.
 *   3. Spin up a test HTTP server that replicates the streaming logic.
 *   4. POST /v1/chat/completions with stream: true.
 *   5. Assert every SSE frame matches the OpenAI wire format.
 *
 * NOTE: We import from config.ts and router.ts ONLY — never server.ts.
 *       server.ts has top-level side effects (Bun.serve on :7766) that
 *       would collide with the dev server and break the test runner.
 */

import { describe, it, expect, beforeAll, afterAll } from 'bun:test';
import {
    _testSetRoutes,
    _testResetRoutes,
    freeRoute,
    type ProviderTarget,
    type TaskType,
} from '../src/router';
import { readConfig, writeConfig, CONFIG_DIR } from '../src/config';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';

// ─── Constants ────────────────────────────────────────────────────────────────

const MOCK_PORT = 19100;
const ROUTER_PORT = 19200;
const KNOWN_RESPONSE = 'The quick brown fox jumps over the lazy dog. This is a deterministic test response for SSE validation.';

// ─── Mock LLM Provider ───────────────────────────────────────────────────────

let mockServer: ReturnType<typeof Bun.serve>;
let routerServer: ReturnType<typeof Bun.serve>;

function startMockProvider() {
    mockServer = Bun.serve({
        port: MOCK_PORT,
        fetch(req) {
            const url = new URL(req.url);
            if (url.pathname === '/v1/chat/completions') {
                return Response.json({
                    id: 'mock-completion-001',
                    object: 'chat.completion',
                    choices: [{
                        index: 0,
                        message: { role: 'assistant', content: KNOWN_RESPONSE },
                        finish_reason: 'stop',
                    }],
                    usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
                });
            }
            return Response.json({ error: 'Not found' }, { status: 404 });
        },
    });
}

// ─── Test Routes (all point at mock provider) ─────────────────────────────────

const MOCK_ROUTES: Record<TaskType, ProviderTarget[]> = {
    triage: [
        { provider: 'mock', baseUrl: `http://localhost:${MOCK_PORT}/v1`, envKey: 'FREE_MOCK_KEY', model: 'mock-fast', maxContext: 128000 },
    ],
    extract: [
        { provider: 'mock', baseUrl: `http://localhost:${MOCK_PORT}/v1`, envKey: 'FREE_MOCK_KEY', model: 'mock-extract', maxContext: 128000 },
    ],
    analyze: [
        { provider: 'mock', baseUrl: `http://localhost:${MOCK_PORT}/v1`, envKey: 'FREE_MOCK_KEY', model: 'mock-analyze', maxContext: 128000 },
    ],
    code: [
        { provider: 'mock', baseUrl: `http://localhost:${MOCK_PORT}/v1`, envKey: 'FREE_MOCK_KEY', model: 'mock-code', maxContext: 128000 },
    ],
};

// ─── Pseudo-Streamer (replicates server.ts logic for isolated testing) ────────

function createSSEStream(resultText: string): { stream: ReadableStream; streamId: string } {
    const streamId = `chatcmpl-${crypto.randomUUID()}`;

    const stream = new ReadableStream({
        async start(controller) {
            // Init frame
            const initPayload = JSON.stringify({
                id: streamId,
                object: 'chat.completion.chunk',
                choices: [{ index: 0, delta: { role: 'assistant' } }],
            });
            controller.enqueue(new TextEncoder().encode(`data: ${initPayload}\n\n`));

            // Content chunks (25 chars each)
            const chunkSize = 25;
            for (let i = 0; i < resultText.length; i += chunkSize) {
                const chunk = resultText.slice(i, i + chunkSize);
                const payload = JSON.stringify({
                    id: streamId,
                    object: 'chat.completion.chunk',
                    choices: [{ index: 0, delta: { content: chunk } }],
                });
                controller.enqueue(new TextEncoder().encode(`data: ${payload}\n\n`));
                await new Promise(r => setTimeout(r, 5)); // 5ms for test speed
            }

            // Finish frame
            const finishPayload = JSON.stringify({
                id: streamId,
                object: 'chat.completion.chunk',
                choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            });
            controller.enqueue(new TextEncoder().encode(`data: ${finishPayload}\n\n`));
            controller.enqueue(new TextEncoder().encode(`data: [DONE]\n\n`));
            controller.close();
        },
    });

    return { stream, streamId };
}

// ─── Lifecycle ────────────────────────────────────────────────────────────────

beforeAll(() => {
    // Ensure test config directory exists with a mock key
    if (!fs.existsSync(CONFIG_DIR)) fs.mkdirSync(CONFIG_DIR, { recursive: true });
    writeConfig({
        keys: { FREE_MOCK_KEY: 'test-mock-key-12345' },
        deadKeys: [],
        cooldowns: {},
    });

    // 1. Start mock LLM provider
    startMockProvider();

    // 2. Rewire routes to point at mock
    _testSetRoutes(MOCK_ROUTES);

    // 3. Start a test server that exercises the REAL freeRoute + SSE logic
    routerServer = Bun.serve({
        port: ROUTER_PORT,
        async fetch(req) {
            const url = new URL(req.url);

            if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
                const body = await req.json() as {
                    model?: string;
                    messages?: Array<{ role: string; content: string }>;
                    max_tokens?: number;
                    stream?: boolean;
                };

                const messages = body.messages ?? [];
                const systemMsg = messages.find(m => m.role === 'system')?.content ?? '';
                const userMsgs = messages.filter(m => m.role === 'user');
                const lastUser = userMsgs[userMsgs.length - 1]?.content ?? '';
                const prompt = systemMsg ? `${systemMsg}\n\n${lastUser}` : lastUser;

                const apiKeys = readConfig().keys;

                // Route through the REAL freeRoute (which now talks to mock provider)
                const resultText = await freeRoute('analyze', prompt, {}, apiKeys);

                if (body.stream) {
                    const { stream } = createSSEStream(resultText);
                    return new Response(stream, {
                        headers: {
                            'Content-Type': 'text/event-stream',
                            'Cache-Control': 'no-cache',
                            'Connection': 'keep-alive',
                        },
                    });
                }

                return Response.json({
                    id: `chatcmpl-${Date.now()}`,
                    object: 'chat.completion',
                    choices: [{ index: 0, message: { role: 'assistant', content: resultText }, finish_reason: 'stop' }],
                });
            }

            return Response.json({ error: 'Not found' }, { status: 404 });
        },
    });

    console.log(`[test] Mock provider on :${MOCK_PORT}, Router on :${ROUTER_PORT}`);
});

afterAll(() => {
    mockServer?.stop();
    routerServer?.stop();
    _testResetRoutes();

    // Clean up test config
    const configFile = path.join(CONFIG_DIR, 'config.json');
    if (fs.existsSync(configFile)) fs.unlinkSync(configFile);
});

// ─── Helpers ──────────────────────────────────────────────────────────────────

interface SSEFrame {
    raw: string;          // The raw line after "data: "
    parsed: any | null;   // JSON.parse result, or null for [DONE]
    isDone: boolean;
}

function parseSSEResponse(rawText: string): SSEFrame[] {
    const frames: SSEFrame[] = [];
    // Split on double-newline boundaries (SSE frame delimiter)
    const blocks = rawText.split('\n\n').filter(b => b.trim().length > 0);

    for (const block of blocks) {
        const lines = block.split('\n');
        for (const line of lines) {
            if (line.startsWith('data: ')) {
                const data = line.slice(6);
                if (data === '[DONE]') {
                    frames.push({ raw: data, parsed: null, isDone: true });
                } else {
                    try {
                        frames.push({ raw: data, parsed: JSON.parse(data), isDone: false });
                    } catch {
                        // Malformed JSON — still record it for assertion failure
                        frames.push({ raw: data, parsed: null, isDone: false });
                    }
                }
            }
        }
    }
    return frames;
}

// Helper to make a streaming request
async function fetchStream(model: string = 'gpt-4o') {
    const res = await fetch(`http://localhost:${ROUTER_PORT}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            model,
            messages: [{ role: 'user', content: 'Hello' }],
            stream: true,
        }),
    });
    return res;
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('SSE Protocol Compliance (Scenario 5)', () => {

    it('should return correct Content-Type header for streaming response', async () => {
        const res = await fetchStream();

        expect(res.status).toBe(200);
        expect(res.headers.get('Content-Type')).toBe('text/event-stream');
        expect(res.headers.get('Cache-Control')).toBe('no-cache');

        // Consume body to prevent hanging
        await res.text();
    });

    it('every SSE frame should begin with "data: " prefix', async () => {
        const res = await fetchStream();
        const raw = await res.text();

        // Every non-empty line should start with "data: "
        const lines = raw.split('\n').filter(l => l.trim().length > 0);
        for (const line of lines) {
            expect(line.startsWith('data: ')).toBe(true);
        }
    });

    it('every frame except [DONE] should be valid JSON', async () => {
        const res = await fetchStream();
        const raw = await res.text();
        const frames = parseSSEResponse(raw);

        expect(frames.length).toBeGreaterThan(2); // At least init + content + finish + DONE

        for (const frame of frames) {
            if (frame.isDone) {
                expect(frame.raw).toBe('[DONE]');
            } else {
                // Must parse as valid JSON
                expect(frame.parsed).not.toBeNull();
                expect(() => JSON.parse(frame.raw)).not.toThrow();
            }
        }
    });

    it('the stream ID should be consistent across all frames', async () => {
        const res = await fetchStream();
        const raw = await res.text();
        const frames = parseSSEResponse(raw);
        const jsonFrames = frames.filter(f => !f.isDone);

        expect(jsonFrames.length).toBeGreaterThan(0);

        // All JSON frames must have the same 'id' field
        const firstId = jsonFrames[0].parsed.id;
        expect(firstId).toBeTruthy();
        expect(firstId).toMatch(/^chatcmpl-/);

        for (const frame of jsonFrames) {
            expect(frame.parsed.id).toBe(firstId);
        }
    });

    it('the first frame should contain role: assistant delta', async () => {
        const res = await fetchStream();
        const raw = await res.text();
        const frames = parseSSEResponse(raw);
        const first = frames[0];

        expect(first.isDone).toBe(false);
        expect(first.parsed.object).toBe('chat.completion.chunk');
        expect(first.parsed.choices[0].delta.role).toBe('assistant');
        expect(first.parsed.choices[0].index).toBe(0);
    });

    it('concatenated content deltas should reproduce the original response exactly', async () => {
        const res = await fetchStream();
        const raw = await res.text();
        const frames = parseSSEResponse(raw);

        // Extract content from delta frames (skip init, finish, and DONE)
        const contentChunks: string[] = [];
        for (const frame of frames) {
            if (frame.isDone) continue;
            const delta = frame.parsed?.choices?.[0]?.delta;
            if (delta?.content !== undefined) {
                contentChunks.push(delta.content);
            }
        }

        const reassembled = contentChunks.join('');
        expect(reassembled).toBe(KNOWN_RESPONSE);
    });

    it('the stream should terminate with finish_reason: stop then [DONE]', async () => {
        const res = await fetchStream();
        const raw = await res.text();
        const frames = parseSSEResponse(raw);

        // Last frame must be [DONE]
        const lastFrame = frames[frames.length - 1];
        expect(lastFrame.isDone).toBe(true);
        expect(lastFrame.raw).toBe('[DONE]');

        // Second-to-last must be the finish signal
        const finishFrame = frames[frames.length - 2];
        expect(finishFrame.isDone).toBe(false);
        expect(finishFrame.parsed.choices[0].finish_reason).toBe('stop');
        expect(finishFrame.parsed.choices[0].delta).toEqual({});
        expect(finishFrame.parsed.choices[0].index).toBe(0);
    });

    it('should produce the correct number of chunks for the known response', async () => {
        const res = await fetchStream();
        const raw = await res.text();
        const frames = parseSSEResponse(raw);

        // Expected: 1 init + ceil(len/25) content + 1 finish + 1 DONE
        const expectedContentChunks = Math.ceil(KNOWN_RESPONSE.length / 25);
        const expectedTotalFrames = 1 + expectedContentChunks + 1 + 1;

        expect(frames.length).toBe(expectedTotalFrames);
    });

    it('all JSON frames should have object: chat.completion.chunk', async () => {
        const res = await fetchStream();
        const raw = await res.text();
        const frames = parseSSEResponse(raw);
        const jsonFrames = frames.filter(f => !f.isDone);

        for (const frame of jsonFrames) {
            expect(frame.parsed.object).toBe('chat.completion.chunk');
        }
    });

    it('stream IDs should be UNIQUE per request (no collisions)', async () => {
        const [res1, res2] = await Promise.all([fetchStream(), fetchStream()]);
        const [raw1, raw2] = await Promise.all([res1.text(), res2.text()]);

        const frames1 = parseSSEResponse(raw1).filter(f => !f.isDone);
        const frames2 = parseSSEResponse(raw2).filter(f => !f.isDone);

        const id1 = frames1[0].parsed.id;
        const id2 = frames2[0].parsed.id;

        expect(id1).not.toBe(id2);
    });
});

// ─── Non-streaming baseline (ensures routing works at all) ────────────────────

describe('Non-Streaming Baseline', () => {
    it('should return a valid OpenAI chat completion response', async () => {
        const res = await fetch(`http://localhost:${ROUTER_PORT}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                model: 'gpt-4o',
                messages: [{ role: 'user', content: 'Hello' }],
                stream: false,
            }),
        });

        const data = await res.json() as any;
        expect(res.status).toBe(200);
        expect(data.choices[0].message.content).toBe(KNOWN_RESPONSE);
        expect(data.id).toMatch(/^chatcmpl-/);
    });
});
```

## 3. Opus's Loose Ends Analysis

A quick code scan reveals a few blind spots from the recent micro-mutex and timeout updates:

**1. Ghost Promises After Global Timeout**
The 8-second global timeout correctly uses `Promise.race([Promise.any(promises), globalTimeout])` to reject aggressively and free the client request. However, the background promises inside `callProvider` are only aborted when their own timeouts fire (e.g., up to 15s for analyze tasks). This causes "ghost promises" that keep network connections and memory open for another 7 seconds after the router effectively gave up. 

**2. Synchronous Reads/Writes in Setup Wizard vs. Worker Mutex**
`router.ts` relies on `updateConfigSafe` to manage state mutations safely (avoiding file write collisions), but the setup wizard in `server.ts` uses blocking `readConfig()` and `writeConfig()`. If a background job throws a Rate Limit 429 and attempts an atomic mutation precisely when the wizard saves the Groq API key, the file could potentially get corrupted. 

**3. Unhandled CLI Exec Rejection**
When the wizard runs `exec(${startCmd} ${url})`, it does so synchronously and without a callback. If `xdg-open` or `start` fails because of a missing system command, it may trigger an unhandled exception or dump stderr abruptly, crashing the startup process.

**4. Redundant Type Guards At The Server Edge**
`server.ts` validates the `/route` task parameter by hard-checking `!['triage', 'extract', 'analyze', 'code'].includes(task)`. If `TaskType` changes in the router logic, `server.ts` requires a manual hard-coded update.
