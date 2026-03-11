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
  winnerModel?: string; // "provider/model" for observability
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

// ─── Routing Tuning Constants ─────────────────────────────────────────────────
// All tunable knobs in one place. Change routing behavior here, not inline.

const TUNING = {
  // Session & affinity
  affinityWindowMs: 5 * 60 * 1000,           // global last-winner affinity window
  sessionAffinityTtlMs: 30 * 60 * 1000,      // per-conversation affinity TTL
  sessionAffinityPruneThreshold: 500,         // prune stale sessions above this count
  minSystemPromptLen: 20,                     // min system prompt length for session ID
  systemPromptHashLimit: 500,                 // chars of system prompt to hash

  // Scoring bonuses
  sessionAffinityMaxBonus: 50,                // max session affinity score bonus
  globalAffinityBonus: 20,                    // global last-winner score bonus
  sessionAffinityTurnDecay: 0.04,             // decay rate per turn (1.0 → 0.0 at 25 turns)

  // Context & complexity thresholds
  toolOverheadRejectRatio: 0.40,              // reject if tool tokens > this % of context
  longPromptTokens: 2000,                     // tokens above this = "complex"
  deepConversationTurns: 4,                   // user turns above this = "complex"

  // Token estimation
  charsPerTokenProse: 4,                      // chars per token for natural language
  charsPerTokenJson: 2,                       // chars per token for JSON/tool schemas

  // Context headroom scoring tiers
  headroomHigh: 0.75,                         // >= this → 10 pts
  headroomMedium: 0.50,                       // >= this → 6 pts
  headroomLow: 0.25,                          // >= this → 2 pts

  // Budget staleness
  budgetStalenessWindowMs: 65_000,            // ignore stale TPM readings after this

  // Retry & stagger
  maxWaitBeforeRetryMs: 90_000,               // max wait for a provider to recover
  baseStaggerCode: 600,                       // base stagger delay for code tasks (ms)
  baseStaggerChat: 250,                       // base stagger delay for chat tasks (ms)
  gapStaggerScaleCode: 60,                    // score-gap stagger multiplier (code)
  gapStaggerScaleChat: 25,                    // score-gap stagger multiplier (chat)
  reasoningModelEarlyFireCap: 400,            // max stagger for reasoning models on complex prompts
} as const;

// ─── Provider Affinity ───────────────────────────────────────────────────────

let lastWinner: { envKey: string; at: number } | null = null;

// ─── Session Affinity ─────────────────────────────────────────────────────────
// Per-conversation provider stickiness. Coding IDEs send a stable system prompt
// for the entire session. Hashing it gives a session fingerprint so the same
// provider wins every turn — preventing quality cliffs when a fallback fires.
const sessionAffinity = new Map<string, { envKey: string; at: number; turns: number }>();

function deriveSessionId(messages: Array<{ role: string; content: string }>): string | null {
  const sys = messages.find(m => m.role === 'system')?.content ?? '';
  if (sys.length < TUNING.minSystemPromptLen) return null;
  // djb2 hash of first N chars of system prompt — stable across all turns
  let h = 5381;
  const limit = Math.min(sys.length, TUNING.systemPromptHashLimit);
  for (let i = 0; i < limit; i++) {
    h = (((h << 5) + h) ^ sys.charCodeAt(i)) >>> 0;
  }
  return h.toString(36);
}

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
  FREE_MISTRAL_API_KEY:   { rpmLimit: 2, tpmLimit: 500000, tpmMonthLimit: 1000000000, rpmRemaining: 2, tpmRemaining: 500000, tpmMonthRemaining: 1000000000 },
  FREE_SAMBANOVA_API_KEY: { rpdLimit: 20, tpdLimit: 200000, rpdRemaining: 20, tpdRemaining: 200000 },
  FREE_GITHUB_API_KEY:    { rpdLimit: 1000, tpdLimit: 1000000, rpdRemaining: 1000, tpdRemaining: 1000000 },
  // Gemini: 15 RPM, 1K RPD, 250K TPM free tier
  FREE_GEMINI_API_KEY:    { rpmLimit: 15, rpdLimit: 1000, tpmLimit: 250000, rpmRemaining: 15, rpdRemaining: 1000, tpmRemaining: 250000 },
  // Fireworks: 60 RPM, 12K output TPM, 60K prompt TPM (probed 2026-02-22)
  FREE_FIREWORKS_API_KEY: { rpmLimit: 60, tpmLimit: 12000, rpmRemaining: 60, tpmRemaining: 12000 },
  // AI21: no rate limit headers returned — conservative estimate
  FREE_AI21_API_KEY: { rpmLimit: 30, tpmLimit: 100000, rpmRemaining: 30, tpmRemaining: 100000 },
  // Cohere: 1000 monthly limit, ~33/day, 20 trial calls (very conservative)
  FREE_COHERE_API_KEY: { rpdLimit: 20, rpdRemaining: 20 },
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

