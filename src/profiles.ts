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

  // Budget scarcity — 0 = very scarce (save for important tasks), 100 = abundant
  // SambaNova 20 RPD → 10, Cerebras 14.4K RPD → 90
  budgetPriority: number;

  // Task strengths — used for strength-alignment scoring bonus
  strengths: Set<'code' | 'chat' | 'long_context' | 'tool_use' | 'instruction_following'>;

  // Probe metadata (populated by applyProbeResults)
  probeTestedAt?: string;
  burstLimit?: number | null;
}

// ─── Model Registry ───────────────────────────────────────────────────────────
//
// Benchmark evidence (Feb 21-22 2026, standardized TypeScript retry function):
// Quality Tier 1: SambaNova DeepSeek-V3.2 (3.2s), Mistral codestral (4.2s),
//                 Groq GPT-OSS-120B (1.5s), GitHub GPT-4.1 (1.7s),
//                 NIM kimi-k2 / qwen3-235b (finite credits — last resort)
// Quality Tier 2: SambaNova DeepSeek-V3.1 (1.6s), Groq Scout-17B (1.2s),
//                 Mistral small (1.8s), GitHub gpt-4.1-mini, Gemini 2.0 Flash
// Quality Tier 3: Cerebras llama3.1-8b (0.4s instant), SambaNova Qwen3-235B (3.8s)
//
// NOTE: Cerebras llama-3.3-70b deprecated Feb 16 2026, removed from registry.
//
// budgetPriority: reflects how scarce daily quota is
//   NIM             → 5  (finite one-time credit allotment, treat as emergency)
//   SambaNova 20 RPD → 10 (exhaustible in 2 hours if used for every request)
//   Groq 1K RPD      → 60 (gated by 8K TPM, not requests)
//   Mistral 50K TPM  → 70 (monthly cap is the real constraint)
//   Gemini 250K TPM  → 75 (generous, 15 RPM limit is primary constraint)
//   GitHub 1K RPD    → 80 (generous daily, TPD unknown)
//   Cerebras 14.4K RPD → 90 (most generous free tier)

