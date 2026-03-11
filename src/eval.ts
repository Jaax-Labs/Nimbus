/**
 * eval.ts
 *
 * Nimbus Eval Mode — sends a prompt to 1 best model per provider,
 * collects all responses with streaming performance metrics,
 * optionally runs an LLM judge, and returns a comparative report.
 *
 * Purely additive — does not modify or interfere with proxy mode.
 */

import {
  type TaskType,
  type ModelProfile,
  ALL_MODEL_PROFILES,
} from './profiles.js';

import {
  type RequestContext,
  scoreCandidate,
  callProvider,
  estimateTokenCount,
  detectComplexity,
  getProviderBudget,
  passesHardFilters,
  INSTANCE_USER_AGENT,
} from './router.js';

import { readConfig } from './config.js';
import { runPreflight, logPreflightSummary, formatPreflightMarkdown, type PreflightReport } from './eval-preflight.js';
import { runFilters, stripCodeFences, formatFilterSummary, formatFilterConsole, type FilterResult, type CustomCheck, type CompiledCheck } from './eval-filters.js';
import { ANSI, pad, rpad, stripThinkingTags } from './eval-format.js';

// ─── Types ───────────────────────────────────────────────────────────────────

export interface EvalOptions {
  task?: TaskType;
  noJudge?: boolean;
  batchSize?: number;
  checks?: CustomCheck[];
}

export interface EvalResult {
  model: string;
  provider: string;
  content: string;
  ttftMs: number | null;      // time to first token (streaming only)
  tps: number | null;         // tokens per second
  totalLatencyMs: number;
  outputTokens: number;
  inputTokens: number;
  schemaAdherence: boolean | null; // null if not a JSON prompt
  filters: FilterResult | null;
  judgeScore: number | null;
  judgeReason: string | null;
  error: string | null;
}

export interface EvalReport {
  prompt: string;
  task: TaskType;
  modelCount: number;
  totalTimeMs: number;
  judgeModel: string | null;
  preflightReport: PreflightReport | null;
  results: EvalResult[];
}

// ─── Shared Constants ────────────────────────────────────────────────────────

const MAX_TOKENS: Record<TaskType, number> = { code: 4096, triage: 256, chat: 1024 };

// ─── Model Selection ─────────────────────────────────────────────────────────

export function selectBestPerProvider(
  task: TaskType,
  messages: Array<{ role: string; content: string }>,
  apiKeys: Record<string, string>,
): ModelProfile[] {
  const promptTokens = estimateTokenCount(messages);
  const complexity = detectComplexity(messages);

  const ctx: RequestContext = {
    promptTokens,
    maxTokens: MAX_TOKENS[task],
    hasTools: false,
    toolCount: 0,
    toolTokens: 0,
    task,
    conversationTurns: 1,
    complexity,
  };

  const config = readConfig();
  const pool = ALL_MODEL_PROFILES[task];

  // Score all profiles, group by provider, keep highest per provider
  const providerBest = new Map<string, { profile: ModelProfile; score: number }>();

  for (const profile of pool) {
    if (!apiKeys[profile.envKey]) continue;

    // Reuse the same hard filters freeRoute() applies (deadKeys, cooldowns, budget, context fit)
    if (!passesHardFilters(profile, promptTokens, MAX_TOKENS[task], { deadKeys: config.deadKeys, cooldowns: config.cooldowns ?? {} }, Date.now())) {
      continue;
    }

    const budget = getProviderBudget(profile.envKey);
    const score = scoreCandidate(profile, ctx, budget);
    if (score === -Infinity) continue;

    const existing = providerBest.get(profile.provider);
    if (!existing || score > existing.score) {
      providerBest.set(profile.provider, { profile, score });
    }
  }

  return Array.from(providerBest.values())
    .sort((a, b) => b.score - a.score)
    .map(e => e.profile);
}

// ─── Streaming Provider Call ─────────────────────────────────────────────────

interface StreamingResult {
  content: string;
  ttftMs: number | null;
  tps: number | null;
  totalLatencyMs: number;
  outputTokens: number;
}

