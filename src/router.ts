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

export type TaskType = 'chat' | 'code';

export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface ProviderResponse {
  content: string;
  tool_calls?: ToolCall[];
}

export interface RouteOptions {
  maxTokens?: number;
  systemPrompt?: string;
  timeoutMs?: number;
  messages?: Array<{ role: string; content: string }>;
  tools?: unknown[];
  tool_choice?: unknown;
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

// Benchmark evidence (Feb 21 2026, standardized TypeScript retry function):
// Quality Tier 1: SambaNova DeepSeek-V3.2 (3.2s), Mistral codestral (4.2s),
//                 Groq GPT-OSS-120B (1.5s), SambaNova GPT-OSS-120B (4.2s),
//                 GitHub GPT-4.1-mini (1.7s)
// Quality Tier 2: SambaNova DeepSeek-V3.1 (1.6s), Groq Scout-17B (1.2s),
//                 Mistral small (1.8s), SambaNova DeepSeek-V3-0324 (1.5s)
// Quality Tier 3: Cerebras llama3.1-8b (0.4s), SambaNova Qwen3-235B (3.8s)
// Quality Tier 4: HF Llama-3.1-8B (broken), NIM Qwen3-235B (null content)
//
// Strategy: code = quality-first (best model fires first, longer stagger)
//           chat = speed-first (fastest model fires first)
const ROUTES: Record<TaskType, ProviderTarget[]> = {
  chat: [
    { provider: 'groq', baseUrl: 'https://api.groq.com/openai/v1', envKey: 'FREE_GROQ_API_KEY', model: 'meta-llama/llama-4-scout-17b-16e-instruct', maxContext: 128000 },
    { provider: 'cerebras', baseUrl: 'https://api.cerebras.ai/v1', envKey: 'FREE_CEREBRAS_API_KEY', model: 'llama3.1-8b', maxContext: 128000 },
    { provider: 'groq', baseUrl: 'https://api.groq.com/openai/v1', envKey: 'FREE_GROQ_API_KEY', model: 'openai/gpt-oss-120b', maxContext: 128000 },
    { provider: 'mistral', baseUrl: 'https://api.mistral.ai/v1', envKey: 'FREE_MISTRAL_API_KEY', model: 'mistral-small-latest', maxContext: 128000 },
    { provider: 'github', baseUrl: 'https://models.inference.ai.azure.com', envKey: 'FREE_GITHUB_API_KEY', model: 'gpt-4.1-mini', maxContext: 8192 },
  ],
  code: [
    { provider: 'sambanova', baseUrl: 'https://api.sambanova.ai/v1', envKey: 'FREE_SAMBANOVA_API_KEY', model: 'DeepSeek-V3.2', maxContext: 128000 },
    { provider: 'mistral', baseUrl: 'https://api.mistral.ai/v1', envKey: 'FREE_MISTRAL_API_KEY', model: 'codestral-latest', maxContext: 256000 },
    { provider: 'groq', baseUrl: 'https://api.groq.com/openai/v1', envKey: 'FREE_GROQ_API_KEY', model: 'openai/gpt-oss-120b', maxContext: 128000 },
    { provider: 'sambanova', baseUrl: 'https://api.sambanova.ai/v1', envKey: 'FREE_SAMBANOVA_API_KEY', model: 'DeepSeek-V3.1', maxContext: 128000 },
    { provider: 'github', baseUrl: 'https://models.inference.ai.azure.com', envKey: 'FREE_GITHUB_API_KEY', model: 'gpt-4.1-mini', maxContext: 8192 },
  ]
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
  tools?: unknown[],
  toolChoice?: unknown,
): Promise<ProviderResponse> {
  const apiKey = apiKeys[target.envKey];
  if (!apiKey) throw new Error(`Missing API key for ${target.envKey}`);

  const body: Record<string, unknown> = {
    model: target.model,
    messages,
    max_tokens: maxTokens,
    stream: false, // explicitly disable streaming — some providers (SambaNova) default to SSE
  };

  // Forward tool calling fields when present
  if (tools && tools.length > 0) {
    body.tools = tools;
    if (toolChoice !== undefined) body.tool_choice = toolChoice;
  }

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
      console.log(`\n[🛑 Quarantined] Key dead for ${target.provider}. Routing around it...`);
      throw new Error(`DEAD_KEY: ${target.provider}`);
    }

