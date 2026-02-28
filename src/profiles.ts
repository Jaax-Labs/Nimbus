/**
 * profiles.ts
 *
 * Model registry and probe-result integration for Nimbus.
 *
 * Responsibilities:
 *   - Define ModelProfile interface (enriched provider target)
 *   - Define ALL_MODEL_PROFILES registry (replaces inline ROUTES data)
 *   - loadProbeResults()     — reads probe-results.json
 *   - applyProbeResults()    — patches maxContext / maxOutputTokens from measured data
 *   - buildBootstrapBudgets() — seeds live budget tracking from probe measurements
 */

import * as fs from 'fs';
import * as path from 'path';

export type TaskType = 'chat' | 'code' | 'triage';

// ─── ModelProfile ─────────────────────────────────────────────────────────────

export interface ModelProfile {
  // Identity (same as legacy ProviderTarget)
  provider: string;
  baseUrl: string;
  envKey: string;
  model: string;

  // Context limits (probe-measured where available, otherwise conservative defaults)
  maxContext: number;
  maxOutputTokens: number;

  // Capability flags
  supportsTools: boolean;   // false = strip tool schemas before sending
  noThink?: boolean;        // Qwen3: add chat_template_kwargs thinking_mode: no-think

  // Quality / speed / context classification
  qualityTier: 1 | 2 | 3 | 4;        // 1 = best, 4 = worst
  speedTier: 'instant' | 'fast' | 'medium' | 'slow';
  contextTier: 'small' | 'medium' | 'large' | 'xl'; // <10k | <32k | <100k | 100k+

  // Task strengths — used for strength-alignment scoring bonus
  strengths: Set<'code' | 'chat' | 'long_context' | 'tool_use' | 'instruction_following'>;

  // Reasoning model flag — set for models that think before answering (R1, Gemini 2.5 Pro).
  // Used by complexity escalation to route hard problems to reasoning-capable models.
  isReasoningModel?: boolean;

  // Probe metadata (populated by applyProbeResults)
  probeTestedAt?: string;
  burstLimit?: number | null;
}

// ─── Model Registry ───────────────────────────────────────────────────────────
//
// Benchmark evidence (Feb 22 2026, updated with provider API verification):
// Quality Tier 1: Cerebras gpt-oss-120b (instant!, 131K ctx, 1M TPD),
//                 Groq GPT-OSS-120B (1.5s, 131K), Groq kimi-k2 (2s, 131K),
//                 Groq llama-3.3-70b (1.5s, 131K), GitHub GPT-4.1 (1.7s),
//                 SambaNova DeepSeek-R1-0528 (reasoning, 131K),
//                 Mistral devstral (code agent, 128K), Mistral codestral (4.2s, 256K!),
//                 Mistral large (flagship, 128K), Gemini 2.5 Flash (1M ctx, 65K out)
// Quality Tier 2: SambaNova DeepSeek-V3-0324 (1.6s), SambaNova DeepSeek-V3.1,
//                 SambaNova Llama-4-Maverick-17B (preview), Groq Scout-17B (1.2s),
//                 Groq llama-4-maverick, Groq qwen3-32b (60 RPM — highest RPM!),
//                 Mistral small, GitHub gpt-4.1-mini
// Quality Tier 3: SambaNova Qwen3-235B (3.8s, thinking off), Groq GPT-OSS-20B,
//                 Gemini 2.5 Flash-Lite (instant, 1M ctx, replaces 2.0 Flash-Lite)
// Quality Tier 4: Cerebras llama3.1-8b (0.4s instant — speed/volume only),
//                 Groq llama-3.1-8b-instant (14.4K RPD — triage volume)
//
// NOTE: Cerebras llama-3.3-70b deprecated Feb 16 2026, removed from registry.
// NOTE: NIM removed — finite one-time credit allotment (~1K-5K total), not sustainable.
// NOTE: Gemini 2.0 Flash + Flash-Lite retired March 3 2026, replaced by 2.5 variants.
//
// ⚠️  CRITICAL RATE LIMIT CORRECTIONS (actual vs. previously assumed):
//   Mistral:   2 RPM shared across ALL Mistral models (was incorrectly set to 60 RPM).
//              500K TPM, 1B tokens/month. RPM is the bottleneck, not TPM.
//   Codestral: 256K context window (was incorrectly set to 50K).
//   GitHub:    Free tier is 8K in / 4K out (Copilot tier has more; we use free).
//
// Routing priority is determined live from remaining quota in router.ts (scoreCandidate).
// The provider with the most remaining RPD/RPM scores highest — no static priority needed.

