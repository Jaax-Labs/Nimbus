# Changelog

All notable changes to Nimbus are documented here.

## [1.0.0] – 2026-02-28 — Public Launch

### Added
- **9 free provider integrations**: Groq, Cerebras, Gemini, Fireworks, SambaNova, Mistral, GitHub Models, AI21, Cloudflare
- **Concurrent speculative execution**: jittered `Promise.any()` stagger across providers — always returns the fastest successful response
- **Interactive setup wizard**: walks through each provider one at a time, opens signup page, saves keys automatically
- **Quality-first routing**: complexity scoring escalates hard tasks to stronger models
- **Session affinity**: routes subsequent turns to the winning provider for the current session
- **Pre-flight context estimation**: heuristic tokenizer skips models whose context window is too small
- **Auto-quarantine**: dead keys (401/403) are instantly isolated and flagged in IDE output
- **Micro-mutex state management**: race-condition-safe cooldown state written to disk
- **Model aliasing**: requests for `gpt-4o`, `claude-3.5-sonnet` etc. are silently routed to equivalent free models
- **IDE-native SSE streaming**: OpenAI-compatible Server-Sent Events for Cursor, Continue.dev, Zed, Cline, Kilo Code, OpenCode
- **`bun add`**: wizard to configure skipped providers without re-running full setup
- **`bun reset`**: wipes config and re-runs setup wizard
- **`/health` endpoint**: quick liveness check
- **Stress test script**: fires 20 concurrent heavy requests to demonstrate rate limit evasion

### Known Limitations
- Streaming uses fetch-then-chunk (compatible with all IDEs). Native SSE passthrough planned.
- Function calling / tool use not currently proxied
- Vision/multimodal inputs not forwarded
- Embeddings not supported (chat completions only)
