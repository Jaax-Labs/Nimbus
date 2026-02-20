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
 *   anything containing "triage"  → triage  (fast, ~150ms)
 *   anything containing "extract" → extract (structured output, ~500ms)
 *   anything else                 → analyze (best quality, ~1.5s)
 */

// Bun automatically loads .env at startup — no dotenv package needed.
import { freeRoute, routerStatus, type TaskType, type RouteOptions } from './router.js';
import { readConfig, writeConfig, updateConfigSafe, CONFIG_DIR, CONFIG_FILE, type RouterConfig } from './config.js';
import * as readline from 'readline/promises';
import { exec } from 'child_process';
import * as crypto from 'crypto';

// Re-export config utilities so existing consumers of server.ts don't break
export { readConfig, writeConfig, updateConfigSafe, CONFIG_DIR, CONFIG_FILE, type RouterConfig };


export async function runSetupWizard(config: RouterConfig) {
  if (process.env.NODE_ENV === 'test') return; // Skip interactive wizard in test mode

  // If they already have keys, skip the wizard
  if (Object.keys(config.keys).length > 0) return;

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

  // ANSI Color codes
  const reset = '\x1b[0m';
  const bold = '\x1b[1m';
  const green = '\x1b[32m';
  const blue = '\x1b[34m';
  const cyan = '\x1b[36m';
  const yellow = '\x1b[33m';

  console.log(`${cyan}      _  _ ${reset}`);
  console.log(`${cyan}    (  )  )_ ${reset}`);
  console.log(`${cyan}   (   (   ) ) ${reset}  ${bold}NIMBUS${reset}`);
  console.log(`${cyan}  (__________ ) ${reset}  The little cloud that routes your AI.${reset}\n`);

  // Step 1: Auto-generate their local Router Key
  const localKey = `sk-fr-${crypto.randomBytes(16).toString('hex')}`;
  await updateConfigSafe((cfg) => {
    cfg.keys['ROUTER_AUTH_KEY'] = localKey;
  });

  console.log(`${bold}We will open your browser to grab free API keys.${reset}`);
  console.log('You only have to do this once.\n');

  const providers = [
    { name: 'Groq', env: 'FREE_GROQ_API_KEY', url: 'https://console.groq.com/keys', pitch: 'Provides lightning-fast Llama 3 models.' },
    { name: 'NVIDIA NIM', env: 'FREE_NIM_API_KEY', url: 'https://build.nvidia.com/explore/discover', pitch: 'Provides the massive Qwen 235B coding model.' },
    { name: 'GitHub Models', env: 'FREE_GITHUB_API_KEY', url: 'https://github.com/marketplace/models', pitch: 'Provides excellent fallbacks for DeepSeek.' }
  ];

  for (const p of providers) {
    const answer = await rl.question(`${bold}Setup ${p.name}?${reset} (${p.pitch}) [Y/n]: `);
    if (answer.toLowerCase() !== 'n') {
      console.log(`${blue}➜ Press Enter to open ${p.name} dashboard...${reset} (or Ctrl+C to abort)`);
      await rl.question('');

      const startCmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start' : 'xdg-open';
      exec(`${startCmd} ${p.url}`, () => { });

      const key = await rl.question(`Paste your ${p.name} ${bold}API Key${reset} here: `);
      if (key.trim()) {
        const trimmedKey = key.trim();
        await updateConfigSafe((cfg) => {
          cfg.keys[p.env] = trimmedKey;
        });
        console.log(`${green}✅ ${p.name} Key Saved!${reset}\n`);
      } else {
        console.log(`${yellow}⚠️  No key provided. Skipping ${p.name}...${reset}\n`);
      }
    } else {
      console.log(`⏭️  Skipped ${p.name}.\n`);
    }
  }

  rl.close();

  // Step 2: The Grand Finale Instructions
  console.log(`\n${green}🎉 SETUP COMPLETE! You are ready to code.${reset}`);
  console.log(`${cyan}╔══════════════════════════════════════════════════╗${reset}`);
  console.log(`${cyan}║${reset} ${bold}IDE CONFIGURATION${reset}                               ${cyan}║${reset}`);
  console.log(`${cyan}╠══════════════════════════════════════════════════╣${reset}`);
  console.log(`${cyan}║${reset} 📍 Base URL: ${bold}http://localhost:7766/v1${reset}      ${cyan}║${reset}`);
  console.log(`${cyan}║${reset} 🔑 API Key:  ${bold}${localKey}${reset}  ${cyan}║${reset}`);
  console.log(`${cyan}║${reset} 🧠 Model:    ${bold}code${reset} (or any model name)     ${cyan}║${reset}`);
  console.log(`${cyan}╚══════════════════════════════════════════════════╝${reset}\n`);

  console.log(`${yellow}💡 Tip: To run silently in the background later, run:${reset}`);
  console.log(`   ${blue}nohup ./freerouter-mac > router.log 2>&1 &${reset}\n`);

  console.log('Starting Nimbus daemon...\n');
}

const PORT = parseInt(process.env.FREE_ROUTER_PORT ?? '7766', 10);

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

// ─── Model name → task type ───────────────────────────────────────────────────

function modelToTask(model: string): TaskType {
  const m = model.toLowerCase();
  if (m.includes('gpt-4') || m.includes('claude-3.5') || m.includes('o1') || m.includes('deepseek') || m === 'code') {
    return 'code';
  }
  return 'chat'; // Catch-all for gpt-3.5, haiku, llama-3, etc.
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
  console.log(`\n[📥 INBOUND] Model: ${body.model || 'unknown'} | Tokens mapped to task: ${task}`);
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
  console.log(`\n[📥 INBOUND] Raw Route Task: ${task} | Prompt Length: ${prompt.length}`);
  if (!task || !prompt) {
    return Response.json({ error: 'Missing required fields: task, prompt' }, { status: 400 });
  }
  if (!['chat', 'code'].includes(task)) {
    return Response.json({ error: 'task must be: chat | code' }, { status: 400 });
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

await runSetupWizard(readConfig());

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

console.log(`[nimbus] Listening on http://localhost:${PORT}`);
console.log(`[nimbus] Auth: ${validKeys.size > 0 ? `${validKeys.size} key(s) active` : 'open (set ROUTER_API_KEYS to enable)'}`);
console.log('[nimbus] POST /v1/chat/completions  OpenAI-compatible (Cursor, Kilo Code)');
console.log('[nimbus] POST /route                { task, prompt } → { result, latencyMs }');
console.log('[nimbus] GET  /health               status + cooldowns');

process.on('SIGINT', () => { server.stop(); process.exit(0); });