// Declarative header→budget field mapping per provider.
// Each entry maps header names to budget fields. Provider-specific quirks
// are handled via the optional postProcess hook.
type BudgetField = keyof Pick<ProviderBudget,
  'rpmLimit' | 'rpdLimit' | 'tpmLimit' | 'tpdLimit' | 'tpmMonthLimit' |
  'rpmRemaining' | 'rpdRemaining' | 'tpmRemaining' | 'tpdRemaining' | 'tpmMonthRemaining'>;

interface HeaderMapEntry {
  fields: Array<[headerName: string, budgetField: BudgetField]>;
  postProcess?: (budget: ProviderBudget, headers: Headers) => void;
}

const HEADER_MAP: Record<string, HeaderMapEntry> = {
  groq: {
    fields: [
      ['x-ratelimit-limit-requests', 'rpdLimit'],
      ['x-ratelimit-limit-tokens', 'tpmLimit'],
      ['x-ratelimit-remaining-requests', 'rpdRemaining'],
      ['x-ratelimit-remaining-tokens', 'tpmRemaining'],
    ],
    postProcess(budget, headers) {
      const resetTokens = headers.get('x-ratelimit-reset-tokens');
      if (resetTokens) {
        const ms = parseDurationMs(resetTokens);
        if (ms > 0 && ms < 120000) budget.retryAfterMs = Date.now() + ms;
      }
    },
  },
  cerebras: {
    fields: [
      ['x-ratelimit-limit-requests-minute', 'rpmLimit'],
      ['x-ratelimit-limit-requests-day', 'rpdLimit'],
      ['x-ratelimit-limit-tokens-minute', 'tpmLimit'],
      ['x-ratelimit-limit-tokens-day', 'tpdLimit'],
      ['x-ratelimit-remaining-requests-minute', 'rpmRemaining'],
      ['x-ratelimit-remaining-requests-day', 'rpdRemaining'],
      ['x-ratelimit-remaining-tokens-minute', 'tpmRemaining'],
      ['x-ratelimit-remaining-tokens-day', 'tpdRemaining'],
    ],
  },
  mistral: {
    fields: [
      ['x-ratelimit-limit-req-minute', 'rpmLimit'],
      ['x-ratelimit-limit-tokens-minute', 'tpmLimit'],
      ['x-ratelimit-limit-tokens-month', 'tpmMonthLimit'],
      ['x-ratelimit-remaining-req-minute', 'rpmRemaining'],
      ['x-ratelimit-remaining-tokens-minute', 'tpmRemaining'],
      ['x-ratelimit-remaining-tokens-month', 'tpmMonthRemaining'],
    ],
  },
  sambanova: {
    fields: [
      ['x-ratelimit-limit-requests-day', 'rpdLimit'],
      ['x-ratelimit-remaining-requests-day', 'rpdRemaining'],
      ['x-ratelimit-limit-tokens-day', 'tpdLimit'],
      ['x-ratelimit-remaining-tokens-day', 'tpdRemaining'],
    ],
    postProcess(budget, headers) {
      const resetDay = headers.get('x-ratelimit-reset-requests-day');
      if (resetDay) {
        const ts = Number(resetDay);
        if (!isNaN(ts) && ts > 1e9 && ts < 1e12) budget.retryAfterMs = ts * 1000;
      }
    },
  },
  github: {
    fields: [
      ['x-ratelimit-limit-requests', 'rpdLimit'],
      ['x-ratelimit-limit-tokens', 'tpdLimit'],
      ['x-ratelimit-remaining-requests', 'rpdRemaining'],
      ['x-ratelimit-remaining-tokens', 'tpdRemaining'],
    ],
  },
  gemini: {
    fields: [
      ['x-ratelimit-limit-requests', 'rpmLimit'],
      ['x-ratelimit-limit-requests-day', 'rpdLimit'],
      ['x-ratelimit-limit-tokens', 'tpmLimit'],
      ['x-ratelimit-remaining-requests', 'rpmRemaining'],
      ['x-ratelimit-remaining-requests-day', 'rpdRemaining'],
      ['x-ratelimit-remaining-tokens', 'tpmRemaining'],
    ],
    postProcess(budget, headers) {
      const retryAfter = headers.get('retry-after');
      if (retryAfter) budget.retryAfterMs = parseRetryAfter(retryAfter);
    },
  },
  fireworks: {
    fields: [
      ['x-ratelimit-limit-requests', 'rpmLimit'],
      ['x-ratelimit-remaining-requests', 'rpmRemaining'],
      ['x-ratelimit-limit-tokens-generated', 'tpmLimit'],
      ['x-ratelimit-remaining-tokens-generated', 'tpmRemaining'],
    ],
  },
  cohere: {
    fields: [],
    postProcess(budget, headers) {
      const trialLimit = h(headers, 'x-trial-endpoint-call-limit');
      if (trialLimit !== null) {
        budget.rpdLimit = budget.rpdLimit === null ? trialLimit : Math.min(budget.rpdLimit, trialLimit);
      }
      const retryAfter = headers.get('retry-after');
      if (retryAfter) budget.retryAfterMs = parseRetryAfter(retryAfter);
    },
  },
  // ai21: no rate limit headers — rely entirely on bootstrap budgets
};

