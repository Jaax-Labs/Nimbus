#!/usr/bin/env bun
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
 *   model name contains "triage" / cheap model tokens → triage  (fast, ~150ms)
 *   code signals in content (code blocks, file ext)   → code    (best code quality, ~1.5s)
 *   everything else                                   → chat    (reasoning-first, ~1s)
 */

// Bun automatically loads .env at startup — no dotenv package needed.
import { freeRoute, routerStatus, estimateTokenCount, type TaskType, type RouteOptions, type ProviderResponse } from './router.js';
import { readConfig, writeConfig, updateConfigSafe, CONFIG_DIR, CONFIG_FILE, type RouterConfig } from './config.js';
import { runSetupWizard } from './setup.js';
import { ALL_MODEL_PROFILES_FLAT } from './profiles.js';
import { runPreflight, logPreflightSummary, type PreflightReport } from './eval-preflight.js';
import * as crypto from 'crypto';

// Re-export so existing consumers of server.ts don't break
export { readConfig, writeConfig, updateConfigSafe, CONFIG_DIR, CONFIG_FILE, type RouterConfig };
export { runSetupWizard } from './setup.js';

const PORT = parseInt(process.env.FREE_ROUTER_PORT ?? '7766', 10);

// ─── Eval Gate ────────────────────────────────────────────────────────────────
const evalEnabled = process.argv.includes('--eval');

function openAIError(status: number, message: string, type = 'server_error') {
  return Response.json({ error: { message, type } }, { status });
}

function plainError(status: number, message: string) {
  return Response.json({ error: message }, { status });
}

// ─── Auth ─────────────────────────────────────────────────────────────────────

const validKeys = new Set<string>(
  (process.env.ROUTER_API_KEYS ?? '').split(',').map(k => k.trim()).filter(Boolean),
);

function checkAuth(req: Request): boolean {
  const config = readConfig();
  const allValidKeys = new Set<string>([
    ...validKeys,
    ...(config.keys['ROUTER_AUTH_KEY'] ? [config.keys['ROUTER_AUTH_KEY']] : [])
  ]);

  if (allValidKeys.size === 0) return true; // open if no keys configured

  const auth = req.headers.get('Authorization') ?? req.headers.get('authorization') ?? '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  return allValidKeys.has(token);
}

// ─── Task detection ───────────────────────────────────────────────────────────

/** Phrases in system prompts that indicate a coding IDE context.
 *  Keep these specific — broad substrings like 'write a' or 'function' match
 *  non-code requests and route them to the code pool unnecessarily. */
const CODE_SYSTEM_SIGNALS = [
  'coding assistant', 'code completion', 'programming assistant',
  'software engineer', 'software developer', 'you are a developer',
  'write code', 'implement', 'debug', 'fix the bug', 'refactor',
  'codebase', 'repository', 'pull request', 'code review',
  'type annotation', 'linting', 'unit test', 'test suite',
];

/** Model name tokens that force triage pool regardless of content */
const TRIAGE_MODEL_TOKENS = ['haiku', 'gpt-3.5', '-mini', 'flash-lite', '-3b', '-1b'];

/**
 * Detect the correct task pool from message content + model name hint.
 *
 * Priority order:
 *   1. Explicit task name in model field ('code', 'chat', 'triage')
 *   2. Cheap/fast model token → triage
 *   3. Content signals: code blocks, file extensions, coding phrases in system prompt
 *   4. Model name heuristics as final fallback
 */
