#!/usr/bin/env bun
/**
 * eval-cli.ts
 *
 * CLI entrypoint for Nimbus Eval Mode.
 *
 * Usage:
 *   bun eval "Your prompt here" [options]
 *     --task chat|code|triage    Force task pool (default: auto-detect)
 *     --top N                    After eval, start transient proxy with top N winners
 *     --output path.md           Save report to file
 *     --no-judge                 Skip LLM judge (objective metrics only)
 *     --batch-size N             Models per batch (default: 3)
 */

import * as fs from 'fs';
import { readConfig } from './config.js';
import { runEval, formatMarkdownReport, formatConsoleReport, type EvalOptions } from './eval.js';
import type { TaskType, ModelProfile } from './profiles.js';

// ─── Arg Parsing ─────────────────────────────────────────────────────────────

const args = process.argv.slice(2);

if (args.length === 0 || args.includes('--help') || args.includes('-h')) {
  console.log(`
Usage: bun eval "Your prompt here" [options]

Options:
  --task chat|code|triage    Force task pool (default: auto-detect)
  --top N                    After eval, start transient proxy with top N winners
  --output path.md           Save report to file
  --no-judge                 Skip LLM judge (objective metrics only)
  --batch-size N             Models per batch (default: 3)
  --help, -h                 Show this help
`);
  process.exit(0);
}

function getArg(name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

// Extract prompt (first arg that doesn't start with --)
const prompt = args.find(a => !a.startsWith('--'));
if (!prompt) {
  console.error('Error: No prompt provided. Usage: bun eval "Your prompt here"');
  process.exit(1);
}

// Parse eval-specific options
const evalOptions: EvalOptions = {};

const taskArg = getArg('--task');
if (taskArg && ['chat', 'code', 'triage'].includes(taskArg)) {
  evalOptions.task = taskArg as TaskType;
}

if (args.includes('--no-judge')) evalOptions.noJudge = true;

const batchArg = getArg('--batch-size');
if (batchArg) evalOptions.batchSize = parseInt(batchArg, 10);

// CLI-only options (not part of EvalOptions)
const topN = (() => { const v = getArg('--top'); return v ? parseInt(v, 10) : 0; })();
const outputPath = getArg('--output');

// ─── Run ─────────────────────────────────────────────────────────────────────

const config = readConfig();
const apiKeys = config.keys;

const messages = [{ role: 'user', content: prompt }];

const report = await runEval(messages, apiKeys, evalOptions);

// Print console report
console.log(formatConsoleReport(report));

// Save markdown if --output
if (outputPath) {
  const md = formatMarkdownReport(report);
  fs.writeFileSync(outputPath, md, 'utf-8');
  console.log(`\nReport saved to ${outputPath}`);
}

// Start transient proxy if --top N
if (topN > 0) {
  const successful = report.results
    .filter(r => !r.error && r.content.length > 0)
    .sort((a, b) => {
      // Combined score: 0.4 * normalized objective + 0.6 * judge
      const objA = a.tps ?? 0;
      const objB = b.tps ?? 0;
      const maxObj = Math.max(objA, objB, 1);
      const normA = objA / maxObj;
      const normB = objB / maxObj;
      const scoreA = 0.4 * normA + 0.6 * ((a.judgeScore ?? 5) / 10);
      const scoreB = 0.4 * normB + 0.6 * ((b.judgeScore ?? 5) / 10);
      return scoreB - scoreA;
    });

  const winners = successful.slice(0, topN);
  const topModels = winners.map(r => `${r.provider}/${r.model}`);

  console.log(`\n[nimbus eval] Starting transient proxy with top ${topN} models: ${topModels.join(', ')}`);

  // Dynamically import router and profiles to build filtered routes
  const { ALL_MODEL_PROFILES } = await import('./profiles.js');
  const { setActiveRoutes } = await import('./router.js');

  const topSet = new Set(topModels);
  const filteredRoutes: Record<TaskType, ModelProfile[]> = {
    chat: ALL_MODEL_PROFILES.chat.filter(p => topSet.has(`${p.provider}/${p.model}`)),
    code: ALL_MODEL_PROFILES.code.filter(p => topSet.has(`${p.provider}/${p.model}`)),
    triage: ALL_MODEL_PROFILES.triage.filter(p => topSet.has(`${p.provider}/${p.model}`)),
  };

  setActiveRoutes(filteredRoutes);

  // Start the server
  const PORT = parseInt(process.env.FREE_ROUTER_PORT ?? '7766', 10);

  const server = Bun.serve({
    port: PORT,
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/')) {
        return Response.json({
          status: 'ok',
          mode: 'eval-transient',
          topModels,
          port: PORT,
        });
      }
      if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
        const { freeRoute } = await import('./router.js');
        const body = await req.json() as { model?: string; messages?: Array<{ role: string; content: string }>; max_tokens?: number };
        const msgs = body.messages ?? [];
        const userMsg = msgs.filter(m => m.role === 'user').at(-1)?.content ?? '';
        const task = evalOptions.task ?? 'chat';
        try {
          const result = await freeRoute(task, userMsg, { messages: msgs, maxTokens: body.max_tokens }, apiKeys);
          return Response.json({
            id: `chatcmpl-eval-${Date.now()}`,
            object: 'chat.completion',
            model: result.winnerModel ?? 'eval-transient',
            choices: [{ index: 0, message: { role: 'assistant', content: result.content }, finish_reason: 'stop' }],
          });
        } catch (err) {
          return Response.json({ error: { message: String(err) } }, { status: 503 });
        }
      }
      return Response.json({ error: 'Not found' }, { status: 404 });
    },
  });

  console.log(`[nimbus eval] Transient proxy active with top ${topN} models. http://localhost:${PORT}`);
  console.log(`[nimbus eval] Ctrl+C to exit.\n`);
  process.on('SIGINT', () => { server.stop(); process.exit(0); });
}