function parseRateLimitHeaders(provider: string, envKey: string, headers: Headers): void {
  const budget = providerBudgets.get(envKey);
  if (!budget) return;

  const entry = HEADER_MAP[provider];
  if (entry) {
    for (const [headerName, field] of entry.fields) {
      budget[field] = h(headers, headerName) ?? budget[field];
    }
    entry.postProcess?.(budget, headers);
  }

  budget.lastUpdated = Date.now();
}

// ─── Shared Helpers ──────────────────────────────────────────────────────────

/** Ratio of daily/monthly budget remaining (1.0 = full, 0.0 = exhausted). */
function getBudgetHealthRatio(budget: ProviderBudget): number {
  let ratio = 1.0;
  if (budget.rpdLimit && budget.rpdRemaining !== null)
    ratio = Math.min(ratio, budget.rpdRemaining / budget.rpdLimit);
  if (budget.tpdLimit && budget.tpdRemaining !== null)
    ratio = Math.min(ratio, budget.tpdRemaining / budget.tpdLimit);
  if (budget.tpmMonthLimit && budget.tpmMonthRemaining !== null)
    ratio = Math.min(ratio, budget.tpmMonthRemaining / budget.tpmMonthLimit);
  return ratio;
}

/** Check if a target is still in cooldown (provider-level or model-specific). */
function isCooledDown(target: ModelProfile, config: { cooldowns: Record<string, number> }, now: number): boolean {
  const providerCooldown = config.cooldowns[target.envKey] || 0;
  const modelCooldown = config.cooldowns[`${target.envKey}/${target.model}`] || 0;
  return now < Math.max(providerCooldown, modelCooldown);
}

/** Hard-filter a target: returns false if the target should be excluded from routing. */
export function passesHardFilters(
  target: ModelProfile,
  requiredTokens: number,
  maxTokens: number,
  config: { deadKeys: string[]; cooldowns: Record<string, number> },
  now: number,
): boolean {
  if (config.deadKeys.includes(target.envKey)) return false;
  if (isCooledDown(target, config, now)) return false;
  if (requiredTokens > target.maxContext) return false;
  if (maxTokens > target.maxOutputTokens) return false;

  const budget = providerBudgets.get(target.envKey);
  if (budget) {
    if (budget.rpdRemaining === 0) return false;
    if (budget.tpdRemaining !== null && budget.tpdRemaining < requiredTokens) return false;
    const tpmThreshold = target.provider === 'fireworks' ? maxTokens : requiredTokens;
    if (budget.tpmRemaining !== null && budget.tpmRemaining < tpmThreshold
        && (now - budget.lastUpdated) < TUNING.budgetStalenessWindowMs) return false;
    if (budget.tpmMonthRemaining === 0) return false;
    if (budget.retryAfterMs && now < budget.retryAfterMs) return false;
  }

  return true;
}

// ─── Score-Based Routing ──────────────────────────────────────────────────────

export interface RequestContext {
  promptTokens: number;
  maxTokens: number;
  hasTools: boolean;
  toolCount: number;
  toolTokens: number;  // token cost of the tool schemas themselves
  task: TaskType;
  conversationTurns: number;
  complexity: 'simple' | 'complex';
}

/**
 * Detect whether a prompt is "complex" — i.e., it benefits from a reasoning
 * model rather than the fastest one available.
 *
 * Signals: error messages, debug intent, architecture questions, long prompts,
 * or deep multi-turn conversations.
 */
export function detectComplexity(messages: Array<{ role: string; content: string }>): 'simple' | 'complex' {
  const text = messages.map(m => m.content).join(' ').toLowerCase();
  const tokens = estimateTokenCount(messages);
  const userTurns = messages.filter(m => m.role === 'user').length;

  const debugSignals = [
    'error:', 'exception', 'traceback', 'undefined is not', 'cannot read',
    'not working', 'broken', 'fails', 'failing', 'why does', 'why is', 'why isn\'t',
    'debug', 'fix this', 'fix the', 'stack trace', 'segfault', 'null pointer',
  ];
  const designSignals = [
    'architect', 'architecture', 'design this', 'how should i', 'best way to',
    'best approach', 'trade-off', 'tradeoff', 'should i use', 'compare', 'vs ',
    'what is the difference', 'explain why', 'explain how',
  ];

  const hasDebug = debugSignals.some(s => text.includes(s));
  const hasDesign = designSignals.some(s => text.includes(s));
  const isLong = tokens > TUNING.longPromptTokens;
  const isDeep = userTurns > TUNING.deepConversationTurns;

  return (hasDebug || hasDesign || isLong || isDeep) ? 'complex' : 'simple';
}

