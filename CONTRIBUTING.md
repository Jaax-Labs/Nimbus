# Contributing to Nimbus

Thanks for wanting to help make free AI compute more accessible. Contributions of all sizes are welcome.

## What we need most

- **New provider integrations** — If a provider has a free tier and an OpenAI-compatible API, it can be added to `src/profiles.ts`
- **Bug fixes** — Routing edge cases, rate limit handling, SSE compatibility issues
- **IDE guides** — A setup doc for any AI coding tool not already in `/docs`
- **Windows testing** — Most contributors are on Mac/Linux; Windows edge cases are underreported

## Getting started

```bash
git clone https://github.com/Jaax-Labs/nimbus-router.git
cd nimbus-router
bun install
bun start        # runs the server
bun test         # runs the test suite
```

## Adding a provider

Providers are registered in `src/profiles.ts` inside the `ALL_MODEL_PROFILES` object, which has three pools: `chat`, `code`, and `triage`. Add your provider's model(s) to whichever pool(s) it suits — most providers appear in all three.

Each entry must match the `ModelProfile` interface:

```ts
// Add to ALL_MODEL_PROFILES.chat, .code, and/or .triage
{
  provider: 'your-provider',
  baseUrl: 'https://api.provider.com/v1',
  envKey: 'FREE_YOURPROVIDER_API_KEY',
  model: 'model-name',                    // single model string, not an array
  maxContext: 131072,
  maxOutputTokens: 4096,
  supportsTools: true,
  qualityTier: 2,          // 1 = best, 4 = worst
  speedTier: 'fast',       // 'instant' | 'fast' | 'medium' | 'slow'
  contextTier: 'xl',       // 'small' (<10k) | 'medium' (<32k) | 'large' (<100k) | 'xl' (100k+)
  strengths: new Set(['code', 'chat']),
}
```

Then add the env key and signup flow to the setup wizard in `src/setup.ts` and `src/add.ts`.

## Submitting a PR

1. Fork the repo and create a branch off `main`
2. Make your change
3. Run `bun test` — all tests must pass
4. Open a PR with a clear description of what changed and why

## Questions?

Open an issue — we check them regularly.
