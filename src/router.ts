/**
 * router.ts
 *
 * Local OpenRouter replacement — routes AI tasks to the best available free provider.
 * Uses score-based routing: each candidate earns a score per request context; highest
 * score fires first. Falls back through remaining candidates on 429/timeout/error.
 */

import { readConfig, updateConfigSafe } from './config.js';
import {
  type TaskType,
  type ModelProfile,
  ALL_MODEL_PROFILES,
  ALL_MODEL_PROFILES_FLAT,
  loadProbeResults,
  applyProbeResults,
  buildBootstrapBudgets,
} from './profiles.js';

export type { TaskType, ModelProfile };
export type ProviderTarget = ModelProfile; // backward compat alias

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

// ─── Startup: apply probe-measured data ──────────────────────────────────────

const _probeResults = loadProbeResults();
applyProbeResults(ALL_MODEL_PROFILES_FLAT, _probeResults);

// ─── Provider Affinity ───────────────────────────────────────────────────────

const AFFINITY_WINDOW_MS = 5 * 60 * 1000;
let lastWinner: { envKey: string; at: number } | null = null;

// ─── Escalating Cooldown for Persistent Errors (400s) ────────────────────────

const ERROR_COOLDOWN_LADDER = [5 * 60_000, 30 * 60_000, 2 * 60 * 60_000];
const providerErrorCounts: Map<string, number> = new Map();

// ─── In-Memory Budget Tracking ────────────────────────────────────────────────

export interface ProviderBudget {
  rpmLimit: number | null;
  rpdLimit: number | null;
  tpmLimit: number | null;
  tpdLimit: number | null;
  tpmMonthLimit: number | null;
  rpmRemaining: number | null;
  rpdRemaining: number | null;
  tpmRemaining: number | null;
  tpdRemaining: number | null;
  tpmMonthRemaining: number | null;
  retryAfterMs: number | null;
  lastUpdated: number;
}

function makeDefaultBudget(defaults: Partial<ProviderBudget>): ProviderBudget {
  return {
    rpmLimit: null, rpdLimit: null, tpmLimit: null, tpdLimit: null, tpmMonthLimit: null,
    rpmRemaining: null, rpdRemaining: null, tpmRemaining: null, tpdRemaining: null, tpmMonthRemaining: null,
    retryAfterMs: null, lastUpdated: 0,
    ...defaults,
  };
}

const BASE_BOOTSTRAP: Record<string, Partial<ProviderBudget>> = {
  FREE_GROQ_API_KEY:      { rpdLimit: 1000,  tpmLimit: 8000,  rpdRemaining: 1000,  tpmRemaining: 8000 },
  FREE_CEREBRAS_API_KEY:  { rpmLimit: 30, rpdLimit: 14400, tpmLimit: 60000, tpdLimit: 1000000, rpmRemaining: 30, rpdRemaining: 14400, tpmRemaining: 60000, tpdRemaining: 1000000 },
  FREE_MISTRAL_API_KEY:   { rpmLimit: 60, tpmLimit: 50000, tpmMonthLimit: 4000000, rpmRemaining: 60, tpmRemaining: 50000, tpmMonthRemaining: 4000000 },
  FREE_SAMBANOVA_API_KEY: { rpdLimit: 20, tpdLimit: 200000, rpdRemaining: 20, tpdRemaining: 200000 },
  FREE_GITHUB_API_KEY:    { rpdLimit: 1000, tpdLimit: 1000000, rpdRemaining: 1000, tpdRemaining: 1000000 },
  // NIM: finite one-time credit allotment — tracked via RPM only (no RPD header)
  FREE_NIM_API_KEY:       { rpmLimit: 40, rpmRemaining: 40 },
  // Gemini: 15 RPM, 1K RPD, 250K TPM free tier
  FREE_GEMINI_API_KEY:    { rpmLimit: 15, rpdLimit: 1000, tpmLimit: 250000, rpmRemaining: 15, rpdRemaining: 1000, tpmRemaining: 250000 },
};