export function detectTask(messages: Array<{ role: string; content: string }>, modelHint: string): TaskType {
  const m = modelHint.toLowerCase();

  // 1. Explicit task name takes absolute priority
  if (m === 'triage' || m.includes('triage')) return 'triage';
  if (m === 'chat') return 'chat';
  if (m === 'code') return 'code';

  // 2. Cheap/fast model token → triage (quality doesn't matter for these)
  if (TRIAGE_MODEL_TOKENS.some(tok => m.includes(tok))) return 'triage';

  // 3. Content-aware detection — inspect what the IDE actually sent
  const systemContent = messages.find(msg => msg.role === 'system')?.content ?? '';
  const lastUser = messages.filter(msg => msg.role === 'user').at(-1)?.content ?? '';
  const combined = systemContent + '\n' + lastUser;

  const hasCodeBlock = /```/.test(combined);
  const hasFileExt = /\.(ts|tsx|js|jsx|py|go|rs|java|cpp|c|rb|swift|kt|cs)\b/.test(combined);
  const hasCodePhrase = CODE_SYSTEM_SIGNALS.some(s => combined.toLowerCase().includes(s));

  if (hasCodeBlock || hasFileExt || hasCodePhrase) {
    return 'code';
  }

  // 4. Model name heuristics as final fallback
  if (
    m.includes('gpt-4') || m.includes('claude-3.5') || m.includes('o1') ||
    m.includes('deepseek') || m.includes('codestral') || m.includes('kimi') ||
    m.includes('qwen3-235') || m.includes('gemini-2.5') || m.includes('scout')
  ) {
    return 'code';
  }

  return 'chat';
}

// ─── Handlers ─────────────────────────────────────────────────────────────────

/** OpenAI-compatible endpoint for Cursor, Kilo Code, Continue.dev, etc. */
async function handleOpenAI(req: Request): Promise<Response> {
  if (!checkAuth(req)) {
    return openAIError(401, 'Invalid API key', 'invalid_request_error');
  }

  type OpenAIBody = {
    model?: string;
    messages?: Array<{ role: string; content: string }>;
    max_tokens?: number;
    stream?: boolean;
    tools?: unknown[];
    tool_choice?: unknown;
  };

  let body: OpenAIBody;
  try {
    body = await req.json() as OpenAIBody;
  } catch {
    return openAIError(400, 'Invalid JSON', 'invalid_request_error');
  }

  const messages = body.messages ?? [];
  if (messages.length === 0) {
    return openAIError(400, 'messages array is empty', 'invalid_request_error');
  }

  // Extract last user message for logging/signature, but pass full conversation to the router
  const userMsgs = messages.filter(m => m.role === 'user');
  const lastUser = userMsgs[userMsgs.length - 1]?.content ?? '';
  const prompt = lastUser;

  const task = detectTask(messages, body.model ?? '');
  const hasTools = body.tools && body.tools.length > 0;
  console.log(`\n[📥 INBOUND] Task: ${task} | Messages: ${messages.length}${hasTools ? ` | Tools: ${body.tools!.length}` : ''}`);
  const opts: RouteOptions = { messages };
  if (body.max_tokens) opts.maxTokens = body.max_tokens;
  if (body.tools) opts.tools = body.tools;
  if (body.tool_choice !== undefined) opts.tool_choice = body.tool_choice;

  const apiKeys = readConfig().keys;

  if (body.stream) {
    let result: ProviderResponse;
    try {
      result = await freeRoute(task, prompt, opts, apiKeys);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return openAIError(503, msg);
    }
    const streamId = `chatcmpl-${crypto.randomUUID()}`;

    const stream = new ReadableStream({
      async start(controller) {
        const enc = new TextEncoder();
        const send = (obj: unknown) => controller.enqueue(enc.encode(`data: ${JSON.stringify(obj)}\n\n`));

        // Send the standard OpenAI stream initialization
        send({ id: streamId, object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant' } }] });

        if (result.tool_calls && result.tool_calls.length > 0) {
          // Stream tool calls in OpenAI format
          for (let i = 0; i < result.tool_calls.length; i++) {
            const tc = result.tool_calls[i];
            // First chunk: tool call id + function name
            send({ id: streamId, object: 'chat.completion.chunk', choices: [{ index: 0, delta: { tool_calls: [{ index: i, id: tc.id, type: 'function', function: { name: tc.function.name, arguments: '' } }] } }] });
            // Stream arguments in chunks
            const args = tc.function.arguments;
            const chunkSize = 50;
            for (let j = 0; j < args.length; j += chunkSize) {
              send({ id: streamId, object: 'chat.completion.chunk', choices: [{ index: 0, delta: { tool_calls: [{ index: i, function: { arguments: args.slice(j, j + chunkSize) } }] } }] });
              await new Promise(r => setTimeout(r, 5));
            }
          }
          // Finish with tool_calls reason
          send({ id: streamId, object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
        } else {
          // Stream text content as before
          const chunkSize = 25;
          for (let i = 0; i < result.content.length; i += chunkSize) {
            send({ id: streamId, object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: result.content.slice(i, i + chunkSize) } }] });
            await new Promise(r => setTimeout(r, 10));
          }
          send({ id: streamId, object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
        }

        controller.enqueue(enc.encode(`data: [DONE]\n\n`));
        controller.close();
      }
    });

    return new Response(stream, {
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
        'x-nimbus-model': result.winnerModel ?? 'unknown',
        'Access-Control-Expose-Headers': 'x-nimbus-model',
      },
    });
  }

  const start = Date.now();
  let result: ProviderResponse;
  try {
    result = await freeRoute(task, prompt, opts, apiKeys);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return openAIError(503, msg);
  }

  const model = result.winnerModel ?? body.model ?? 'fr-analyze';
  const message: Record<string, unknown> = { role: 'assistant', content: result.content || null };
  if (result.tool_calls && result.tool_calls.length > 0) {
    message.tool_calls = result.tool_calls;
  }

  return Response.json({
    id: `chatcmpl-fr-${Date.now()}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message, finish_reason: result.tool_calls ? 'tool_calls' : 'stop' }],
    usage: (() => {
      const promptTokens = estimateTokenCount(messages, opts.tools);
      const completionTokens = Math.ceil(result.content.length / 4);
      return { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens };
    })(),
    _router: { task, model: result.winnerModel, latencyMs: Date.now() - start },
  });
}