    if (res.status === 429) {
      updateConfigSafe((config) => {
        config.cooldowns[target.envKey] = Date.now() + 60000;
      });
      console.log(`[💤 Sleepy] 429 Rate limit mapped for ${target.provider}. Cooldown initiated.`);
      throw new Error(`429 rate limit: ${target.provider}/${target.model}`);
    }

    if (!res.ok) {
      const errBody = await res.text();
      console.log(`[Router] HTTP ${res.status} from ${target.provider}/${target.model} - ${errBody.slice(0, 100)}`);
      throw new Error(`HTTP ${res.status}: ${errBody.slice(0, 200)}`);
    }

    const data = await res.json() as {
      choices: Array<{
        message: {
          content: string | null;
          reasoning_content?: string;
          tool_calls?: ToolCall[];
        };
      }>;
    };

    const msg = data.choices?.[0]?.message;
    if (!msg) throw new Error('Empty response from provider');

    // If the model returned tool_calls, pass them through directly
    if (msg.tool_calls && msg.tool_calls.length > 0) {
      console.log(`[🔧 Tools] ${target.provider}/${target.model} returned ${msg.tool_calls.length} tool call(s)`);
      return {
        content: msg.content ?? '',
        tool_calls: msg.tool_calls,
      };
    }

    // Thinking models put final answer in content (after enough tokens),
    // intermediate in reasoning_content. We always want the final content.
    const raw = msg.content ?? msg.reasoning_content ?? '';
    if (!raw.trim()) throw new Error('Empty content in response');

    // Strip <think>...</think> blocks (Qwen3, DeepSeek-R1 on Groq include these inline)
    const content = raw.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
    if (!content) throw new Error('Response was all thinking, no final content');

    return { content };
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
): Promise<ProviderResponse> {
  const {
    maxTokens = task === 'chat' ? 500 : 4096,
    systemPrompt,
    timeoutMs = task === 'chat' ? 5_000 : 25_000,
  } = options;

  // If full conversation history was passed (from /v1/chat/completions), use it directly.
  // Otherwise construct a simple [system?, user] array from prompt + systemPrompt.
  const messages: Array<{ role: string; content: string }> = options.messages
    ? options.messages
    : (() => {
        const msgs: Array<{ role: string; content: string }> = [];
        if (systemPrompt) msgs.push({ role: 'system', content: systemPrompt });
        msgs.push({ role: 'user', content: prompt });
        return msgs;
      })();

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
    // Stagger delay: code tasks get 2s (quality models need runway), chat gets 800ms (speed)
    const baseStagger = task === 'code' ? 2000 : 800;
    const staggerDelay = baseStagger + Math.floor(Math.random() * 400);

    // Wait for our turn in the stagger sequence
    if (index > 0) {
      await new Promise(resolve => setTimeout(resolve, index * staggerDelay));
    }

    // Double-check cooldown AFTER the wait, in case a faster concurrent request just tripped a 429
    const currentConfig = readConfig();
    const cooldownExpiry = currentConfig.cooldowns[target.envKey] || 0;
    if (Date.now() < cooldownExpiry || currentConfig.deadKeys.includes(target.envKey)) {
      console.log(`[💤 Sleepy] ${target.provider}/${target.model} skipped (cooldown or dead)`);
      throw new Error(`[${target.provider}/${target.model}] Cooled down or dead during stagger`);
    }

    try {
      console.log(`[⚡ Turbo] Firing speculative request to ${target.provider}/${target.model}...`);
      const res = await callProvider(target, messages, maxTokens, timeoutMs, apiKeys, options.tools, options.tool_choice);
      console.log(`[☁️  Nimbus] Success: ${target.provider}/${target.model}`);
      return res;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(`[${target.provider}/${target.model}] ${msg}`);
      throw err; // Must throw so Promise.any knows this specific promise failed
    }
  });

  // Code tasks get longer global timeout (quality models need 4-5s)
  const GLOBAL_TIMEOUT_MS = task === 'code' ? 30000 : 8000;

  // Create a promise that strictly rejects after the timeout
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
    if (hadDeadKey && !result.tool_calls) {
      result.content += '\n\n// ⚠️ FreeRouter Warning: One of your API keys has expired. Run "free-router setup" to update it.';
    }

    console.log(`[🟢 SUCCESS] Routed successfully via ${validCandidates[0].provider} (or fastest staggered fallback).`);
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
export const chatRoute = (prompt: string, opts?: RouteOptions) => freeRoute('chat', prompt, opts);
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