const probeBudgets = buildBootstrapBudgets(_probeResults);
const BOOTSTRAP_BUDGETS: Record<string, ProviderBudget> = Object.fromEntries(
  Object.entries(BASE_BOOTSTRAP).map(([envKey, base]) => {
    const probeData = probeBudgets.get(envKey);
    const merged: Partial<ProviderBudget> = { ...base };
    if (probeData) {
      if (probeData.rpmLimit !== undefined) { merged.rpmLimit = probeData.rpmLimit; merged.rpmRemaining = probeData.rpmLimit ?? undefined; }
      if (probeData.rpdLimit !== undefined) { merged.rpdLimit = probeData.rpdLimit; merged.rpdRemaining = probeData.rpdLimit ?? undefined; }
      if (probeData.tpmLimit !== undefined) { merged.tpmLimit = probeData.tpmLimit; merged.tpmRemaining = probeData.tpmLimit ?? undefined; }
      if (probeData.tpdLimit !== undefined) { merged.tpdLimit = probeData.tpdLimit; merged.tpdRemaining = probeData.tpdLimit ?? undefined; }
      if (probeData.tpmMonthLimit !== undefined) { merged.tpmMonthLimit = probeData.tpmMonthLimit; merged.tpmMonthRemaining = probeData.tpmMonthLimit ?? undefined; }
    }
    return [envKey, makeDefaultBudget(merged)];
  })
);

const providerBudgets: Map<string, ProviderBudget> = new Map(
  Object.entries(BOOTSTRAP_BUDGETS).map(([k, v]) => [k, { ...v }])
);

// ─── Header Parsing ──────────────────────────────────────────────────────────

function parseDurationMs(s: string): number {
  let ms = 0;
  const mMatch = s.match(/([\d.]+)m(?!s)/);
  const sMatch = s.match(/([\d.]+)s/);
  const msMatch = s.match(/([\d.]+)ms/);
  if (mMatch) ms += parseFloat(mMatch[1]) * 60000;
  if (sMatch) ms += parseFloat(sMatch[1]) * 1000;
  if (msMatch) ms += parseFloat(msMatch[1]);
  return ms || 0;
}

function parseRetryAfter(header: string | null): number | null {
  if (!header) return null;
  const n = Number(header);
  if (!isNaN(n)) {
    if (n > 1_000_000_000) return n * 1000;
    return Date.now() + n * 1000;
  }
  const d = Date.parse(header);
  if (!isNaN(d)) return d;
  const ms = parseDurationMs(header);
  if (ms > 0) return Date.now() + ms;
  return null;
}

function h(headers: Headers, name: string): number | null {
  const v = headers.get(name);
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return isNaN(n) ? null : n;
}

