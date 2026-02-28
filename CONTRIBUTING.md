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

Providers live in `src/profiles.ts`. Each entry needs:

```ts
{
  id: 'your-provider',
  name: 'Provider Name',
  baseUrl: 'https://api.provider.com/v1',
  apiKeyEnv: 'PROVIDER_API_KEY',
  models: ['model-id'],
  contextWindow: 131072,
  taskTypes: ['code', 'chat'],
  rpmLimit: 30,
}
```

Add the provider to the setup wizard in `src/setup.ts` and the add wizard in `src/add.ts`.

## Submitting a PR

1. Fork the repo and create a branch off `main`
2. Make your change
3. Run `bun test` — all tests must pass
4. Open a PR with a clear description of what changed and why

## Questions?

Open an issue — we check them regularly.