export const ALL_MODEL_PROFILES: Record<TaskType, ModelProfile[]> = {
  chat: [
    // ─── Instant speed: sub-200ms for low-latency turns ───────────────────────
    {
      // 131K context, instant speed, 1M TPD — flagship Cerebras model
      provider: 'cerebras', baseUrl: 'https://api.cerebras.ai/v1', envKey: 'FREE_CEREBRAS_API_KEY',
      model: 'gpt-oss-120b',
      maxContext: 131072, maxOutputTokens: 8192,
      supportsTools: true,
      qualityTier: 1, speedTier: 'instant', contextTier: 'xl',
      strengths: new Set(['code', 'chat', 'instruction_following', 'tool_use']),
    },
    {
      // Speed-only fallback: 8K context limits usefulness, but sub-100ms
      provider: 'cerebras', baseUrl: 'https://api.cerebras.ai/v1', envKey: 'FREE_CEREBRAS_API_KEY',
      model: 'llama3.1-8b',
      maxContext: 8192, maxOutputTokens: 8192,
      supportsTools: false,
      qualityTier: 4, speedTier: 'instant', contextTier: 'small',
      strengths: new Set(['chat']),
    },
    // ─── Fast Groq pool (131K context each, 1K RPD shared) ────────────────────
    {
      provider: 'groq', baseUrl: 'https://api.groq.com/openai/v1', envKey: 'FREE_GROQ_API_KEY',
      model: 'openai/gpt-oss-120b',
      maxContext: 131072, maxOutputTokens: 4096,
      supportsTools: true,
      qualityTier: 1, speedTier: 'fast', contextTier: 'xl',
      strengths: new Set(['code', 'chat', 'instruction_following', 'tool_use']),
    },
    {
      provider: 'groq', baseUrl: 'https://api.groq.com/openai/v1', envKey: 'FREE_GROQ_API_KEY',
      model: 'llama-3.3-70b-versatile',
      maxContext: 131072, maxOutputTokens: 4096,
      supportsTools: true,
      qualityTier: 1, speedTier: 'fast', contextTier: 'xl',
      strengths: new Set(['code', 'chat', 'instruction_following', 'tool_use']),
    },
    {
      provider: 'groq', baseUrl: 'https://api.groq.com/openai/v1', envKey: 'FREE_GROQ_API_KEY',
      model: 'meta-llama/llama-4-scout-17b-16e-instruct',
      maxContext: 131072, maxOutputTokens: 4096,
      supportsTools: true,
      qualityTier: 2, speedTier: 'fast', contextTier: 'xl',
      strengths: new Set(['chat', 'instruction_following']),
    },
    {
      provider: 'groq', baseUrl: 'https://api.groq.com/openai/v1', envKey: 'FREE_GROQ_API_KEY',
      model: 'meta-llama/llama-4-maverick-17b-128e-instruct',
      maxContext: 131072, maxOutputTokens: 4096,
      supportsTools: true,
      qualityTier: 2, speedTier: 'fast', contextTier: 'xl',
      strengths: new Set(['chat', 'instruction_following', 'tool_use']),
    },
    {
      // 60 RPM — highest RPM of any model we have (vs 30 RPM for other Groq)
      provider: 'groq', baseUrl: 'https://api.groq.com/openai/v1', envKey: 'FREE_GROQ_API_KEY',
      model: 'qwen/qwen3-32b', noThink: true,
      maxContext: 131072, maxOutputTokens: 4096,
      supportsTools: true,
      qualityTier: 2, speedTier: 'fast', contextTier: 'xl',
      strengths: new Set(['code', 'chat', 'instruction_following']),
    },
    {
      provider: 'groq', baseUrl: 'https://api.groq.com/openai/v1', envKey: 'FREE_GROQ_API_KEY',
      model: 'openai/gpt-oss-20b',
      maxContext: 131072, maxOutputTokens: 4096,
      supportsTools: true,
      qualityTier: 3, speedTier: 'fast', contextTier: 'xl',
      strengths: new Set(['chat', 'code']),
    },
    // ─── Quality + long-context ────────────────────────────────────────────────
    {
      // Flagship quality, 128K context — 2 RPM shared Mistral limit, use sparingly
      provider: 'mistral', baseUrl: 'https://api.mistral.ai/v1', envKey: 'FREE_MISTRAL_API_KEY',
      model: 'mistral-large-latest',
      maxContext: 128000, maxOutputTokens: 4096,
      supportsTools: true,
      qualityTier: 1, speedTier: 'medium', contextTier: 'xl',
      strengths: new Set(['chat', 'instruction_following', 'tool_use']),
    },
    {
      // Free tier: 8K input / 4K output (Copilot plan has more; we use free tier)
      provider: 'github', baseUrl: 'https://models.inference.ai.azure.com', envKey: 'FREE_GITHUB_API_KEY',
      model: 'gpt-4.1',
      maxContext: 8000, maxOutputTokens: 4096,
      supportsTools: true,
      qualityTier: 1, speedTier: 'fast', contextTier: 'small',
      strengths: new Set(['code', 'chat', 'instruction_following', 'tool_use']),
    },
    {
      provider: 'github', baseUrl: 'https://models.inference.ai.azure.com', envKey: 'FREE_GITHUB_API_KEY',
      model: 'gpt-4.1-mini',
      maxContext: 8000, maxOutputTokens: 4096,
      supportsTools: true,
      qualityTier: 2, speedTier: 'fast', contextTier: 'small',
      strengths: new Set(['chat', 'instruction_following', 'tool_use']),
    },
    {
      provider: 'sambanova', baseUrl: 'https://api.sambanova.ai/v1', envKey: 'FREE_SAMBANOVA_API_KEY',
      model: 'DeepSeek-V3-0324',
      maxContext: 131072, maxOutputTokens: 4096,
      supportsTools: true,
      qualityTier: 2, speedTier: 'fast', contextTier: 'xl',
      strengths: new Set(['code', 'instruction_following']),
    },
    {
      provider: 'sambanova', baseUrl: 'https://api.sambanova.ai/v1', envKey: 'FREE_SAMBANOVA_API_KEY',
      model: 'Meta-Llama-3.3-70B-Instruct',
      maxContext: 131072, maxOutputTokens: 4096,
      supportsTools: true,
      qualityTier: 2, speedTier: 'fast', contextTier: 'xl',
      strengths: new Set(['chat', 'instruction_following', 'tool_use']),
    },
    // ─── Fireworks (60 RPM shared, 12K output TPM) ────────────────────────────
    {
      // Kimi K2: 262K context, fast speed, deep reasoning capabilities
      provider: 'fireworks', baseUrl: 'https://api.fireworks.ai/inference/v1', envKey: 'FREE_FIREWORKS_API_KEY',
      model: 'accounts/fireworks/models/kimi-k2-instruct-0905',
      maxContext: 262144, maxOutputTokens: 8192,
      supportsTools: true,
      qualityTier: 1, speedTier: 'fast', contextTier: 'xl',
      isReasoningModel: true,
      strengths: new Set(['code', 'chat', 'long_context', 'instruction_following', 'tool_use']),
    },
    {
      provider: 'fireworks', baseUrl: 'https://api.fireworks.ai/inference/v1', envKey: 'FREE_FIREWORKS_API_KEY',
      model: 'accounts/fireworks/models/gpt-oss-120b',
      maxContext: 131072, maxOutputTokens: 8192,
      supportsTools: true,
      qualityTier: 1, speedTier: 'fast', contextTier: 'xl',
      strengths: new Set(['code', 'chat', 'instruction_following', 'tool_use']),
    },
    {
      // DeepSeek V3.2, 163K context
      provider: 'fireworks', baseUrl: 'https://api.fireworks.ai/inference/v1', envKey: 'FREE_FIREWORKS_API_KEY',
      model: 'accounts/fireworks/models/deepseek-v3p2',
      maxContext: 163840, maxOutputTokens: 8192,
      supportsTools: true,
      qualityTier: 2, speedTier: 'fast', contextTier: 'xl',
      strengths: new Set(['code', 'chat', 'instruction_following']),
    },
    // ─── AI21 Jamba (256K context each) ───────────────────────────────────────
    {
      provider: 'ai21', baseUrl: 'https://api.ai21.com/studio/v1', envKey: 'FREE_AI21_API_KEY',
      model: 'jamba-large-1.7-2025-07',
      maxContext: 256000, maxOutputTokens: 4096,
      supportsTools: true,
      qualityTier: 2, speedTier: 'medium', contextTier: 'xl',
      strengths: new Set(['chat', 'long_context', 'instruction_following', 'tool_use']),
    },
    {
      provider: 'ai21', baseUrl: 'https://api.ai21.com/studio/v1', envKey: 'FREE_AI21_API_KEY',
      model: 'jamba-mini-2-2026-01',
      maxContext: 256000, maxOutputTokens: 4096,
      supportsTools: true,
      qualityTier: 3, speedTier: 'fast', contextTier: 'xl',
      strengths: new Set(['chat', 'instruction_following']),
    },
    // ─── Cohere (1K monthly RPD, 20 trial — last resort) ─────────────────────
    {
      provider: 'cohere', baseUrl: 'https://api.cohere.com/compatibility/v1', envKey: 'FREE_COHERE_API_KEY',
      model: 'command-r-plus-08-2024',
      maxContext: 128000, maxOutputTokens: 4096,
      supportsTools: true,
      qualityTier: 2, speedTier: 'medium', contextTier: 'xl',
      strengths: new Set(['chat', 'instruction_following', 'tool_use']),
    },
    // ─── 1M-context Gemini pool ────────────────────────────────────────────────
    {
      provider: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', envKey: 'FREE_GEMINI_API_KEY',
      model: 'gemini-2.5-flash',
      maxContext: 1048576, maxOutputTokens: 65536,
      supportsTools: true,
      qualityTier: 1, speedTier: 'fast', contextTier: 'xl',
      strengths: new Set(['code', 'chat', 'long_context', 'instruction_following', 'tool_use']),
    },
    {
      // 15 RPM, 1K RPD — replaces retired gemini-2.0-flash-lite
      provider: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', envKey: 'FREE_GEMINI_API_KEY',
      model: 'gemini-2.5-flash-lite',
      maxContext: 1048576, maxOutputTokens: 8192,
      supportsTools: true,
      qualityTier: 3, speedTier: 'instant', contextTier: 'xl',
      strengths: new Set(['chat', 'instruction_following']),
    },
    {
      // Premium: 5 RPM, 100 RPD — last-resort quality for very long context
      provider: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', envKey: 'FREE_GEMINI_API_KEY',
      model: 'gemini-2.5-pro',
      maxContext: 1048576, maxOutputTokens: 8192,
      supportsTools: true,
      qualityTier: 1, speedTier: 'slow', contextTier: 'xl',
      isReasoningModel: true,
      strengths: new Set(['code', 'chat', 'long_context', 'instruction_following', 'tool_use']),
    },
    // ─── Reasoning models ─────────────────────────────────────────────────────
    {
      // Deep reasoning for chat — slow but highest quality for hard questions
      provider: 'sambanova', baseUrl: 'https://api.sambanova.ai/v1', envKey: 'FREE_SAMBANOVA_API_KEY',
      model: 'DeepSeek-R1-0528',
      maxContext: 131072, maxOutputTokens: 4096,
      supportsTools: false,
      qualityTier: 1, speedTier: 'slow', contextTier: 'xl',
      isReasoningModel: true,
      strengths: new Set(['chat', 'instruction_following']),
    },
  ],
  code: [
    // ─── Quality tier 1: Best code models ─────────────────────────────────────
    {
      // 131K context, instant speed, 1M TPD — massive upgrade for code pool
      provider: 'cerebras', baseUrl: 'https://api.cerebras.ai/v1', envKey: 'FREE_CEREBRAS_API_KEY',
      model: 'gpt-oss-120b',
      maxContext: 131072, maxOutputTokens: 8192,
      supportsTools: true,
      qualityTier: 1, speedTier: 'instant', contextTier: 'xl',
      strengths: new Set(['code', 'chat', 'instruction_following', 'tool_use']),
    },
    {
      // Code agent specialist — 2 RPM shared Mistral limit, high quality for code
      provider: 'mistral', baseUrl: 'https://api.mistral.ai/v1', envKey: 'FREE_MISTRAL_API_KEY',
      model: 'devstral-latest',
      maxContext: 128000, maxOutputTokens: 8192,
      supportsTools: false,
      qualityTier: 1, speedTier: 'medium', contextTier: 'xl',
      strengths: new Set(['code']),
    },
    {
      // 256K context (corrected from 50K) — 2 RPM shared Mistral limit
      provider: 'mistral', baseUrl: 'https://api.mistral.ai/v1', envKey: 'FREE_MISTRAL_API_KEY',
      model: 'codestral-latest',
      maxContext: 256000, maxOutputTokens: 8192,
      supportsTools: false,
      qualityTier: 1, speedTier: 'medium', contextTier: 'xl',
      strengths: new Set(['code']),
    },
    {
      provider: 'groq', baseUrl: 'https://api.groq.com/openai/v1', envKey: 'FREE_GROQ_API_KEY',
      model: 'openai/gpt-oss-120b',
      maxContext: 131072, maxOutputTokens: 8192,
      supportsTools: true,
      qualityTier: 1, speedTier: 'fast', contextTier: 'xl',
      strengths: new Set(['code', 'chat', 'instruction_following', 'tool_use']),
    },
    {
      provider: 'groq', baseUrl: 'https://api.groq.com/openai/v1', envKey: 'FREE_GROQ_API_KEY',
      model: 'moonshotai/kimi-k2-instruct',
      maxContext: 131072, maxOutputTokens: 8192,
      supportsTools: true,
      qualityTier: 1, speedTier: 'medium', contextTier: 'xl',
      isReasoningModel: true,
      strengths: new Set(['code', 'instruction_following', 'long_context', 'tool_use']),
    },
    {
      provider: 'groq', baseUrl: 'https://api.groq.com/openai/v1', envKey: 'FREE_GROQ_API_KEY',
      model: 'llama-3.3-70b-versatile',
      maxContext: 131072, maxOutputTokens: 8192,
      supportsTools: true,
      qualityTier: 1, speedTier: 'fast', contextTier: 'xl',
      strengths: new Set(['code', 'chat', 'instruction_following', 'tool_use']),
    },
    {
      // Reasoning model — strong for complex debugging, but slow (no tools)
      provider: 'sambanova', baseUrl: 'https://api.sambanova.ai/v1', envKey: 'FREE_SAMBANOVA_API_KEY',
      model: 'DeepSeek-R1-0528',
      maxContext: 131072, maxOutputTokens: 4096,
      supportsTools: false,
      qualityTier: 1, speedTier: 'slow', contextTier: 'xl',
      isReasoningModel: true,
      strengths: new Set(['code', 'instruction_following']),
    },
    {
      // Free tier: 8K input / 4K output (corrected from 16K)
      provider: 'github', baseUrl: 'https://models.inference.ai.azure.com', envKey: 'FREE_GITHUB_API_KEY',
      model: 'gpt-4.1',
      maxContext: 8000, maxOutputTokens: 4096,
      supportsTools: true,
      qualityTier: 1, speedTier: 'fast', contextTier: 'small',
      strengths: new Set(['code', 'chat', 'instruction_following', 'tool_use']),
    },
    {
      provider: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', envKey: 'FREE_GEMINI_API_KEY',
      model: 'gemini-2.5-flash',
      maxContext: 1048576, maxOutputTokens: 65536,
      supportsTools: true,
      qualityTier: 1, speedTier: 'fast', contextTier: 'xl',
      strengths: new Set(['code', 'chat', 'long_context', 'instruction_following', 'tool_use']),
    },
    // ─── Fireworks (60 RPM, 12K output TPM shared) ────────────────────────────
    {
      // Kimi K2: 262K context — largest context in code pool, deep reasoning
      provider: 'fireworks', baseUrl: 'https://api.fireworks.ai/inference/v1', envKey: 'FREE_FIREWORKS_API_KEY',
      model: 'accounts/fireworks/models/kimi-k2-instruct-0905',
      maxContext: 262144, maxOutputTokens: 8192,
      supportsTools: true,
      qualityTier: 1, speedTier: 'fast', contextTier: 'xl',
      isReasoningModel: true,
      strengths: new Set(['code', 'chat', 'long_context', 'instruction_following', 'tool_use']),
    },
    {
      provider: 'fireworks', baseUrl: 'https://api.fireworks.ai/inference/v1', envKey: 'FREE_FIREWORKS_API_KEY',
      model: 'accounts/fireworks/models/gpt-oss-120b',
      maxContext: 131072, maxOutputTokens: 8192,
      supportsTools: true,
      qualityTier: 1, speedTier: 'fast', contextTier: 'xl',
      strengths: new Set(['code', 'chat', 'instruction_following', 'tool_use']),
    },
    {
      provider: 'fireworks', baseUrl: 'https://api.fireworks.ai/inference/v1', envKey: 'FREE_FIREWORKS_API_KEY',
      model: 'accounts/fireworks/models/deepseek-v3p2',
      maxContext: 163840, maxOutputTokens: 8192,
      supportsTools: true,
      qualityTier: 2, speedTier: 'fast', contextTier: 'xl',
      strengths: new Set(['code', 'instruction_following']),
    },
    // ─── AI21 Jamba (256K context, tools) ─────────────────────────────────────
    {
      provider: 'ai21', baseUrl: 'https://api.ai21.com/studio/v1', envKey: 'FREE_AI21_API_KEY',
      model: 'jamba-large-1.7-2025-07',
      maxContext: 256000, maxOutputTokens: 4096,
      supportsTools: true,
      qualityTier: 2, speedTier: 'medium', contextTier: 'xl',
      strengths: new Set(['code', 'chat', 'long_context', 'instruction_following', 'tool_use']),
    },
    // ─── Quality tier 2: Strong generalist models ──────────────────────────────
    {
      // 60 RPM — highest RPM of any model we have, great for burst code requests
      provider: 'groq', baseUrl: 'https://api.groq.com/openai/v1', envKey: 'FREE_GROQ_API_KEY',
      model: 'qwen/qwen3-32b', noThink: true,
      maxContext: 131072, maxOutputTokens: 8192,
      supportsTools: true,
      qualityTier: 2, speedTier: 'fast', contextTier: 'xl',
      strengths: new Set(['code', 'instruction_following']),
    },
    {
      provider: 'sambanova', baseUrl: 'https://api.sambanova.ai/v1', envKey: 'FREE_SAMBANOVA_API_KEY',
      model: 'DeepSeek-V3-0324',
      maxContext: 131072, maxOutputTokens: 4096,
      supportsTools: true,
      qualityTier: 2, speedTier: 'fast', contextTier: 'xl',
      strengths: new Set(['code', 'instruction_following']),
    },
    {
      provider: 'sambanova', baseUrl: 'https://api.sambanova.ai/v1', envKey: 'FREE_SAMBANOVA_API_KEY',
      model: 'DeepSeek-V3.1',
      maxContext: 131072, maxOutputTokens: 4096,
      supportsTools: true,
      qualityTier: 2, speedTier: 'fast', contextTier: 'xl',
      strengths: new Set(['code', 'instruction_following']),
    },
    {
      // Preview model — 128K, may have availability gaps
      provider: 'sambanova', baseUrl: 'https://api.sambanova.ai/v1', envKey: 'FREE_SAMBANOVA_API_KEY',
      model: 'Llama-4-Maverick-17B-Instruct',
      maxContext: 131072, maxOutputTokens: 4096,
      supportsTools: true,
      qualityTier: 2, speedTier: 'fast', contextTier: 'xl',
      strengths: new Set(['code', 'chat', 'instruction_following']),
    },
    {
      // 50K context fallback — 2 RPM shared Mistral limit
      provider: 'mistral', baseUrl: 'https://api.mistral.ai/v1', envKey: 'FREE_MISTRAL_API_KEY',
      model: 'mistral-small-latest',
      maxContext: 50000, maxOutputTokens: 4096,
      supportsTools: true,
      qualityTier: 2, speedTier: 'medium', contextTier: 'large',
      strengths: new Set(['chat', 'instruction_following', 'tool_use']),
    },
    // ─── Quality tier 3: Specialist/experimental ───────────────────────────────
    {
      // Thinking model — good for complex problems, slow and no tools
      provider: 'sambanova', baseUrl: 'https://api.sambanova.ai/v1', envKey: 'FREE_SAMBANOVA_API_KEY',
      model: 'Qwen3-235B', noThink: true,
      maxContext: 65536, maxOutputTokens: 4096,
      supportsTools: false,
      qualityTier: 3, speedTier: 'slow', contextTier: 'large',
      strengths: new Set(['code']),
    },
    {
      // 15 RPM, 1K RPD — lightweight 1M context fallback
      provider: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', envKey: 'FREE_GEMINI_API_KEY',
      model: 'gemini-2.5-flash-lite',
      maxContext: 1048576, maxOutputTokens: 8192,
      supportsTools: true,
      qualityTier: 3, speedTier: 'instant', contextTier: 'xl',
      strengths: new Set(['code', 'instruction_following']),
    },
  ],
  triage: [
    // Fast cheap models for quick classification/extraction tasks
    {
      // Sub-100ms, abundant quota — first pick for triage
      provider: 'cerebras', baseUrl: 'https://api.cerebras.ai/v1', envKey: 'FREE_CEREBRAS_API_KEY',
      model: 'llama3.1-8b',
      maxContext: 8192, maxOutputTokens: 1024,
      supportsTools: false,
      qualityTier: 4, speedTier: 'instant', contextTier: 'small',
      strengths: new Set(['chat']),
    },
    {
      // 15 RPM, 1K RPD, 1M context — replaces retired gemini-2.0-flash-lite
      provider: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', envKey: 'FREE_GEMINI_API_KEY',
      model: 'gemini-2.5-flash-lite',
      maxContext: 1048576, maxOutputTokens: 1024,
      supportsTools: false,
      qualityTier: 3, speedTier: 'instant', contextTier: 'xl',
      strengths: new Set(['chat', 'instruction_following']),
    },
    {
      // 14.4K RPD, 30 RPM — highest daily volume for triage (6K TPM so output stays short)
      provider: 'groq', baseUrl: 'https://api.groq.com/openai/v1', envKey: 'FREE_GROQ_API_KEY',
      model: 'llama-3.1-8b-instant',
      maxContext: 131072, maxOutputTokens: 1024,
      supportsTools: false,
      qualityTier: 4, speedTier: 'fast', contextTier: 'xl',
      strengths: new Set(['chat']),
    },
    {
      provider: 'groq', baseUrl: 'https://api.groq.com/openai/v1', envKey: 'FREE_GROQ_API_KEY',
      model: 'meta-llama/llama-4-scout-17b-16e-instruct',
      maxContext: 131072, maxOutputTokens: 1024,
      supportsTools: false,
      qualityTier: 2, speedTier: 'fast', contextTier: 'xl',
      strengths: new Set(['chat', 'instruction_following']),
    },
    {
      provider: 'groq', baseUrl: 'https://api.groq.com/openai/v1', envKey: 'FREE_GROQ_API_KEY',
      model: 'llama-3.3-70b-versatile',
      maxContext: 131072, maxOutputTokens: 1024,
      supportsTools: false,
      qualityTier: 1, speedTier: 'fast', contextTier: 'xl',
      strengths: new Set(['chat', 'instruction_following']),
    },
    {
      provider: 'groq', baseUrl: 'https://api.groq.com/openai/v1', envKey: 'FREE_GROQ_API_KEY',
      model: 'openai/gpt-oss-20b',
      maxContext: 131072, maxOutputTokens: 1024,
      supportsTools: false,
      qualityTier: 3, speedTier: 'fast', contextTier: 'xl',
      strengths: new Set(['chat', 'code']),
    },
    {
      provider: 'github', baseUrl: 'https://models.inference.ai.azure.com', envKey: 'FREE_GITHUB_API_KEY',
      model: 'gpt-4.1-mini',
      maxContext: 8000, maxOutputTokens: 1024,
      supportsTools: false,
      qualityTier: 2, speedTier: 'fast', contextTier: 'small',
      strengths: new Set(['chat', 'instruction_following']),
    },
    {
      // 2 RPM shared Mistral limit — use only when others are on cooldown
      provider: 'mistral', baseUrl: 'https://api.mistral.ai/v1', envKey: 'FREE_MISTRAL_API_KEY',
      model: 'mistral-small-latest',
      maxContext: 50000, maxOutputTokens: 1024,
      supportsTools: false,
      qualityTier: 2, speedTier: 'medium', contextTier: 'large',
      strengths: new Set(['chat', 'instruction_following']),
    },
  ],
};