function parseRateLimitHeaders(provider: string, envKey: string, headers: Headers): void {
  const budget = providerBudgets.get(envKey);
  if (!budget) return;

  switch (provider) {
    case 'groq': {
      budget.rpdLimit = h(headers, 'x-ratelimit-limit-requests') ?? budget.rpdLimit;
      budget.tpmLimit = h(headers, 'x-ratelimit-limit-tokens') ?? budget.tpmLimit;
      budget.rpdRemaining = h(headers, 'x-ratelimit-remaining-requests') ?? budget.rpdRemaining;
      budget.tpmRemaining = h(headers, 'x-ratelimit-remaining-tokens') ?? budget.tpmRemaining;
      const resetTokens = headers.get('x-ratelimit-reset-tokens');
      if (resetTokens) {
        const ms = parseDurationMs(resetTokens);
        if (ms > 0 && ms < 120000) budget.retryAfterMs = Date.now() + ms;
      }
      break;
    }
    case 'cerebras': {
      budget.rpmLimit = h(headers, 'x-ratelimit-limit-requests-minute') ?? budget.rpmLimit;
      budget.rpdLimit = h(headers, 'x-ratelimit-limit-requests-day') ?? budget.rpdLimit;
      budget.tpmLimit = h(headers, 'x-ratelimit-limit-tokens-minute') ?? budget.tpmLimit;
      budget.tpdLimit = h(headers, 'x-ratelimit-limit-tokens-day') ?? budget.tpdLimit;
      budget.rpmRemaining = h(headers, 'x-ratelimit-remaining-requests-minute') ?? budget.rpmRemaining;
      budget.rpdRemaining = h(headers, 'x-ratelimit-remaining-requests-day') ?? budget.rpdRemaining;
      budget.tpmRemaining = h(headers, 'x-ratelimit-remaining-tokens-minute') ?? budget.tpmRemaining;
      budget.tpdRemaining = h(headers, 'x-ratelimit-remaining-tokens-day') ?? budget.tpdRemaining;
      break;
    }
    case 'mistral': {
      budget.rpmLimit = h(headers, 'x-ratelimit-limit-req-minute') ?? budget.rpmLimit;
      budget.tpmLimit = h(headers, 'x-ratelimit-limit-tokens-minute') ?? budget.tpmLimit;
      budget.tpmMonthLimit = h(headers, 'x-ratelimit-limit-tokens-month') ?? budget.tpmMonthLimit;
      budget.rpmRemaining = h(headers, 'x-ratelimit-remaining-req-minute') ?? budget.rpmRemaining;
      budget.tpmRemaining = h(headers, 'x-ratelimit-remaining-tokens-minute') ?? budget.tpmRemaining;
      budget.tpmMonthRemaining = h(headers, 'x-ratelimit-remaining-tokens-month') ?? budget.tpmMonthRemaining;
      break;
    }
    case 'sambanova': {
      budget.rpdLimit = h(headers, 'x-ratelimit-limit-requests-day') ?? budget.rpdLimit;
      budget.rpdRemaining = h(headers, 'x-ratelimit-remaining-requests-day') ?? budget.rpdRemaining;
      budget.tpdLimit = h(headers, 'x-ratelimit-limit-tokens-day') ?? budget.tpdLimit;
      budget.tpdRemaining = h(headers, 'x-ratelimit-remaining-tokens-day') ?? budget.tpdRemaining;
      const resetDay = headers.get('x-ratelimit-reset-requests-day');
      if (resetDay) {
        const ts = Number(resetDay);
        if (!isNaN(ts) && ts > 1e9 && ts < 1e12) budget.retryAfterMs = ts * 1000;
      }
      break;
    }
    case 'github': {
      budget.rpdLimit = h(headers, 'x-ratelimit-limit-requests') ?? budget.rpdLimit;
      budget.tpdLimit = h(headers, 'x-ratelimit-limit-tokens') ?? budget.tpdLimit;
      budget.rpdRemaining = h(headers, 'x-ratelimit-remaining-requests') ?? budget.rpdRemaining;
      budget.tpdRemaining = h(headers, 'x-ratelimit-remaining-tokens') ?? budget.tpdRemaining;
      break;
    }
    case 'nim': {
      budget.rpmLimit = h(headers, 'x-ratelimit-limit-requests') ?? budget.rpmLimit;
      budget.rpmRemaining = h(headers, 'x-ratelimit-remaining-requests') ?? budget.rpmRemaining;
      budget.tpmLimit = h(headers, 'x-ratelimit-limit-tokens') ?? budget.tpmLimit;
      budget.tpmRemaining = h(headers, 'x-ratelimit-remaining-tokens') ?? budget.tpmRemaining;
      const retryAfterNim = headers.get('retry-after');
      if (retryAfterNim) budget.retryAfterMs = parseRetryAfter(retryAfterNim);
      break;
    }
    case 'gemini': {
      budget.rpmLimit = h(headers, 'x-ratelimit-limit-requests') ?? budget.rpmLimit;
      budget.rpdLimit = h(headers, 'x-ratelimit-limit-requests-day') ?? budget.rpdLimit;
      budget.tpmLimit = h(headers, 'x-ratelimit-limit-tokens') ?? budget.tpmLimit;
      budget.rpmRemaining = h(headers, 'x-ratelimit-remaining-requests') ?? budget.rpmRemaining;
      budget.rpdRemaining = h(headers, 'x-ratelimit-remaining-requests-day') ?? budget.rpdRemaining;
      budget.tpmRemaining = h(headers, 'x-ratelimit-remaining-tokens') ?? budget.tpmRemaining;
      const retryAfterGemini = headers.get('retry-after');
      if (retryAfterGemini) budget.retryAfterMs = parseRetryAfter(retryAfterGemini);
      break;
    }
  }

  budget.lastUpdated = Date.now();
}

// ─── Score-Based Routing ──────────────────────────────────────────────────────

interface RequestContext {
  promptTokens: number;
  maxTokens: number;
  hasTools: boolean;
  toolCount: number;
  toolTokens: number;  // token cost of the tool schemas themselves
  task: TaskType;
  conversationTurns: number;
}