/**
 * Score a model profile against a request context.
 * Returns -Infinity if the model is a hard mismatch.
 * Higher score = better fit; fires first in the staggered race.
 *
 * Philosophy: optimise for INFERENCE AVAILABILITY across the day, not raw quota
 * accumulation. A provider with 14K RPD and one with 1K RPD are equally available
 * when both are fresh — the RPD difference is not a per-request quality signal.
 * Concentrating all requests on the highest-RPD provider creates a cliff when it
 * exhausts; distributing load across providers keeps the user covered all day.
 *
 * Priority order (by weight):
 *   1. Quality tier     (0–40 pts) — PRIMARY: correct output matters most
 *   2. Speed tier       (0–15 pts) — fast output is the next priority
 *   3. Budget health    (0–15 pts) — % of daily budget remaining (not absolute count)
 *                                    providers that have burned more of their limit
 *                                    naturally yield to fresher ones
 *   4. Context headroom (0–10 pts) — prefer models with more room for growing convos
 *   5. Strength match   (0–10 pts) — bonus for task-specialized models
 *   6. Tool proficiency (0–10 pts) — bonus for tool-native models when tools present
 *
 * Budget health uses PERCENTAGE of limit remaining, not absolute count. This means
 * Cerebras at 50% remaining and Groq at 50% remaining score identically — they
 * compete on quality and speed instead. As any provider exhausts its proportional
 * share it naturally yields to fresher peers, regardless of absolute limit size.
 */
export function scoreCandidate(
  profile: ModelProfile,
  ctx: RequestContext,
  budget?: ProviderBudget,
): number {
  if (ctx.hasTools && !profile.supportsTools) return -Infinity;
  // Reject providers where tool schemas eat >40% of context — they'd be stripped,
  // and a model trained on tool-use will hallucinate tool syntax as plain text instead.
  if (ctx.hasTools && ctx.toolTokens > 0 && (ctx.toolTokens / profile.maxContext) > TUNING.toolOverheadRejectRatio) return -Infinity;

  let score = 0;

  // ── 1. Quality (40 pts max) — PRIMARY ───────────────────────────────────────
  // Correct output is the user's top priority. Quality is now the dominant signal.
  const qualityPts: Record<number, number> = { 1: 40, 2: 25, 3: 10, 4: 2 };
  score += qualityPts[profile.qualityTier] ?? 2;

  // ── 2. Speed (15 pts max) ───────────────────────────────────────────────────
  // Chat = Think: depth matters more than latency — slow reasoning models
  // shouldn't be penalised for taking time to think.
  // Code = Do: speed matters — fast iteration and tool execution need low latency.
  // Triage: unchanged (fast cheap models preferred).
  const speedPts: Record<string, number> = ctx.task === 'chat'
    ? { instant: 5, fast: 3, medium: 2, slow: 0 }
    : { instant: 15, fast: 10, medium: 4, slow: 0 };
  score += speedPts[profile.speedTier] ?? 0;

  // ── 3. Budget Health (15 pts max) ───────────────────────────────────────────
  // Tier-1 models: hold full score until genuinely exhausted, then hard-block.
  // This keeps the best models at full score all day — no gradual degradation.
  // Tier-2+ models: percentage-based health so they naturally yield as they deplete.
  if (profile.qualityTier === 1) {
    if (budget) {
      const exhausted =
        (budget.rpdLimit && budget.rpdRemaining !== null && budget.rpdRemaining <= 0) ||
        (budget.tpdLimit && budget.tpdRemaining !== null && budget.tpdRemaining <= 0) ||
        (budget.tpmMonthLimit && budget.tpmMonthRemaining !== null && budget.tpmMonthRemaining <= 0);
      if (exhausted) return -Infinity;
    }
    score += 15; // full points while any budget remains
  } else {
    const healthRatio = budget ? getBudgetHealthRatio(budget) : 1.0;
    score += healthRatio * 15;
  }

  // ── 4. Context headroom (10 pts max) ────────────────────────────────────────
  const required = ctx.promptTokens + ctx.maxTokens;
  const headroomRatio = (profile.maxContext - required) / profile.maxContext;
  if (headroomRatio >= TUNING.headroomHigh) score += 10;
  else if (headroomRatio >= TUNING.headroomMedium) score += 6;
  else if (headroomRatio >= TUNING.headroomLow) score += 2;

  // ── 5. Task strength match (10 pts max) ─────────────────────────────────────
  if (profile.strengths.has(ctx.task)) score += 10;

  // ── 6. Tool proficiency bonus (10 pts max) ───────────────────────────────────
  if (ctx.hasTools && profile.strengths.has('tool_use')) score += 10;

  // ── 7. Complexity escalation (±25 pts) ──────────────────────────────────────
  // Complex prompts (debug, architecture, long context) benefit from reasoning
  // models. Boost them into contention; penalise instant-speed models that
  // can't think — speed doesn't help when the problem is hard.
  if (ctx.complexity === 'complex') {
    if (profile.isReasoningModel) score += 25;
    if (profile.speedTier === 'instant') score -= 15;
  }

  // ── 8. Task philosophy: Chat = Think, Code = Do (±25 pts) ─────────────────
  // Chat is for THINKING — reasoning models get an unconditional boost so they
  // win even for "simple" prompts. Every chat deserves the deepest thinker.
  // Code is for DOING — code-specialised models and tool proficiency get extra
  // weight because execution quality and tool reliability matter most.
  if (ctx.task === 'chat') {
    if (profile.isReasoningModel) score += 25;
  } else if (ctx.task === 'code') {
    if (profile.strengths.has('code')) score += 10;
    if (ctx.hasTools && profile.strengths.has('tool_use')) score += 5;
  }

  return score;
}