export const ALL_MODEL_PROFILES: Record<TaskType, ModelProfile[]> = {
  chat: [
    // Speed tier: fast small models for low-latency chat
    {
      provider: 'groq', baseUrl: 'https://api.groq.com/openai/v1', envKey: 'FREE_GROQ_API_KEY',
      model: 'meta-llama/llama-4-scout-17b-16e-instruct',
      maxContext: 131072, maxOutputTokens: 4096,
      supportsTools: true,
      qualityTier: 2, speedTier: 'fast', contextTier: 'xl', budgetPriority: 60,
      strengths: new Set(['chat', 'instruction_following']),
    },
    {
      provider: 'cerebras', baseUrl: 'https://api.cerebras.ai/v1', envKey: 'FREE_CEREBRAS_API_KEY',
      model: 'llama3.1-8b',
      maxContext: 8192, maxOutputTokens: 8192,
      supportsTools: false,
      qualityTier: 4, speedTier: 'instant', contextTier: 'small', budgetPriority: 90,
      strengths: new Set(['chat']),
    },
    {
      provider: 'groq', baseUrl: 'https://api.groq.com/openai/v1', envKey: 'FREE_GROQ_API_KEY',
      model: 'openai/gpt-oss-120b',
      maxContext: 131072, maxOutputTokens: 4096,
      supportsTools: true,
      qualityTier: 1, speedTier: 'fast', contextTier: 'xl', budgetPriority: 60,
      strengths: new Set(['code', 'chat', 'instruction_following', 'tool_use']),
    },
    // New Groq models (all 131K context, verified via API)
    {
      provider: 'groq', baseUrl: 'https://api.groq.com/openai/v1', envKey: 'FREE_GROQ_API_KEY',
      model: 'llama-3.3-70b-versatile',
      maxContext: 131072, maxOutputTokens: 4096,
      supportsTools: true,
      qualityTier: 1, speedTier: 'fast', contextTier: 'xl', budgetPriority: 60,
      strengths: new Set(['code', 'chat', 'instruction_following', 'tool_use']),
    },
    {
      provider: 'groq', baseUrl: 'https://api.groq.com/openai/v1', envKey: 'FREE_GROQ_API_KEY',
      model: 'meta-llama/llama-4-maverick-17b-128e-instruct',
      maxContext: 131072, maxOutputTokens: 4096,
      supportsTools: true,
      qualityTier: 2, speedTier: 'fast', contextTier: 'xl', budgetPriority: 60,
      strengths: new Set(['chat', 'instruction_following', 'tool_use']),
    },
    {
      provider: 'groq', baseUrl: 'https://api.groq.com/openai/v1', envKey: 'FREE_GROQ_API_KEY',
      model: 'openai/gpt-oss-20b',
      maxContext: 131072, maxOutputTokens: 4096,
      supportsTools: true,
      qualityTier: 3, speedTier: 'fast', contextTier: 'xl', budgetPriority: 60,
      strengths: new Set(['chat', 'code']),
    },
    // Quality tier: large models + long-context fallbacks
    {
      provider: 'mistral', baseUrl: 'https://api.mistral.ai/v1', envKey: 'FREE_MISTRAL_API_KEY',
      model: 'mistral-small-latest',
      maxContext: 50000, maxOutputTokens: 4096,
      supportsTools: true,
      qualityTier: 2, speedTier: 'medium', contextTier: 'large', budgetPriority: 70,
      strengths: new Set(['chat', 'instruction_following', 'tool_use']),
    },
    {
      provider: 'github', baseUrl: 'https://models.inference.ai.azure.com', envKey: 'FREE_GITHUB_API_KEY',
      model: 'gpt-4.1',
      maxContext: 16000, maxOutputTokens: 8192,  // 413d at 26K — actual GitHub inference limit unknown, conservative until probed
      supportsTools: true,
      qualityTier: 1, speedTier: 'fast', contextTier: 'medium', budgetPriority: 80,
      strengths: new Set(['code', 'chat', 'long_context', 'instruction_following', 'tool_use']),
    },
    {
      provider: 'github', baseUrl: 'https://models.inference.ai.azure.com', envKey: 'FREE_GITHUB_API_KEY',
      model: 'gpt-4.1-mini',
      maxContext: 8192, maxOutputTokens: 8192,
      supportsTools: true,
      qualityTier: 2, speedTier: 'fast', contextTier: 'small', budgetPriority: 80,
      strengths: new Set(['chat', 'instruction_following', 'tool_use']),
    },
    {
      provider: 'sambanova', baseUrl: 'https://api.sambanova.ai/v1', envKey: 'FREE_SAMBANOVA_API_KEY',
      model: 'DeepSeek-V3-0324',
      maxContext: 131072, maxOutputTokens: 4096,
      supportsTools: true,
      qualityTier: 2, speedTier: 'fast', contextTier: 'xl', budgetPriority: 10,
      strengths: new Set(['code', 'instruction_following']),
    },
    // New SambaNova models (verified via API)
    {
      provider: 'sambanova', baseUrl: 'https://api.sambanova.ai/v1', envKey: 'FREE_SAMBANOVA_API_KEY',
      model: 'Meta-Llama-3.3-70B-Instruct',
      maxContext: 131072, maxOutputTokens: 4096,
      supportsTools: true,
      qualityTier: 2, speedTier: 'fast', contextTier: 'xl', budgetPriority: 10,
      strengths: new Set(['chat', 'instruction_following', 'tool_use']),
    },
    // Large-context fallback
    {
      provider: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', envKey: 'FREE_GEMINI_API_KEY',
      model: 'gemini-2.0-flash',
      maxContext: 1048576, maxOutputTokens: 8192,
      supportsTools: true,
      qualityTier: 2, speedTier: 'fast', contextTier: 'xl', budgetPriority: 75,
      strengths: new Set(['chat', 'instruction_following', 'tool_use', 'long_context']),
    },
    // New Gemini models (verified via API)
    {
      provider: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', envKey: 'FREE_GEMINI_API_KEY',
      model: 'gemini-2.5-flash',
      maxContext: 1048576, maxOutputTokens: 65536,
      supportsTools: true,
      qualityTier: 1, speedTier: 'fast', contextTier: 'xl', budgetPriority: 75,
      strengths: new Set(['code', 'chat', 'long_context', 'instruction_following', 'tool_use']),
    },
    {
      provider: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', envKey: 'FREE_GEMINI_API_KEY',
      model: 'gemini-2.0-flash-lite',
      maxContext: 1048576, maxOutputTokens: 8192,
      supportsTools: true,
      qualityTier: 3, speedTier: 'instant', contextTier: 'xl', budgetPriority: 75,
      strengths: new Set(['chat', 'instruction_following']),
    },
  ],
  code: [
    // Quality tier 1: best code models (2s stagger gives them runway)
    {
      provider: 'sambanova', baseUrl: 'https://api.sambanova.ai/v1', envKey: 'FREE_SAMBANOVA_API_KEY',
      model: 'DeepSeek-V3.2',
      maxContext: 8192, maxOutputTokens: 4096,
      supportsTools: true,
      qualityTier: 1, speedTier: 'medium', contextTier: 'small', budgetPriority: 10,
      strengths: new Set(['code', 'instruction_following']),
    },
    {
      provider: 'mistral', baseUrl: 'https://api.mistral.ai/v1', envKey: 'FREE_MISTRAL_API_KEY',
      model: 'codestral-latest',
      maxContext: 50000, maxOutputTokens: 4096,
      supportsTools: false,  // code model, tools waste context
      qualityTier: 1, speedTier: 'medium', contextTier: 'large', budgetPriority: 70,
      strengths: new Set(['code']),
    },
    // Quality tier 2: strong generalist models
    {
      provider: 'sambanova', baseUrl: 'https://api.sambanova.ai/v1', envKey: 'FREE_SAMBANOVA_API_KEY',
      model: 'Qwen3-235B', noThink: true,
      maxContext: 65536, maxOutputTokens: 4096,
      supportsTools: false,  // thinking model, unreliable tool parsing
      qualityTier: 3, speedTier: 'slow', contextTier: 'large', budgetPriority: 10,
      strengths: new Set(['code']),
    },
    {
      provider: 'sambanova', baseUrl: 'https://api.sambanova.ai/v1', envKey: 'FREE_SAMBANOVA_API_KEY',
      model: 'DeepSeek-V3-0324',
      maxContext: 131072, maxOutputTokens: 4096,
      supportsTools: true,
      qualityTier: 2, speedTier: 'fast', contextTier: 'xl', budgetPriority: 10,
      strengths: new Set(['code', 'instruction_following']),
    },
    // New SambaNova models for code route (verified via API)
    {
      provider: 'sambanova', baseUrl: 'https://api.sambanova.ai/v1', envKey: 'FREE_SAMBANOVA_API_KEY',
      model: 'DeepSeek-R1-0528',
      maxContext: 131072, maxOutputTokens: 4096,
      supportsTools: false,  // reasoning model, unreliable with tools
      noThink: false,
      qualityTier: 1, speedTier: 'slow', contextTier: 'xl', budgetPriority: 10,
      strengths: new Set(['code', 'instruction_following']),
    },
    {
      provider: 'groq', baseUrl: 'https://api.groq.com/openai/v1', envKey: 'FREE_GROQ_API_KEY',
      model: 'openai/gpt-oss-120b',
      maxContext: 131072, maxOutputTokens: 4096,
      supportsTools: true,
      qualityTier: 1, speedTier: 'fast', contextTier: 'xl', budgetPriority: 60,
      strengths: new Set(['code', 'chat', 'instruction_following', 'tool_use']),
    },
    // New Groq models for code route (all 131K context, verified via API)
    {
      provider: 'groq', baseUrl: 'https://api.groq.com/openai/v1', envKey: 'FREE_GROQ_API_KEY',
      model: 'llama-3.3-70b-versatile',
      maxContext: 131072, maxOutputTokens: 4096,
      supportsTools: true,
      qualityTier: 1, speedTier: 'fast', contextTier: 'xl', budgetPriority: 60,
      strengths: new Set(['code', 'chat', 'instruction_following', 'tool_use']),
    },
    {
      provider: 'groq', baseUrl: 'https://api.groq.com/openai/v1', envKey: 'FREE_GROQ_API_KEY',
      model: 'moonshotai/kimi-k2-instruct',
      maxContext: 131072, maxOutputTokens: 4096,
      supportsTools: true,
      qualityTier: 1, speedTier: 'medium', contextTier: 'xl', budgetPriority: 60,
      strengths: new Set(['code', 'instruction_following', 'long_context', 'tool_use']),
    },
    {
      provider: 'sambanova', baseUrl: 'https://api.sambanova.ai/v1', envKey: 'FREE_SAMBANOVA_API_KEY',
      model: 'DeepSeek-V3.1',
      maxContext: 131072, maxOutputTokens: 4096,
      supportsTools: true,
      qualityTier: 2, speedTier: 'fast', contextTier: 'xl', budgetPriority: 10,
      strengths: new Set(['code', 'instruction_following']),
    },
    // High-context fallbacks
    {
      provider: 'mistral', baseUrl: 'https://api.mistral.ai/v1', envKey: 'FREE_MISTRAL_API_KEY',
      model: 'mistral-small-latest',
      maxContext: 50000, maxOutputTokens: 4096,
      supportsTools: true,
      qualityTier: 2, speedTier: 'medium', contextTier: 'large', budgetPriority: 70,
      strengths: new Set(['chat', 'instruction_following', 'tool_use']),
    },
    {
      provider: 'github', baseUrl: 'https://models.inference.ai.azure.com', envKey: 'FREE_GITHUB_API_KEY',
      model: 'gpt-4.1',
      maxContext: 16000, maxOutputTokens: 8192,  // 413d at 26K — actual GitHub inference limit unknown, conservative until probed
      supportsTools: true,
      qualityTier: 1, speedTier: 'fast', contextTier: 'medium', budgetPriority: 80,
      strengths: new Set(['code', 'chat', 'long_context', 'instruction_following', 'tool_use']),
    },
    {
      provider: 'github', baseUrl: 'https://models.inference.ai.azure.com', envKey: 'FREE_GITHUB_API_KEY',
      model: 'gpt-4.1-mini',
      maxContext: 8192, maxOutputTokens: 8192,
      supportsTools: true,
      qualityTier: 2, speedTier: 'fast', contextTier: 'small', budgetPriority: 80,
      strengths: new Set(['chat', 'instruction_following', 'tool_use']),
    },
    {
      provider: 'cerebras', baseUrl: 'https://api.cerebras.ai/v1', envKey: 'FREE_CEREBRAS_API_KEY',
      model: 'llama3.1-8b',
      maxContext: 8192, maxOutputTokens: 8192,
      supportsTools: false,
      qualityTier: 4, speedTier: 'instant', contextTier: 'small', budgetPriority: 90,
      strengths: new Set(['chat']),
    },
    // Large-context fallbacks (Gemini and NIM — finite NIM credits, Gemini abundant)
    {
      provider: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', envKey: 'FREE_GEMINI_API_KEY',
      model: 'gemini-2.0-flash',
      maxContext: 1048576, maxOutputTokens: 8192,
      supportsTools: true,
      qualityTier: 2, speedTier: 'fast', contextTier: 'xl', budgetPriority: 75,
      strengths: new Set(['code', 'instruction_following', 'tool_use', 'long_context']),
    },
    // New Gemini models for code route (verified via API)
    {
      provider: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', envKey: 'FREE_GEMINI_API_KEY',
      model: 'gemini-2.5-flash',
      maxContext: 1048576, maxOutputTokens: 65536,
      supportsTools: true,
      qualityTier: 1, speedTier: 'fast', contextTier: 'xl', budgetPriority: 75,
      strengths: new Set(['code', 'chat', 'long_context', 'instruction_following', 'tool_use']),
    },
    {
      provider: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', envKey: 'FREE_GEMINI_API_KEY',
      model: 'gemini-2.0-flash-lite',
      maxContext: 1048576, maxOutputTokens: 8192,
      supportsTools: true,
      qualityTier: 3, speedTier: 'instant', contextTier: 'xl', budgetPriority: 75,
      strengths: new Set(['chat', 'instruction_following']),
    },
    {
      // NIM: finite one-time credit allotment (~1000 initial). Used last-resort for large context.
      provider: 'nim', baseUrl: 'https://integrate.api.nvidia.com/v1', envKey: 'FREE_NIM_API_KEY',
      model: 'moonshotai/kimi-k2-instruct',
      maxContext: 32768, maxOutputTokens: 4096,
      supportsTools: true,
      qualityTier: 1, speedTier: 'medium', contextTier: 'large', budgetPriority: 5,
      strengths: new Set(['code', 'instruction_following', 'long_context']),
    },
    {
      // NIM: Qwen3-235B with thinking disabled — massive context, finite credits
      provider: 'nim', baseUrl: 'https://integrate.api.nvidia.com/v1', envKey: 'FREE_NIM_API_KEY',
      model: 'qwen/qwen3-235b-a22b', noThink: true,
      maxContext: 163000, maxOutputTokens: 4096,
      supportsTools: false,  // thinking model, unreliable tool parsing
      qualityTier: 1, speedTier: 'slow', contextTier: 'xl', budgetPriority: 5,
      strengths: new Set(['code', 'long_context']),
    },
  ],
  triage: [
    // Fast cheap models for quick classification/extraction tasks
    {
      provider: 'cerebras', baseUrl: 'https://api.cerebras.ai/v1', envKey: 'FREE_CEREBRAS_API_KEY',
      model: 'llama3.1-8b',
      maxContext: 8192, maxOutputTokens: 1024,
      supportsTools: false,
      qualityTier: 4, speedTier: 'instant', contextTier: 'small', budgetPriority: 90,
      strengths: new Set(['chat']),
    },
    {
      provider: 'groq', baseUrl: 'https://api.groq.com/openai/v1', envKey: 'FREE_GROQ_API_KEY',
      model: 'meta-llama/llama-4-scout-17b-16e-instruct',
      maxContext: 131072, maxOutputTokens: 1024,
      supportsTools: false,
      qualityTier: 2, speedTier: 'fast', contextTier: 'xl', budgetPriority: 60,
      strengths: new Set(['chat', 'instruction_following']),
    },
    {
      provider: 'groq', baseUrl: 'https://api.groq.com/openai/v1', envKey: 'FREE_GROQ_API_KEY',
      model: 'llama-3.3-70b-versatile',
      maxContext: 131072, maxOutputTokens: 1024,
      supportsTools: false,
      qualityTier: 1, speedTier: 'fast', contextTier: 'xl', budgetPriority: 60,
      strengths: new Set(['chat', 'instruction_following']),
    },
    {
      provider: 'groq', baseUrl: 'https://api.groq.com/openai/v1', envKey: 'FREE_GROQ_API_KEY',
      model: 'openai/gpt-oss-20b',
      maxContext: 131072, maxOutputTokens: 1024,
      supportsTools: false,
      qualityTier: 3, speedTier: 'fast', contextTier: 'xl', budgetPriority: 60,
      strengths: new Set(['chat', 'code']),
    },
    {
      provider: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', envKey: 'FREE_GEMINI_API_KEY',
      model: 'gemini-2.0-flash-lite',
      maxContext: 1048576, maxOutputTokens: 1024,
      supportsTools: false,
      qualityTier: 3, speedTier: 'instant', contextTier: 'xl', budgetPriority: 75,
      strengths: new Set(['chat', 'instruction_following']),
    },
    {
      provider: 'github', baseUrl: 'https://models.inference.ai.azure.com', envKey: 'FREE_GITHUB_API_KEY',
      model: 'gpt-4.1-mini',
      maxContext: 8192, maxOutputTokens: 1024,
      supportsTools: false,
      qualityTier: 2, speedTier: 'fast', contextTier: 'small', budgetPriority: 80,
      strengths: new Set(['chat', 'instruction_following']),
    },
    {
      provider: 'mistral', baseUrl: 'https://api.mistral.ai/v1', envKey: 'FREE_MISTRAL_API_KEY',
      model: 'mistral-small-latest',
      maxContext: 50000, maxOutputTokens: 1024,
      supportsTools: false,
      qualityTier: 2, speedTier: 'medium', contextTier: 'large', budgetPriority: 70,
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