/** Raw endpoint for scripts */
async function handleRoute(req: Request): Promise<Response> {
  if (!checkAuth(req)) {
    return plainError(401, 'Invalid API key');
  }

  type RouteBody = { task: TaskType; prompt: string; options?: RouteOptions };
  let body: RouteBody;
  try {
    body = await req.json() as RouteBody;
  } catch {
    return plainError(400, 'Invalid JSON body');
  }

  const { task, prompt, options } = body;
  console.log(`\n[📥 INBOUND] Raw Route Task: ${task} | Prompt Length: ${prompt.length}`);
  if (!task || !prompt) {
    return plainError(400, 'Missing required fields: task, prompt');
  }
  if (!['triage', 'chat', 'code'].includes(task)) {
    return plainError(400, 'task must be: triage | chat | code');
  }

  const start = Date.now();
  try {
    const result = await freeRoute(task, prompt, options ?? {}, readConfig().keys);
    return Response.json({ result: result.content, latencyMs: Date.now() - start });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return plainError(503, msg);
  }
}

// Cache preflight for /health to avoid repeated computation when polled frequently
let _healthPreflight: { data: PreflightReport; at: number } | null = null;
function getHealthPreflight(): PreflightReport {
  const now = Date.now();
  if (!_healthPreflight || now - _healthPreflight.at > 30_000) {
    _healthPreflight = { data: runPreflight(ALL_MODEL_PROFILES_FLAT, readConfig().keys), at: now };
  }
  return _healthPreflight.data;
}

function handleHealth(): Response {
  const config = readConfig();
  const preflight = getHealthPreflight();
  return Response.json({
    status: 'ok',
    port: PORT,
    auth: (() => {
      const configKey = config.keys['ROUTER_AUTH_KEY'];
      const total = validKeys.size + (configKey ? 1 : 0);
      return total > 0 ? `${total} key(s) configured` : 'open (no keys set)';
    })(),
    ...routerStatus(),
    preflight: {
      eligible: preflight.entries.length,
      excluded: preflight.excludedProviders,
      warnings: preflight.entries.filter(e => e.warning).map(e => ({
        provider: e.provider,
        model: e.model,
        warning: e.warning,
        rpdRemaining: e.rpdRemaining,
        budgetSource: e.budgetSource,
      })),
    },
    timestamp: new Date().toISOString(),
  });
}