async function callProviderStreaming(
  target: ModelProfile,
  messages: Array<{ role: string; content: string }>,
  maxTokens: number,
  apiKeys: Record<string, string>,
): Promise<StreamingResult> {
  const apiKey = apiKeys[target.envKey];
  if (!apiKey) throw new Error(`Missing API key for ${target.envKey}`);

  const body: Record<string, unknown> = {
    model: target.model,
    messages,
    max_tokens: maxTokens,
    stream: true,
  };

  if (target.noThink && target.provider !== 'groq') {
    body.chat_template_kwargs = { thinking_mode: 'no-think' };
  }

  const startTime = performance.now();
  let ttftMs: number | null = null;
  let accumulated = '';

  try {
    const res = await fetch(`${target.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'User-Agent': INSTANCE_USER_AGENT,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });

    // Handle error status codes consistently with router.ts
    if (res.status === 401 || res.status === 403) {
      throw new Error(`DEAD_KEY: ${target.provider}`);
    }
    if (res.status === 429) {
      throw new Error(`429 rate limit: ${target.provider}/${target.model}`);
    }
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status}: ${errText.slice(0, 200)}`);
    }

    if (!res.body) {
      throw new Error('No response body for streaming');
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';

      for (const line of lines) {
        if (!line.startsWith('data: ')) continue;
        const data = line.slice(6).trim();
        if (data === '[DONE]') continue;

        try {
          const parsed = JSON.parse(data);
          const delta = parsed.choices?.[0]?.delta;
          if (delta?.content) {
            if (ttftMs === null) {
              ttftMs = performance.now() - startTime;
            }
            accumulated += delta.content;
          }
        } catch {
          // Skip malformed SSE chunks
        }
      }
    }

    const totalLatencyMs = performance.now() - startTime;

    // Strip thinking tags if present
    const content = stripThinkingTags(accumulated);
    const outputTokens = Math.ceil(content.length / 4);
    const tps = totalLatencyMs > 0 ? (outputTokens / (totalLatencyMs / 1000)) : null;

    return { content, ttftMs, tps, totalLatencyMs, outputTokens };
  } catch (streamErr) {
    // Fallback to non-streaming
    console.log(`[eval] Streaming failed for ${target.provider}/${target.model}, falling back to non-streaming`);
    const fallbackStart = performance.now();

    const result = await callProvider(
      target,
      messages,
      maxTokens,
      30_000,
      apiKeys,
    );

    const totalLatencyMs = performance.now() - fallbackStart;
    const outputTokens = Math.ceil(result.content.length / 4);
    const tps = totalLatencyMs > 0 ? (outputTokens / (totalLatencyMs / 1000)) : null;

    return {
      content: result.content,
      ttftMs: null,  // Can't measure TTFT in non-streaming
      tps,
      totalLatencyMs,
      outputTokens,
    };
  }
}

// ─── Batched Execution ───────────────────────────────────────────────────────