const USER_AGENTS = [
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.3.1 Safari/605.1.15',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:123.0) Gecko/20100101 Firefox/123.0'
];
export const INSTANCE_USER_AGENT = USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)];

// ─── Mistral Tool ID Normalization ────────────────────────────────────────────
// Mistral requires tool_call IDs to be alphanumeric (no hyphens/special chars).
// When a session starts on Cerebras (UUID-style IDs like "abc-123-def") and then
// falls back to Mistral mid-session, Mistral 400s on the hyphenated history.
// This normalizes IDs consistently across both the call and its results.

function normalizeMistralToolIds(
  messages: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  const idMap = new Map<string, string>();

  for (const msg of messages) {
    if (msg.role === 'assistant' && Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls as Array<{ id: string }>) {
        if (tc.id && !idMap.has(tc.id)) {
          idMap.set(tc.id, tc.id.replace(/-/g, '').slice(0, 24));
        }
      }
    }
  }

  if (idMap.size === 0) return messages;

  return messages.map(msg => {
    const m = { ...msg };
    if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
      m.tool_calls = (m.tool_calls as Array<{ id: string; [k: string]: unknown }>).map(tc => ({
        ...tc,
        id: idMap.get(tc.id) ?? tc.id,
      }));
    }
    if (typeof m.tool_call_id === 'string' && idMap.has(m.tool_call_id)) {
      m.tool_call_id = idMap.get(m.tool_call_id);
    }
    return m;
  });
}

// ─── Core fetch ───────────────────────────────────────────────────────────────