// Flat deduplicated list for probe operations
export const ALL_MODEL_PROFILES_FLAT: ModelProfile[] = (() => {
  const seen = new Set<string>();
  const flat: ModelProfile[] = [];
  for (const profiles of Object.values(ALL_MODEL_PROFILES)) {
    for (const p of profiles) {
      const key = `${p.provider}/${p.model}`;
      if (!seen.has(key)) {
        seen.add(key);
        flat.push(p);
      }
    }
  }
  return flat;
})();

// ─── Probe Result Integration ─────────────────────────────────────────────────

export interface ProbeResult {
  provider: string;
  model: string;
  context_window_actual?: number;
  max_output_tokens?: number;
  tested_at?: string;
  rpm_limit?: number | null;
  rpd_limit?: number | null;
  tpm_limit?: number | null;
  tpd_limit?: number | null;
  tpm_month_limit?: number | null;
  burst_success?: number;
  burst_total?: number;
  concurrent_limit?: number | null;
}

/** Read probe-results.json (newline-delimited JSON). Returns empty Map if file missing. */
export function loadProbeResults(): Map<string, ProbeResult> {
  const resultsFile = path.join(process.cwd(), 'probe-results.json');
  const results = new Map<string, ProbeResult>();

  if (!fs.existsSync(resultsFile)) return results;

  try {
    const lines = fs.readFileSync(resultsFile, 'utf-8').split('\n').filter(l => l.trim());
    for (const line of lines) {
      try {
        const r = JSON.parse(line) as ProbeResult;
        if (r.provider && r.model) {
          results.set(`${r.provider}/${r.model}`, r);
        }
      } catch {
        // Skip malformed lines
      }
    }
  } catch {
    // File unreadable — silently skip
  }

  return results;
}