async function handleReset(): Promise<Response> {
  console.log('\n[nimbus] 🔄 Reset requested — wiping config and restarting setup...');

  // Wipe config to factory defaults
  writeConfig({ keys: {}, deadKeys: [], cooldowns: {} });

  // Re-run the interactive setup wizard (reads from stdin)
  await runSetupWizard(readConfig());

  // Reload the auth keys from the fresh config
  const freshConfig = readConfig();
  validKeys.clear();
  const envKeys = (process.env.ROUTER_API_KEYS ?? '').split(',').map(k => k.trim()).filter(Boolean);
  for (const k of envKeys) validKeys.add(k);
  if (freshConfig.keys['ROUTER_AUTH_KEY']) validKeys.add(freshConfig.keys['ROUTER_AUTH_KEY']);

  return Response.json({
    status: 'reset_complete',
    auth_key: freshConfig.keys['ROUTER_AUTH_KEY'] ?? null,
    providers: Object.keys(freshConfig.keys).filter(k => k !== 'ROUTER_AUTH_KEY').length,
  });
}

/** Lazy-cached eval module import (avoids loading eval.ts at server startup) */
let _evalModule: typeof import('./eval.js') | null = null;
async function getEvalModule() {
  if (!_evalModule) _evalModule = await import('./eval.js');
  return _evalModule;
}

/** Eval endpoint for programmatic benchmarking */
async function handleEval(req: Request): Promise<Response> {
  if (!evalEnabled) {
    return Response.json(
      { error: 'Eval mode is not enabled. Start Nimbus with --eval to activate.' },
      { status: 400 },
    );
  }

  if (!checkAuth(req)) {
    return Response.json({ error: { message: 'Invalid API key', type: 'invalid_request_error' } }, { status: 401 });
  }

  let body: { messages?: Array<{ role: string; content: string }>; options?: Record<string, unknown> };
  try {
    body = await req.json() as typeof body;
  } catch {
    return Response.json({ error: { message: 'Invalid JSON', type: 'invalid_request_error' } }, { status: 400 });
  }

  const messages = body.messages ?? [];
  if (messages.length === 0) {
    return Response.json({ error: { message: 'messages array is empty', type: 'invalid_request_error' } }, { status: 400 });
  }

  const apiKeys = readConfig().keys;
  const { runEval } = await getEvalModule();
  const report = await runEval(messages, apiKeys, body.options ?? {});
  return Response.json(report, { headers: { 'Content-Type': 'application/json' } });
}

// ─── Server ───────────────────────────────────────────────────────────────────

await runSetupWizard(readConfig());

// Pre-flight budget check at startup
const startupPreflight = runPreflight(ALL_MODEL_PROFILES_FLAT, readConfig().keys);
logPreflightSummary(startupPreflight);

const server = Bun.serve({
  port: PORT,
  async fetch(req) {
    const url = new URL(req.url);
    if (req.method === 'POST' && url.pathname === '/v1/chat/completions') return handleOpenAI(req);
    if (req.method === 'POST' && url.pathname === '/v1/eval/completions') return handleEval(req);
    if (req.method === 'POST' && url.pathname === '/route') return handleRoute(req);
    if (req.method === 'POST' && url.pathname === '/reset') return handleReset();
    if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/')) return handleHealth();
    return plainError(404, 'Not found');
  },
});

const startupConfig = readConfig();
const hasConfigKey = !!startupConfig.keys['ROUTER_AUTH_KEY'];
const totalKeys = validKeys.size + (hasConfigKey ? 1 : 0);
console.log(`[nimbus] Listening on http://localhost:${PORT}`);
console.log(`[nimbus] Auth: ${totalKeys > 0 ? `${totalKeys} key(s) active` : 'open (set ROUTER_API_KEYS to enable)'}`);
console.log(`[nimbus] Eval endpoint: ${evalEnabled ? 'ACTIVE (--eval flag detected)' : 'DISABLED (start with --eval to activate)'}`);
console.log('[nimbus] POST /v1/chat/completions  OpenAI-compatible (Cursor, Kilo Code)');
console.log('[nimbus] POST /route                { task, prompt } → { result, latencyMs }');
console.log(`[nimbus] POST /v1/eval/completions   eval mode — ${evalEnabled ? 'enabled' : 'disabled'}`);
console.log('[nimbus] POST /reset                 wipe config + re-run setup wizard');
console.log('[nimbus] GET  /health               status + cooldowns');
console.log(`\n☁️  Nimbus is running. Waiting for requests... (Ctrl+C to stop)\n`);

process.on('SIGINT', () => { server.stop(); process.exit(0); });