export async function callProvider(
  target: ModelProfile,
  messages: Array<{ role: string; content: string }>,
  maxTokens: number,
  timeoutMs: number,
  apiKeys: Record<string, string>,
  tools?: unknown[],
  toolChoice?: unknown,
  externalSignal?: AbortSignal,
  precomputedToolTokens?: number,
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
      const toolTokens = precomputedToolTokens ?? Math.ceil(JSON.stringify(tools).length / TUNING.charsPerTokenJson);
      const overhead = toolTokens / target.maxContext;
      if (overhead > TUNING.toolOverheadRejectRatio) {
        effectiveTools = undefined;
        effectiveToolChoice = undefined;
        console.log(`[🔧 Filter] Stripped tools — ${Math.round(overhead * 100)}% context overhead on ${target.provider}/${target.model}`);
      }
    }
  }

  // Mistral rejects UUID-format tool call IDs (hyphens) — normalize them
  const effectiveMessages = target.provider === 'mistral'
    ? normalizeMistralToolIds(messages as Array<Record<string, unknown>>) as typeof messages
    : messages;

  const body: Record<string, unknown> = {
    model: target.model,
    messages: effectiveMessages,
    max_tokens: maxTokens,
    stream: false,
  };

  if (effectiveTools && effectiveTools.length > 0) {
    body.tools = effectiveTools;
    if (effectiveToolChoice !== undefined) body.tool_choice = effectiveToolChoice;
  }

  // Groq doesn't support chat_template_kwargs — skip noThink suppression for it
  if (target.noThink && target.provider !== 'groq') {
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
      // 413 = this specific payload was too large; the token budget is not spent.
      // Don't zero tpmRemaining — doing so blackholes the provider for all future requests.
      // Just back off briefly so the client can retry with a smaller payload or route elsewhere.
      const budget = providerBudgets.get(target.envKey);
      if (budget) {
        budget.retryAfterMs = Date.now() + 60_000;
        budget.lastUpdated = Date.now();
      }
      console.log(`[📦 Too Large] 413 from ${target.provider}/${target.model}. 60s backoff.`);
      throw new Error(`413 payload too large: ${target.provider}/${target.model}`);
    }

    if (res.status === 402) {
      // 402 = trial exhausted or credit depleted (Cohere trial, etc.).
      // Zero the RPD budget so this provider is excluded from future scoring.
      const budget = providerBudgets.get(target.envKey);
      if (budget) {
        budget.rpdRemaining = 0;
        budget.lastUpdated = Date.now();
      }
      console.log(`[💳 Trial Exhausted] 402 from ${target.provider}/${target.model}. Marking budget exhausted.`);
      throw new Error(`402 trial exhausted: ${target.provider}/${target.model}`);
    }

    if (res.status === 400) {
      const errBody = await res.text();
      // Keyed per model (not per API key) so one bad model doesn't poison siblings on the same key
      const errorModelKey = `${target.envKey}/${target.model}`;
      const errorCount = (providerErrorCounts.get(errorModelKey) ?? 0) + 1;
      providerErrorCounts.set(errorModelKey, errorCount);
      const cooldownMs = ERROR_COOLDOWN_LADDER[Math.min(errorCount - 1, ERROR_COOLDOWN_LADDER.length - 1)];
      // Cooldown this specific model, not the entire provider — one bad model
      // shouldn't block siblings on the same API key (e.g., Groq has 7 models).
      updateConfigSafe((config) => {
        config.cooldowns[errorModelKey] = Date.now() + cooldownMs;
      });
      console.log(`[🔥 Broken] 400 from ${target.provider}/${target.model} (strike ${errorCount}, cooldown ${cooldownMs / 60000}m) - ${errBody.slice(0, 100)}`);
      throw new Error(`400 bad request: ${target.provider}/${target.model}: ${errBody.slice(0, 200)}`);
    }

    if (!res.ok) {
      const errBody = await res.text();
      console.log(`[Router] HTTP ${res.status} from ${target.provider}/${target.model} - ${errBody.slice(0, 100)}`);
      throw new Error(`HTTP ${res.status}: ${errBody.slice(0, 200)}`);
    }

    const errorModelKey = `${target.envKey}/${target.model}`;
    if (providerErrorCounts.has(errorModelKey)) {
      providerErrorCounts.delete(errorModelKey);
      // Clear model-specific cooldown — the model is working again
      updateConfigSafe((cfg) => {
        delete cfg.cooldowns[errorModelKey];
      });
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
  const msgTokens = Math.ceil(combinedText.length / TUNING.charsPerTokenProse);

  const toolsText = tools ? JSON.stringify(tools) : '';
  const toolTokens = Math.ceil(toolsText.length / TUNING.charsPerTokenJson);

  return msgTokens + toolTokens;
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
    maxTokens = task === 'code' ? 4096 : task === 'triage' ? 256 : 1024,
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
  const toolTokens = options.tools ? Math.ceil(JSON.stringify(options.tools).length / 2) : 0;

  const complexity = detectComplexity(messages);

  const reqCtx: RequestContext = {
    promptTokens,
    maxTokens,
    hasTools,
    toolCount,
    toolTokens,
    task,
    conversationTurns: messages.filter(m => m.role === 'user').length,
    complexity,
  };

  const config = readConfig();
  const now = Date.now();

  // Step 1: Hard filter
  const hardFiltered = _activeRoutes[task].filter(target =>
    passesHardFilters(target, requiredTokens, maxTokens, config, now)
  );

  // Step 2: Score and sort descending.
  // Each provider is scored against its own budget health (% remaining), not
  // normalised against the pool. Quality is the primary differentiator; all
  // fresh T1 providers compete within a ~5pt band regardless of RPD size.
  const scored = hardFiltered
    .map(profile => ({
      profile,
      score: scoreCandidate(
        profile, reqCtx,
        providerBudgets.get(profile.envKey),
      ),
    }))
    .filter(c => c.score !== -Infinity)
    .sort((a, b) => b.score - a.score);

  // Step 3: Session affinity boost (per-conversation, highest priority)
  // Derived from hashing the system prompt — stable across all turns of a chat session.
  const sessionId = deriveSessionId(messages);
  const sessionEntry = sessionId ? sessionAffinity.get(sessionId) : null;
  const sessionEnvKey = sessionEntry && (now - sessionEntry.at) < TUNING.sessionAffinityTtlMs
    ? sessionEntry.envKey : null;

  if (sessionEnvKey) {
    const sessionTurns = sessionEntry!.turns;
    const sessionBudget = providerBudgets.get(sessionEnvKey);
    const healthRatio = sessionBudget ? getBudgetHealthRatio(sessionBudget) : 1.0;
    const turnDecay = Math.max(0, 1 - sessionTurns * TUNING.sessionAffinityTurnDecay);
    const affinityBonus = Math.round(TUNING.sessionAffinityMaxBonus * healthRatio * turnDecay);
    for (const c of scored) {
      if (c.profile.envKey === sessionEnvKey) c.score += affinityBonus;
    }
    scored.sort((a, b) => b.score - a.score);
  }

  // Step 4: Global last-winner affinity (cross-session, lower priority)
  // Uses the same score-bonus mechanism as session affinity — NOT a binary sort override.
  // +20 pts: enough to prefer the same provider when scores are close, but the 60-pt quota
  // signal can still override it if the affinity provider is running low.
  const affinityEnvKey = !sessionEnvKey && lastWinner && (now - lastWinner.at) < TUNING.affinityWindowMs
    ? lastWinner.envKey : null;

  if (affinityEnvKey) {
    for (const c of scored) {
      if (c.profile.envKey === affinityEnvKey) c.score += TUNING.globalAffinityBonus;
    }
    scored.sort((a, b) => b.score - a.score);
  }

  const validCandidates = scored.map(c => c.profile);

  const affinityNote = affinityEnvKey && validCandidates[0]?.envKey === affinityEnvKey
    ? ` (affinity: ${affinityEnvKey})` : '';
  const scoreNote = scored.length > 0
    ? ` | Scores: ${scored.slice(0, 3).map(c => `${c.profile.model}:${Math.round(c.score)}`).join(', ')}${scored.length > 3 ? '…' : ''}`
    : '';
  const complexityNote = complexity === 'complex' ? ' [🧠 complex]' : '';
  console.log(`[Router] Scoring ${validCandidates.length} candidates for ${task}${complexityNote}...`);

  if (validCandidates.length === 0) {
    const allCandidates = _activeRoutes[task].filter(target =>
      !config.deadKeys.includes(target.envKey) && requiredTokens <= target.maxContext
    );
    if (allCandidates.length > 0) {
      const soonest = allCandidates.reduce((best, target) => {
        const cooldown = config.cooldowns[target.envKey] || 0;
        const budget = providerBudgets.get(target.envKey);
        const retryAt = budget?.retryAfterMs || 0;
        const waitUntil = Math.max(cooldown, retryAt);
        const waitMs = Math.max(0, waitUntil - now);
        return waitMs < best.waitMs ? { target, waitMs } : best;
      }, { target: allCandidates[0], waitMs: Infinity });

      if (!_retried && soonest.waitMs > 0 && soonest.waitMs <= TUNING.maxWaitBeforeRetryMs) {
        console.log(`[⏳ Waiting] No providers ready. Waiting ${Math.ceil(soonest.waitMs / 1000)}s for ${soonest.target.provider} to recover...`);
        await new Promise(resolve => setTimeout(resolve, soonest.waitMs + 500));
        return freeRoute(task, prompt, options, apiKeys, true);
      }
    }

    // Build a diagnostic breakdown so the client knows WHY routing failed
    const diagnostics = _activeRoutes[task].map(target => {
      if (config.deadKeys.includes(target.envKey)) return `  ${target.provider}/${target.model}: dead key`;
      const cooldownExpiry = config.cooldowns[target.envKey] || 0;
      if (now < cooldownExpiry) return `  ${target.provider}/${target.model}: cooldown until ${new Date(cooldownExpiry).toISOString()}`;
      if (requiredTokens > target.maxContext) return `  ${target.provider}/${target.model}: context too large (need ${requiredTokens}, max ${target.maxContext})`;
      if (maxTokens > target.maxOutputTokens) return `  ${target.provider}/${target.model}: output limit (need ${maxTokens}, max ${target.maxOutputTokens})`;
      const budget = providerBudgets.get(target.envKey);
      if (budget) {
        if (budget.rpdRemaining === 0) return `  ${target.provider}/${target.model}: RPD exhausted`;
        if (budget.tpdRemaining !== null && budget.tpdRemaining < requiredTokens) return `  ${target.provider}/${target.model}: TPD exhausted (${budget.tpdRemaining} remaining, need ${requiredTokens})`;
        if (budget.retryAfterMs && now < budget.retryAfterMs) return `  ${target.provider}/${target.model}: rate limited until ${new Date(budget.retryAfterMs).toISOString()}`;
      }
      return `  ${target.provider}/${target.model}: scored -Infinity (tool/context mismatch)`;
    });
    throw new Error(
      `No available providers for task "${task}" (${requiredTokens} tokens required):\n${diagnostics.join('\n')}`
    );
  }

  const errors: string[] = [];
  const raceController = new AbortController();
  const raceStart = Date.now();

  const providerNames = validCandidates.map(t => t.provider);
  const uniqueProviders = [...new Set(providerNames)];
  const displayProviders = uniqueProviders.length > 3
    ? `${uniqueProviders.slice(0, 3).join(', ')} and ${uniqueProviders.length - 3} more`
    : uniqueProviders.join(', ');
  console.log(`[⚡ Racing] ${displayProviders} (${validCandidates.length} models)`);

  // Stagger delay: proportional to score gap between this candidate and the leader.
  // Large gap → long stagger (leader is confident, don't waste quota firing backups early).
  // Small gap → short stagger (uncertain; fire backup quickly as insurance).
  // Cap at timeout/3 so backups always have time to respond if the leader fails.
  const topScore = scored[0]?.score ?? 0;
  const maxStaggerMs = Math.floor(timeoutMs / 3);

  const promises = validCandidates.map(async (target, index) => {
    if (index > 0) {
      const gap = topScore - (scored[index]?.score ?? topScore);
      const baseStagger = task === 'code' ? TUNING.baseStaggerCode : TUNING.baseStaggerChat;
      const gapStagger = Math.floor(gap * (task === 'code' ? TUNING.gapStaggerScaleCode : TUNING.gapStaggerScaleChat));
      let staggerMs = Math.min(baseStagger + gapStagger, maxStaggerMs);
      // On complex prompts, reasoning models fire alongside the leader —
      // don't let the stagger gap bury them before they get a chance.
      if (reqCtx.complexity === 'complex' && target.isReasoningModel) {
        staggerMs = Math.min(staggerMs, TUNING.reasoningModelEarlyFireCap);
      }
      await new Promise(resolve => setTimeout(resolve, staggerMs));
    }

    if (raceController.signal.aborted) {
      throw new DOMException('Race already won', 'AbortError');
    }

    const currentConfig = readConfig();
    if (isCooledDown(target, currentConfig, Date.now()) || currentConfig.deadKeys.includes(target.envKey)) {
      console.log(`[💤 Sleepy] ${target.provider}/${target.model} skipped (cooldown or dead)`);
      throw new Error(`[${target.provider}/${target.model}] Cooled down or dead during stagger`);
    }

    try {
      const res = await callProvider(target, messages, maxTokens, timeoutMs, apiKeys, options.tools, options.tool_choice, raceController.signal, toolTokens);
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

    // Store session-level affinity so the same provider wins future turns
    if (sessionId) {
      const prevEntry = sessionAffinity.get(sessionId);
      const prevTurns = (prevEntry?.envKey === winner.envKey ? (prevEntry.turns ?? 0) : 0);
      sessionAffinity.set(sessionId, { envKey: winner.envKey, at: Date.now(), turns: prevTurns + 1 });
      // Prune stale sessions (keep map bounded)
      if (sessionAffinity.size > TUNING.sessionAffinityPruneThreshold) {
        const staleThreshold = Date.now() - TUNING.sessionAffinityTtlMs;
        for (const [sid, entry] of sessionAffinity) {
          if (entry.at < staleThreshold) sessionAffinity.delete(sid);
        }
      }
    }

    const hadDeadKey = errors.some(e => e.includes('DEAD_KEY'));
    if (hadDeadKey) {
      // Log the warning server-side — never corrupt response content
      console.warn('\n[⚠️  KEY EXPIRED] One or more API keys are dead. Run `bun reset` to update.');
    }

    const affinityType = sessionEnvKey ? 'session' : affinityEnvKey ? 'global' : null;
    const latencyMs = Date.now() - raceStart;
    console.log(`[🟢 SUCCESS] ${winner.provider}/${winner.model} in ${latencyMs}ms (free tier)`);
    result.winnerModel = `${winner.provider}/${winner.model}`;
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

  const affinity = lastWinner && (Date.now() - lastWinner.at) < TUNING.affinityWindowMs
    ? { envKey: lastWinner.envKey, ageSec: Math.round((Date.now() - lastWinner.at) / 1000) }
    : null;

  return { cooldowns, budgets, affinity };
}

// ─── Test-only infrastructure ─────────────────────────────────────────────────

let _activeRoutes: Record<TaskType, ModelProfile[]> = ALL_MODEL_PROFILES;

export function setActiveRoutes(routes: Record<TaskType, ModelProfile[]>) {
  _activeRoutes = routes;
}

export function getProviderBudget(envKey: string): ProviderBudget | undefined {
  const budget = providerBudgets.get(envKey);
  return budget ? { ...budget } : undefined;
}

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