/**
 * Patch ModelProfile fields in-place using probe-measured data.
 * Only patches values that the probe actually measured (non-null/zero).
 */
export function applyProbeResults(profiles: ModelProfile[], probeResults: Map<string, ProbeResult>): void {
  let patchCount = 0;
  for (const profile of profiles) {
    const key = `${profile.provider}/${profile.model}`;
    const probe = probeResults.get(key);
    if (!probe) continue;

    let patched = false;

    if (probe.context_window_actual && probe.context_window_actual > 1000) {
      profile.maxContext = probe.context_window_actual;
      // Update contextTier based on measured value
      if (probe.context_window_actual >= 100000) profile.contextTier = 'xl';
      else if (probe.context_window_actual >= 32000) profile.contextTier = 'large';
      else if (probe.context_window_actual >= 10000) profile.contextTier = 'medium';
      else profile.contextTier = 'small';
      patched = true;
    }

    if (probe.max_output_tokens && probe.max_output_tokens > 0) {
      profile.maxOutputTokens = probe.max_output_tokens;
      patched = true;
    }

    if (probe.tested_at) {
      profile.probeTestedAt = probe.tested_at;
      patched = true;
    }

    if (probe.concurrent_limit !== undefined && probe.concurrent_limit !== null) {
      profile.burstLimit = probe.concurrent_limit;
      patched = true;
    }

    if (patched) patchCount++;
  }

  if (patchCount > 0) {
    console.log(`[Probe] Applied measured data to ${patchCount} model profile(s)`);
  }
}