/**
 * Score a model profile against a request context.
 * Returns -Infinity if the model is a hard mismatch.
 * Higher score = better fit; fires first in the staggered race.
 */
export function scoreCandidate(profile: ModelProfile, ctx: RequestContext): number {
  if (ctx.hasTools && !profile.supportsTools) return -Infinity;
  // Reject providers where tool schemas eat >40% of context — they'd be stripped,
  // and a model trained on tool-use will hallucinate tool syntax as plain text instead.
  if (ctx.hasTools && ctx.toolTokens > 0 && (ctx.toolTokens / profile.maxContext) > 0.4) return -Infinity;

  let score = 0;

  score += (5 - profile.qualityTier) * 10;
  score += profile.budgetPriority * 0.3;

  const required = ctx.promptTokens + ctx.maxTokens;
  const headroomRatio = (profile.maxContext - required) / profile.maxContext;
  if (headroomRatio >= 0.5) score += 20;
  else if (headroomRatio >= 0.25) score += 10;
  else if (headroomRatio >= 0.1) score += 5;

  if (ctx.task === 'chat') {
    const speedBonus: Record<string, number> = { instant: 10, fast: 7, medium: 3, slow: 0 };
    score += speedBonus[profile.speedTier] ?? 0;
  }

  if (profile.strengths.has(ctx.task)) score += 10;
  if (ctx.hasTools && profile.strengths.has('tool_use')) score += 10;

  return score;
}

const USER_AGENTS = [
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.3.1 Safari/605.1.15',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:123.0) Gecko/20100101 Firefox/123.0'
];
const INSTANCE_USER_AGENT = USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)];

// ─── Core fetch ───────────────────────────────────────────────────────────────

