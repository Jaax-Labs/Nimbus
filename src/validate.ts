/**
 * validate.ts — Real API key validation against provider endpoints.
 *
 * Self-contained: no imports from router.ts or profiles.ts to avoid circular deps.
 * Uses the cheapest model per provider with max_tokens: 1 and 8s timeout.
 */

export interface ValidationResult {
  ok: boolean;
  latencyMs: number;
  error?: string;
  httpStatus?: number;
}

const VALIDATION_TARGETS: Record<string, { model: string; baseUrl: string }> = {
  FREE_CEREBRAS_API_KEY:   { model: 'llama3.1-8b',                              baseUrl: 'https://api.cerebras.ai/v1' },
  FREE_GROQ_API_KEY:       { model: 'llama-3.1-8b-instant',                     baseUrl: 'https://api.groq.com/openai/v1' },
  FREE_GEMINI_API_KEY:     { model: 'gemini-2.5-flash-lite',                    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai' },
  FREE_FIREWORKS_API_KEY:  { model: 'accounts/fireworks/models/gpt-oss-120b',   baseUrl: 'https://api.fireworks.ai/inference/v1' },
  FREE_SAMBANOVA_API_KEY:  { model: 'Meta-Llama-3.3-70B-Instruct',             baseUrl: 'https://api.sambanova.ai/v1' },
  FREE_MISTRAL_API_KEY:    { model: 'mistral-small-latest',                     baseUrl: 'https://api.mistral.ai/v1' },
  FREE_GITHUB_API_KEY:     { model: 'gpt-4.1-mini',                            baseUrl: 'https://models.inference.ai.azure.com' },
  FREE_AI21_API_KEY:       { model: 'jamba-mini-2-2026-01',                     baseUrl: 'https://api.ai21.com/studio/v1' },
};

export async function validateProviderKey(
  envKey: string,
  apiKey: string,
): Promise<ValidationResult> {
  const target = VALIDATION_TARGETS[envKey];
  if (!target) {
    return { ok: false, latencyMs: 0, error: `Unknown provider: ${envKey}` };
  }

  const start = Date.now();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);

  try {
    const res = await fetch(`${target.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: target.model,
        messages: [{ role: 'user', content: 'hi' }],
        max_tokens: 1,
      }),
      signal: controller.signal,
    });

    const latencyMs = Date.now() - start;

    // 429 = rate limited, but proves auth works
    if (res.status === 429) {
      return { ok: true, latencyMs, httpStatus: 429 };
    }

    // 401/403 = invalid or expired key
    if (res.status === 401 || res.status === 403) {
      return { ok: false, latencyMs, error: 'Invalid or expired key', httpStatus: res.status };
    }

    // 200 = success
    if (res.ok) {
      return { ok: true, latencyMs, httpStatus: res.status };
    }

    // Other errors
    return { ok: false, latencyMs, error: `HTTP ${res.status}`, httpStatus: res.status };
  } catch (err) {
    const latencyMs = Date.now() - start;
    if (err instanceof DOMException && err.name === 'AbortError') {
      return { ok: false, latencyMs, error: 'Timed out (8s)' };
    }
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, latencyMs, error: message };
  } finally {
    clearTimeout(timeout);
  }
}