/**
 * Build bootstrap budget data from probe measurements.
 * Returns a map of envKey → partial budget fields to seed BOOTSTRAP_BUDGETS.
 */
export function buildBootstrapBudgets(probeResults: Map<string, ProbeResult>): Map<string, {
  rpmLimit?: number | null;
  rpdLimit?: number | null;
  tpmLimit?: number | null;
  tpdLimit?: number | null;
  tpmMonthLimit?: number | null;
}> {
  const budgets = new Map<string, {
    rpmLimit?: number | null;
    rpdLimit?: number | null;
    tpmLimit?: number | null;
    tpdLimit?: number | null;
    tpmMonthLimit?: number | null;
  }>();

  // Resolve envKey for each probe result via the profile registry
  for (const [key, probe] of probeResults.entries()) {
    const [provider] = key.split('/');
    // Find any profile for this provider to get envKey
    const envKey = ALL_MODEL_PROFILES_FLAT.find(p => p.provider === provider)?.envKey;
    if (!envKey) continue;

    const existing = budgets.get(envKey) ?? {};
    // Only set if probe has real values (prefer the most restrictive limit)
    if (probe.rpm_limit !== undefined && probe.rpm_limit !== null) {
      existing.rpmLimit = existing.rpmLimit
        ? Math.min(existing.rpmLimit, probe.rpm_limit)
        : probe.rpm_limit;
    }
    if (probe.rpd_limit !== undefined && probe.rpd_limit !== null) {
      existing.rpdLimit = existing.rpdLimit
        ? Math.min(existing.rpdLimit, probe.rpd_limit)
        : probe.rpd_limit;
    }
    if (probe.tpm_limit !== undefined && probe.tpm_limit !== null) {
      existing.tpmLimit = existing.tpmLimit
        ? Math.min(existing.tpmLimit, probe.tpm_limit)
        : probe.tpm_limit;
    }
    if (probe.tpd_limit !== undefined && probe.tpd_limit !== null) {
      existing.tpdLimit = existing.tpdLimit
        ? Math.min(existing.tpdLimit, probe.tpd_limit)
        : probe.tpd_limit;
    }
    if (probe.tpm_month_limit !== undefined && probe.tpm_month_limit !== null) {
      existing.tpmMonthLimit = existing.tpmMonthLimit
        ? Math.min(existing.tpmMonthLimit, probe.tpm_month_limit)
        : probe.tpm_month_limit;
    }
    budgets.set(envKey, existing);
  }

  return budgets;
}