async function callProvider(
  target: ModelProfile,
  messages: Array<{ role: string; content: string }>,
  maxTokens: number,
  timeoutMs: number,
  apiKeys: Record<string, string>,
  tools?: unknown[],
  toolChoice?: unknown,
  externalSignal?: AbortSignal,
): Promise<ProviderResponse> {
  const apiKey = apiKeys[target.envKey];
  if (!apiKey) throw new Error(`Missing API key for ${target.envKey}`);

  // ─── Tool Filtering ───────────────────────────────────────────────────────
  let effectiveTools = tools;
  let effectiveToolChoice = toolChoice;

  if (tools && tools.length > 0) {
    if (!target.supportsTools) {
      effectiveTools = undefined;
      effectiveToolChoice = undefined;
      console.log(`[🔧 Filter] Stripped ${tools.length} tool(s) from ${target.provider}/${target.model} (no tool support)`);
    } else {
      const toolTokens = Math.ceil(JSON.stringify(tools).length / 3.5);
      const overhead = toolTokens / target.maxContext;
      if (overhead > 0.40) {
        effectiveTools = undefined;
        effectiveToolChoice = undefined;
        console.log(`[🔧 Filter] Stripped tools — ${Math.round(overhead * 100)}% context overhead on ${target.provider}/${target.model}`);
      }
    }
  }

  const body: Record<string, unknown> = {
    model: target.model,
    messages,
    max_tokens: maxTokens,
    stream: false,
  };

  if (effectiveTools && effectiveTools.length > 0) {
    body.tools = effectiveTools;
    if (effectiveToolChoice !== undefined) body.tool_choice = effectiveToolChoice;
  }

  if (target.noThink) {
    body.chat_template_kwargs = { thinking_mode: 'no-think' };
  }

  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = externalSignal
    ? AbortSignal.any([timeoutSignal, externalSignal])
    : timeoutSignal;

  try {
    const res = await fetch(`${target.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'User-Agent': INSTANCE_USER_AGENT,
      },
      body: JSON.stringify(body),
      signal,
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
      const retryAfter = parseRetryAfter(res.headers.get('retry-after'));
      const cooldownUntil = retryAfter ?? Date.now() + 60000;
      updateConfigSafe((config) => {
        config.cooldowns[target.envKey] = cooldownUntil;
      });
      parseRateLimitHeaders(target.provider, target.envKey, res.headers);
      console.log(`[💤 Sleepy] 429 Rate limit mapped for ${target.provider}. Cooldown until ${new Date(cooldownUntil).toISOString()}.`);
      throw new Error(`429 rate limit: ${target.provider}/${target.model}`);
    }

    if (res.status === 413) {
      const budget = providerBudgets.get(target.envKey);
      if (budget) {
        budget.tpmRemaining = 0;
        budget.retryAfterMs = Date.now() + 30000;
        budget.lastUpdated = Date.now();
      }
      console.log(`[📦 Too Large] 413 from ${target.provider}/${target.model}. Short cooldown.`);
      throw new Error(`413 payload too large: ${target.provider}/${target.model}`);
    }

    if (res.status === 400) {
      const errBody = await res.text();
      const errorCount = (providerErrorCounts.get(target.envKey) ?? 0) + 1;
      providerErrorCounts.set(target.envKey, errorCount);
      const cooldownMs = ERROR_COOLDOWN_LADDER[Math.min(errorCount - 1, ERROR_COOLDOWN_LADDER.length - 1)];
      updateConfigSafe((config) => {
        config.cooldowns[target.envKey] = Date.now() + cooldownMs;
      });
      console.log(`[🔥 Broken] 400 from ${target.provider}/${target.model} (strike ${errorCount}, cooldown ${cooldownMs / 60000}m) - ${errBody.slice(0, 100)}`);
      throw new Error(`400 bad request: ${target.provider}/${target.model}: ${errBody.slice(0, 200)}`);
    }

    if (!res.ok) {
      const errBody = await res.text();
      console.log(`[Router] HTTP ${res.status} from ${target.provider}/${target.model} - ${errBody.slice(0, 100)}`);
      throw new Error(`HTTP ${res.status}: ${errBody.slice(0, 200)}`);
    }

    if (providerErrorCounts.has(target.envKey)) {
      providerErrorCounts.delete(target.envKey);
    }

    parseRateLimitHeaders(target.provider, target.envKey, res.headers);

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

    if (msg.tool_calls && msg.tool_calls.length > 0) {
      console.log(`[🔧 Tools] ${target.provider}/${target.model} returned ${msg.tool_calls.length} tool call(s)`);
      return {
        content: msg.content ?? '',
        tool_calls: msg.tool_calls,
      };
    }

    const raw = msg.content ?? msg.reasoning_content ?? '';
    if (!raw.trim()) throw new Error('Empty content in response');

    const content = raw.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
    if (!content) throw new Error('Response was all thinking, no final content');

    return { content };
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw err;
    }
    throw err;
  }
}

export function estimateTokenCount(messages: Array<{ role: string; content: string }>, tools?: unknown[]): number {
  const combinedText = messages.map(m => m.content).join('\n\n');
  const toolsText = tools ? JSON.stringify(tools) : '';
  return Math.ceil((combinedText.length + toolsText.length) / 3.5);
}

// ─── Public interface ─────────────────────────────────────────────────────────

export async function freeRoute(
  task: TaskType,
  prompt: string,
  options: RouteOptions = {},
  apiKeys: Record<string, string> = {},
  _retried = false,
): Promise<ProviderResponse> {
  const {
    maxTokens = task === 'code' ? 4096 : 500,
    systemPrompt,
    timeoutMs = task === 'code' ? 25_000 : 5_000,
  } = options;

  const messages: Array<{ role: string; content: string }> = options.messages
    ? options.messages
    : (() => {
        const msgs: Array<{ role: string; content: string }> = [];
        if (systemPrompt) msgs.push({ role: 'system', content: systemPrompt });
        msgs.push({ role: 'user', content: prompt });
        return msgs;
      })();

  const promptTokens = estimateTokenCount(messages, options.tools);
  const requiredTokens = promptTokens + maxTokens;
  const hasTools = !!(options.tools && options.tools.length > 0);
  const toolCount = options.tools?.length ?? 0;
  const toolTokens = options.tools ? Math.ceil(JSON.stringify(options.tools).length / 3.5) : 0;

  const reqCtx: RequestContext = {
    promptTokens,
    maxTokens,
    hasTools,
    toolCount,
    toolTokens,
    task,
    conversationTurns: messages.filter(m => m.role === 'user').length,
  };

  const config = readConfig();
  const now = Date.now();

  // Step 1: Hard filter
  const hardFiltered = _activeRoutes[task].filter(target => {
    if (config.deadKeys.includes(target.envKey)) return false;
    const cooldownExpiry = config.cooldowns[target.envKey] || 0;
    if (now < cooldownExpiry) return false;
    if (requiredTokens > target.maxContext) return false;

    const budget = providerBudgets.get(target.envKey);
    if (budget) {
      if (budget.rpdRemaining === 0) return false;
      if (budget.tpdRemaining !== null && budget.tpdRemaining < requiredTokens) return false;
      if (budget.tpmRemaining !== null && budget.tpmRemaining < requiredTokens
          && (now - budget.lastUpdated) < 65000) return false;
      if (budget.tpmMonthRemaining === 0) return false;
      if (budget.retryAfterMs && now < budget.retryAfterMs) return false;
    }

    return true;
  });

  // Step 2: Score and sort descending
  const scored = hardFiltered
    .map(profile => ({ profile, score: scoreCandidate(profile, reqCtx) }))
    .filter(c => c.score !== -Infinity)
    .sort((a, b) => b.score - a.score);

  // Step 3: Affinity re-sort
  const affinityEnvKey = lastWinner && (now - lastWinner.at) < AFFINITY_WINDOW_MS
    ? lastWinner.envKey : null;

  if (affinityEnvKey) {
    scored.sort((a, b) => {
      const aMatch = a.profile.envKey === affinityEnvKey ? 0 : 1;
      const bMatch = b.profile.envKey === affinityEnvKey ? 0 : 1;
      return aMatch - bMatch;
    });
  }

  const validCandidates = scored.map(c => c.profile);

  const affinityNote = affinityEnvKey && validCandidates[0]?.envKey === affinityEnvKey
    ? ` (affinity: ${affinityEnvKey})` : '';
  const scoreNote = scored.length > 0
    ? ` | Scores: ${scored.slice(0, 3).map(c => `${c.profile.model}:${Math.round(c.score)}`).join(', ')}${scored.length > 3 ? '…' : ''}`
    : '';
  console.log(`[Router] Task: ${task}, Prompt: ${promptTokens}t, Required: ${requiredTokens}t${hasTools ? `, Tools: ${toolCount}` : ''}, Candidates: ${validCandidates.length}${affinityNote}${scoreNote}`);

  if (validCandidates.length === 0) {
    const allCandidates = _activeRoutes[task].filter(target => {
      if (config.deadKeys.includes(target.envKey)) return false;
      if (requiredTokens > target.maxContext) return false;
      return true;
    });
    if (allCandidates.length > 0) {
      const soonest = allCandidates.reduce((best, target) => {
        const cooldown = config.cooldowns[target.envKey] || 0;
        const budget = providerBudgets.get(target.envKey);
        const retryAt = budget?.retryAfterMs || 0;
        const waitUntil = Math.max(cooldown, retryAt);
        const waitMs = Math.max(0, waitUntil - now);
        return waitMs < best.waitMs ? { target, waitMs } : best;
      }, { target: allCandidates[0], waitMs: Infinity });

      if (!_retried && soonest.waitMs > 0 && soonest.waitMs <= 90_000) {
        console.log(`[⏳ Waiting] No providers ready. Waiting ${Math.ceil(soonest.waitMs / 1000)}s for ${soonest.target.provider} to recover...`);
        await new Promise(resolve => setTimeout(resolve, soonest.waitMs + 500));
        return freeRoute(task, prompt, options, apiKeys, true);
      }
    }

    throw new Error(`No available providers for task "${task}" with context size ${requiredTokens}`);
  }

  const errors: string[] = [];
  const raceController = new AbortController();

  const promises = validCandidates.map(async (target, index) => {
    const baseStagger = task === 'code' ? 2000 : 800;
    const staggerDelay = baseStagger + Math.floor(Math.random() * 400);

    if (index > 0) {
      await new Promise(resolve => setTimeout(resolve, index * staggerDelay));
    }

    if (raceController.signal.aborted) {
      throw new DOMException('Race already won', 'AbortError');
    }

    const currentConfig = readConfig();
    const cooldownExpiry = currentConfig.cooldowns[target.envKey] || 0;
    if (Date.now() < cooldownExpiry || currentConfig.deadKeys.includes(target.envKey)) {
      console.log(`[💤 Sleepy] ${target.provider}/${target.model} skipped (cooldown or dead)`);
      throw new Error(`[${target.provider}/${target.model}] Cooled down or dead during stagger`);
    }

    try {
      console.log(`[⚡ Turbo] Firing speculative request to ${target.provider}/${target.model}...`);
      const res = await callProvider(target, messages, maxTokens, timeoutMs, apiKeys, options.tools, options.tool_choice, raceController.signal);
      console.log(`[☁️  Nimbus] Success: ${target.provider}/${target.model}`);
      return { res, winner: target };
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw err;
      }
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(`[${target.provider}/${target.model}] ${msg}`);
      throw err;
    }
  });

  const GLOBAL_TIMEOUT_MS = task === 'code' ? 30000 : 8000;

  const globalTimeout = new Promise<never>((_, reject) => {
    setTimeout(() => reject(new Error(`503_TIMEOUT: All providers hung or failed to respond within ${GLOBAL_TIMEOUT_MS / 1000}s`)), GLOBAL_TIMEOUT_MS);
  });

  try {
    const { res: result, winner } = await Promise.race([
      Promise.any(promises),
      globalTimeout
    ]) as { res: ProviderResponse; winner: ModelProfile };

    raceController.abort();
    lastWinner = { envKey: winner.envKey, at: Date.now() };

    const hadDeadKey = errors.some(e => e.includes('DEAD_KEY'));
    if (hadDeadKey && !result.tool_calls) {
      result.content += '\n\n// ⚠️ FreeRouter Warning: One of your API keys has expired. Run "free-router setup" to update it.';
    }

    console.log(`[🟢 SUCCESS] Routed via ${winner.provider}/${winner.model}${winner.envKey === affinityEnvKey ? ' (affinity hit)' : ''}`);
    return result;
  } catch (aggregateErr) {
    raceController.abort();
    lastWinner = null;
    const isTimeout = aggregateErr instanceof Error && aggregateErr.message.includes('503_TIMEOUT');
    if (isTimeout) {
      throw aggregateErr;
    }
    throw new Error(`All providers failed for task "${task}":\n${errors.join('\n')}`);
  }
}

export const chatRoute = (prompt: string, opts?: RouteOptions) => freeRoute('chat', prompt, opts);
export const codeRoute = (prompt: string, opts?: RouteOptions) => freeRoute('code', prompt, opts);

export function routerStatus() {
  const cooldowns: Record<string, { cooledUntil: string }> = {};
  const config = readConfig();
  for (const [envKey, until] of Object.entries(config.cooldowns)) {
    if (Date.now() < until) {
      cooldowns[envKey] = { cooledUntil: new Date(until).toISOString() };
    }
  }

  const budgets: Record<string, {
    rpdRemaining: number | null;
    tpmRemaining: number | null;
    tpdRemaining: number | null;
    tpmMonthRemaining: number | null;
    staleSec: number;
  }> = {};
  const now = Date.now();
  for (const [k, b] of providerBudgets.entries()) {
    budgets[k] = {
      rpdRemaining: b.rpdRemaining,
      tpmRemaining: b.tpmRemaining,
      tpdRemaining: b.tpdRemaining,
      tpmMonthRemaining: b.tpmMonthRemaining,
      staleSec: b.lastUpdated ? Math.round((now - b.lastUpdated) / 1000) : -1,
    };
  }

  const affinity = lastWinner && (Date.now() - lastWinner.at) < AFFINITY_WINDOW_MS
    ? { envKey: lastWinner.envKey, ageSec: Math.round((Date.now() - lastWinner.at) / 1000) }
    : null;

  return { cooldowns, budgets, affinity };
}

// ─── Test-only infrastructure ─────────────────────────────────────────────────

let _activeRoutes: Record<TaskType, ModelProfile[]> = ALL_MODEL_PROFILES;

export function _testSetRoutes(newRoutes: Record<TaskType, ModelProfile[]>) {
  if (process.env.NODE_ENV !== 'test') throw new Error('_testSetRoutes is test-only');
  _activeRoutes = newRoutes;
}

export function _testResetRoutes() {
  _activeRoutes = ALL_MODEL_PROFILES;
}

export function _testResetBudgets() {
  if (process.env.NODE_ENV !== 'test') throw new Error('_testResetBudgets is test-only');
  providerBudgets.clear();
  for (const [k, v] of Object.entries(BOOTSTRAP_BUDGETS)) {
    providerBudgets.set(k, { ...v });
  }
  providerErrorCounts.clear();
  lastWinner = null;
}
