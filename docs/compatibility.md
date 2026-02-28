# Nimbus IDE Compatibility

Nimbus exposes an OpenAI-compatible API at `http://localhost:7766/v1`. Any tool that supports custom OpenAI-compatible endpoints should work.

## Compatibility Matrix

| Platform | Status | Notes |
|----------|--------|-------|
| [Cursor](setup-cursor.md) | Supported | OpenAI-compatible provider in settings |
| [Continue.dev](setup-continue-dev.md) | Supported | `config.json` provider block |
| [OpenCode](setup-opencode.md) | Supported | `opencode.json` in project root |
| [Kilo Code](setup-kilo-code.md) | Supported | OpenAI-compatible in settings |
| [Cline](setup-cline.md) | Supported | OpenAI-compatible base URL |
| [Zed](setup-zed.md) | Supported | OpenAI-compatible in `settings.json` |
| Claude Code | Not compatible | Closed ecosystem, no custom endpoints |
| GitHub Copilot | Not compatible | Closed ecosystem, no custom endpoints |
| Windsurf | Needs testing | Likely compatible (OpenAI-compatible) |

## What Works

- **Multi-turn conversations** — Nimbus passes full conversation history to providers, preserving context across turns
- **Streaming responses** — Nimbus simulates SSE streaming (fetch-then-chunk) for IDEs that require it
- **Model routing** — Use `code` for coding tasks, `chat` for general conversation
- **Automatic failover** — If a provider hits rate limits or errors, Nimbus routes to the next available one
- **Context-aware provider selection** — Providers with small context windows (8K) are automatically skipped for long conversations

## Roadmap

- **Native SSE passthrough** — Nimbus uses a fetch-then-stream approach that is compatible with all IDEs. True end-to-end streaming passthrough is planned.
- **Function calling / tool use** — Fully proxied (tools and tool_choice forwarded to providers)
- **Image inputs** — Vision/multimodal messages are not forwarded
- **Embeddings** — Only chat completions are proxied

## Common Configuration

All supported IDEs use the same three values:

| Field    | Value                          |
|----------|--------------------------------|
| Base URL | `http://localhost:7766/v1`     |
| API Key  | Your Nimbus key (starts with `sk-fr-`) |
| Model    | `code` or `chat`               |

The API key is generated during Nimbus setup (`bun run start` on first run) and stored in `~/.free-router/config.json`.