async function executeBatched(
  models: ModelProfile[],
  messages: Array<{ role: string; content: string }>,
  task: TaskType,
  apiKeys: Record<string, string>,
  batchSize: number = 3,
  customChecks?: CustomCheck[],
): Promise<EvalResult[]> {
  const maxTokens = MAX_TOKENS[task];
  const inputTokens = estimateTokenCount(messages);
  const results: EvalResult[] = [];

  // Pre-compile custom check regexes once (not per-model)
  const compiledChecks: CompiledCheck[] | undefined = customChecks?.map(c => ({
    ...c,
    compiled: c.type === 'regex' ? (() => { try { return new RegExp(c.value); } catch { return null; } })() : null,
  }));

  // Pre-compute schema check once (not per-model)
  const lastMsg = messages[messages.length - 1]?.content ?? '';
  const isJsonPrompt = lastMsg.toLowerCase().includes('json') ||
                       lastMsg.toLowerCase().includes('respond in json');

  // Split into batches
  const batches: ModelProfile[][] = [];
  for (let i = 0; i < models.length; i += batchSize) {
    batches.push(models.slice(i, i + batchSize));
  }

  for (let bi = 0; bi < batches.length; bi++) {
    if (bi > 0) {
      await new Promise(r => setTimeout(r, 300)); // cooldown between batches
    }

    const batch = batches[bi];
    console.log(`[eval] Batch ${bi + 1}/${batches.length}: ${batch.map(m => `${m.provider}/${m.model}`).join(', ')}`);

    const settled = await Promise.allSettled(
      batch.map(async (model): Promise<EvalResult> => {
        try {
          const sr = await callProviderStreaming(model, messages, maxTokens, apiKeys);

          // Schema adherence check (only if prompt asks for JSON)
          let schemaAdherence: boolean | null = null;
          if (isJsonPrompt) {
            try {
              JSON.parse(sr.content);
              schemaAdherence = true;
            } catch {
              schemaAdherence = false;
            }
          }

          // Run Layer 1 deterministic filters
          const filters = runFilters(sr.content, task, lastMsg, compiledChecks);

          return {
            model: model.model,
            provider: model.provider,
            content: sr.content,
            ttftMs: sr.ttftMs !== null ? Math.round(sr.ttftMs) : null,
            tps: sr.tps !== null ? Math.round(sr.tps * 10) / 10 : null,
            totalLatencyMs: Math.round(sr.totalLatencyMs),
            outputTokens: sr.outputTokens,
            inputTokens,
            schemaAdherence,
            filters,
            judgeScore: null,
            judgeReason: null,
            error: null,
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          console.log(`[eval] Error from ${model.provider}/${model.model}: ${msg}`);
          return {
            model: model.model,
            provider: model.provider,
            content: '',
            ttftMs: null,
            tps: null,
            totalLatencyMs: 0,
            outputTokens: 0,
            inputTokens,
            schemaAdherence: null,
            filters: null,
            judgeScore: null,
            judgeReason: null,
            error: msg,
          };
        }
      }),
    );

    for (const outcome of settled) {
      if (outcome.status === 'fulfilled') {
        results.push(outcome.value);
      }
      // rejected shouldn't happen since we catch in the inner try/catch
      if (outcome.status === 'rejected') {
        results.push({
          model: 'unknown',
          provider: 'unknown',
          content: '',
          ttftMs: null,
          tps: null,
          totalLatencyMs: 0,
          outputTokens: 0,
          inputTokens,
          schemaAdherence: null,
          filters: null,
          judgeScore: null,
          judgeReason: null,
          error: String(outcome.reason),
        });
      }
    }
  }

  return results;
}

// ─── Fisher-Yates Shuffle ────────────────────────────────────────────────────

function shuffle<T>(arr: T[]): T[] {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// ─── LLM Judge ───────────────────────────────────────────────────────────────

// Judge preference order: highest quality models from different providers
const JUDGE_CANDIDATES: Array<{ provider: string; model: string; envKey: string; baseUrl: string }> = [
  { provider: 'gemini', model: 'gemini-2.5-pro', envKey: 'FREE_GEMINI_API_KEY', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai' },
  { provider: 'mistral', model: 'mistral-large-latest', envKey: 'FREE_MISTRAL_API_KEY', baseUrl: 'https://api.mistral.ai/v1' },
  { provider: 'fireworks', model: 'accounts/fireworks/models/kimi-k2-instruct-0905', envKey: 'FREE_FIREWORKS_API_KEY', baseUrl: 'https://api.fireworks.ai/inference/v1' },
  { provider: 'github', model: 'gpt-4.1', envKey: 'FREE_GITHUB_API_KEY', baseUrl: 'https://models.inference.ai.azure.com' },
  { provider: 'groq', model: 'openai/gpt-oss-120b', envKey: 'FREE_GROQ_API_KEY', baseUrl: 'https://api.groq.com/openai/v1' },
  { provider: 'cerebras', model: 'gpt-oss-120b', envKey: 'FREE_CEREBRAS_API_KEY', baseUrl: 'https://api.cerebras.ai/v1' },
];

async function runJudge(
  results: EvalResult[],
  prompt: string,
  apiKeys: Record<string, string>,
): Promise<{ judgeModel: string; judgeProvider: string } | null> {
  // Filter to successful results
  const successful = results.filter(r => !r.error && r.content.length > 0);
  if (successful.length < 2) return null;

  // Select judge: first candidate with a configured API key
  const judge = JUDGE_CANDIDATES.find(c => apiKeys[c.envKey]);
  if (!judge) {
    console.log('[eval] No judge model available (no API keys configured for judge candidates)');
    return null;
  }

  console.log(`[eval] Judge: ${judge.provider}/${judge.model}`);

  // Assign random labels and shuffle (position bias mitigation)
  const labels = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const shuffled = shuffle(successful.map((r, i) => ({ ...r, label: labels[i] })));

  const responsesBlock = shuffled.map(r => {
    const snippet = r.content.length > 2000 ? r.content.slice(0, 2000) + '...' : r.content;
    return `### Response ${r.label}\n${snippet}`;
  }).join('\n\n');

  const judgePrompt = `You are an impartial AI response evaluator. Score each response to the following prompt on a scale of 1-10.

## Original Prompt
${prompt}

## Responses
${responsesBlock}

## Scoring Rules
- Evaluate ACCURACY and HELPFULNESS, not length. Shorter correct answers score higher than verbose incorrect ones.
- Score each response independently on a 1-10 scale.
- Output ONLY valid JSON with no markdown formatting, no code blocks, no extra text.

Output format:
{"evaluations": [{"label": "A", "score": 7, "reason": "Brief reason"}, ...]}`;

  try {
    const res = await fetch(`${judge.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKeys[judge.envKey]}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: judge.model,
        messages: [{ role: 'user', content: judgePrompt }],
        max_tokens: 2048,
        temperature: 0,
        stream: false,
      }),
      signal: AbortSignal.timeout(60_000),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      console.log(`[eval] Judge failed: HTTP ${res.status} - ${errText.slice(0, 100)}`);
      return null;
    }

    const data = await res.json() as { choices: Array<{ message: { content: string } }> };
    let raw = data.choices?.[0]?.message?.content ?? '';

    // Strip thinking tags and markdown code blocks
    raw = stripThinkingTags(raw);
    raw = stripCodeFences(raw);

    let parsed: { evaluations: Array<{ label: string; score: number; reason: string }> };
    try {
      parsed = JSON.parse(raw);
    } catch {
      console.log(`[eval] Judge returned unparseable JSON: ${raw.slice(0, 100)}`);
      return null;
    }

    // Map scores back to results
    for (const evalItem of parsed.evaluations) {
      const match = shuffled.find(r => r.label === evalItem.label);
      if (match) {
        const original = results.find(r => r.provider === match.provider && r.model === match.model);
        if (original) {
          // Cross-family exclusion: judge can't score its own provider
          if (original.provider === judge.provider) {
            original.judgeScore = null;
            original.judgeReason = '(excluded: same provider as judge)';
          } else {
            original.judgeScore = evalItem.score;
            original.judgeReason = evalItem.reason;
          }
        }
      }
    }

    return { judgeModel: judge.model, judgeProvider: judge.provider };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.log(`[eval] Judge error: ${msg}`);
    return null;
  }
}

// ─── Result Sorting ──────────────────────────────────────────────────────────

function sortResults(results: EvalResult[]): EvalResult[] {
  return [...results]
    .filter(r => !r.error)
    .sort((a, b) => {
      // Sort by judge score (desc), then by totalLatencyMs (asc)
      if (a.judgeScore !== null && b.judgeScore !== null) return b.judgeScore - a.judgeScore;
      if (a.judgeScore !== null) return -1;
      if (b.judgeScore !== null) return 1;
      return a.totalLatencyMs - b.totalLatencyMs;
    });
}

// ─── Markdown Formatter ──────────────────────────────────────────────────────

function formatSnippet(content: string, maxLen: number = 120): string {
  const oneLine = content.replace(/\n/g, ' ').trim();
  if (oneLine.length <= maxLen) return '`' + oneLine + '`';
  return '`' + oneLine.slice(0, maxLen - 3) + '...`';
}

export function formatMarkdownReport(report: EvalReport): string {
  const sorted = sortResults(report.results);
  const failed = report.results.filter(r => r.error);

  let md = `## Nimbus Eval Report\n`;
  md += `**Prompt:** "${report.prompt.length > 200 ? report.prompt.slice(0, 200) + '...' : report.prompt}"\n`;
  md += `**Task:** ${report.task} | **Models:** ${report.modelCount} | **Total time:** ${(report.totalTimeMs / 1000).toFixed(1)}s`;
  if (report.judgeModel) md += ` | **Judge:** ${report.judgeModel}`;
  md += '\n\n';

  // Pre-flight summary
  if (report.preflightReport) {
    md += formatPreflightMarkdown(report.preflightReport);
  }

  // Table header
  md += `| # | Model | Provider | TTFT | TPS | Tokens | Latency | Judge | Checks | Snippet |\n`;
  md += `|---|-------|----------|------|-----|--------|---------|-------|--------|---------|\n`;

  sorted.forEach((r, i) => {
    const ttft = r.ttftMs !== null ? `${r.ttftMs}ms` : 'n/a';
    const tps = r.tps !== null ? `${r.tps}` : 'n/a';
    const judge = r.judgeScore !== null ? `${r.judgeScore}/10` : r.judgeReason ?? 'n/a';
    const checks = r.filters ? formatFilterSummary(r.filters) : 'n/a';
    const snippet = formatSnippet(r.content);
    md += `| ${i + 1} | ${r.model} | ${r.provider} | ${ttft} | ${tps} | ${r.outputTokens} | ${r.totalLatencyMs}ms | ${judge} | ${checks} | ${snippet} |\n`;
  });

  if (failed.length > 0) {
    md += `\n### Failed Models\n`;
    for (const r of failed) {
      md += `- **${r.provider}/${r.model}**: ${r.error}\n`;
    }
  }

  // Full responses in collapsible blocks
  md += '\n### Full Responses\n\n';
  for (const r of sorted) {
    md += `<details><summary>${r.model} (${r.provider})</summary>\n\n`;
    md += r.content + '\n\n';
    md += `</details>\n\n`;
  }

  return md;
}

export function formatConsoleReport(report: EvalReport): string {
  const sorted = sortResults(report.results);
  const failed = report.results.filter(r => r.error);

  const { BOLD, DIM, GREEN, YELLOW, RED, CYAN, RESET } = ANSI;

  let out = '';
  out += `\n${BOLD}${CYAN}=== Nimbus Eval Report ===${RESET}\n`;
  out += `${DIM}Prompt:${RESET} "${report.prompt.length > 100 ? report.prompt.slice(0, 100) + '...' : report.prompt}"\n`;
  out += `${DIM}Task:${RESET} ${report.task} | ${DIM}Models:${RESET} ${report.modelCount} | ${DIM}Time:${RESET} ${(report.totalTimeMs / 1000).toFixed(1)}s`;
  if (report.judgeModel) out += ` | ${DIM}Judge:${RESET} ${report.judgeModel}`;
  out += '\n\n';

  // Header
  out += `${BOLD}  # ${pad('Model', 45)} ${pad('Provider', 12)} ${rpad('TTFT', 8)} ${rpad('TPS', 8)} ${rpad('Tokens', 8)} ${rpad('Latency', 10)} ${rpad('Judge', 8)}  Checks${RESET}\n`;
  out += `${'─'.repeat(130)}\n`;

  sorted.forEach((r, i) => {
    const rank = `${i + 1}`.padStart(3);
    const ttft = r.ttftMs !== null ? `${r.ttftMs}ms` : 'n/a';
    const tps = r.tps !== null ? `${r.tps}` : 'n/a';
    const judge = r.judgeScore !== null ? `${r.judgeScore}/10` : 'n/a';
    const checks = r.filters ? formatFilterConsole(r.filters) : 'n/a';
    const color = i === 0 ? GREEN : i < 3 ? YELLOW : '';
    const reset = color ? RESET : '';
    out += `${color} ${rank} ${pad(r.model, 45)} ${pad(r.provider, 12)} ${rpad(ttft, 8)} ${rpad(tps, 8)} ${rpad(String(r.outputTokens), 8)} ${rpad(r.totalLatencyMs + 'ms', 10)} ${rpad(judge, 8)}${reset}  ${checks}\n`;
  });

  if (failed.length > 0) {
    out += `\n${RED}Failed:${RESET}\n`;
    for (const r of failed) {
      out += `  ${RED}x${RESET} ${r.provider}/${r.model}: ${r.error}\n`;
    }
  }

  return out;
}

// ─── Main Entry Point ────────────────────────────────────────────────────────

export async function runEval(
  messages: Array<{ role: string; content: string }>,
  apiKeys: Record<string, string>,
  options: EvalOptions = {},
): Promise<EvalReport> {
  const prompt = messages.filter(m => m.role === 'user').at(-1)?.content ?? '';

  // Use server.ts detectTask for consistency (dynamic import to avoid circular dep)
  let task: TaskType;
  if (options.task) {
    task = options.task;
  } else {
    const { detectTask } = await import('./server.js');
    task = detectTask(messages, '');
  }

  console.log(`\n[eval] Starting eval — task: ${task}, prompt: "${prompt.slice(0, 80)}..."`);

  // Select best model per provider
  let models = selectBestPerProvider(task, messages, apiKeys);
  console.log(`[eval] Selected ${models.length} models: ${models.map(m => `${m.provider}/${m.model}`).join(', ')}`);

  // Pre-flight budget check — exclude exhausted/dead providers
  const preflightReport = runPreflight(models, apiKeys);
  logPreflightSummary(preflightReport);

  // Filter out excluded providers
  if (preflightReport.excludedProviders.length > 0) {
    const excluded = new Set(preflightReport.excludedProviders);
    models = models.filter(m => !excluded.has(m.provider));
  }

  if (models.length === 0) {
    return {
      prompt,
      task,
      modelCount: 0,
      totalTimeMs: 0,
      judgeModel: null,
      preflightReport,
      results: [],
    };
  }

  const startTime = performance.now();

  // Execute batched calls
  const results = await executeBatched(
    models,
    messages,
    task,
    apiKeys,
    options.batchSize ?? 3,
    options.checks,
  );

  // Run judge (unless --no-judge)
  let judgeModel: string | null = null;
  if (!options.noJudge) {
    const judgeResult = await runJudge(results, prompt, apiKeys);
    if (judgeResult) {
      judgeModel = `${judgeResult.judgeProvider}/${judgeResult.judgeModel}`;
    }
  }

  const totalTimeMs = Math.round(performance.now() - startTime);

  return {
    prompt,
    task,
    modelCount: models.length,
    totalTimeMs,
    judgeModel,
    preflightReport,
    results,
  };
}
