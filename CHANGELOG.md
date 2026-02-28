# Changelog

All notable changes to Nimbus are documented here.

## [1.1.0] – 2026-02-28

### Added
- **Chat = Think, Code = Do routing philosophy**: chat tasks now unconditionally prefer reasoning models (+25 score), code tasks boost code-specialised models (+10) and tool proficiency (+5)
- **DeepSeek R1-0528 in chat pool**: SambaNova's reasoning model now available for chat tasks (was code-only)
- **Kimi K2 flagged as reasoning model**: all 4 K2 entries (Fireworks chat/code, Groq code) now correctly marked `isReasoningModel: true`

### Fixed
- **400-error cooldown scope**: cooldowns from 400 errors are now model-specific instead of provider-wide — one broken model no longer blocks sibling models on the same API key
- **`detectTask` heuristic**: removed stale `gemini-2.0` model name match (model retired)
- **Server doc header**: corrected stale task type names (`extract`/`analyze` → `code`/`chat`/`triage`)

### Removed
- Dead budget bootstrap entries for NIM, Together, and Hyperbolic (no active model profiles)
- NIM-specific rate limit header parser (provider removed)

### Changed
- Cleaner router logs: consolidated race/success output, removed redundant per-request model echo
- Speed scoring reduced for chat tasks so slow reasoning models aren't penalised

## [1.0.0] – 2026-02-28 — Public Launch

### Added
- **9 free provider integrations**: Groq, Cerebras, Gemini, Fireworks, SambaNova, Mistral, GitHub Models, AI21, Cohere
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
- Vision/multimodal inputs not forwarded
- Embeddings not supported (chat completions only)
