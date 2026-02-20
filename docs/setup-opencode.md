# Nimbus + OpenCode

Set up OpenCode to route AI requests through Nimbus.

## Prerequisites

- Nimbus running (`bun run start` or the compiled binary)
- At least one provider API key configured via the setup wizard

## Setup

Create an `opencode.json` file in your project root:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "provider": {
    "nimbus": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "Nimbus",
      "options": {
        "baseURL": "http://localhost:7766/v1",
        "apiKey": "<your Nimbus key from setup wizard>"
      },
      "models": {
        "code": {
          "name": "Nimbus Code",
          "limit": { "context": 128000, "output": 8192 }
        },
        "chat": {
          "name": "Nimbus Chat",
          "limit": { "context": 128000, "output": 4096 }
        }
      }
    }
  },
  "model": "nimbus/code",
  "small_model": "nimbus/chat"
}
```

- `model` is used for primary tasks (coding, editing, chat)
- `small_model` is used for lightweight tasks (title generation, summaries)

Both models are also selectable at any time via the `/models` command inside OpenCode.

## Recommended Models

- **`nimbus/code`** — coding tasks (uses DeepSeek V3.2, Qwen 235B, GPT-OSS as fallbacks)
- **`nimbus/chat`** — general chat (uses Llama 4 Scout, GPT-OSS as fallbacks)

## Verify

1. Run `opencode` in your project directory
2. Send a test message
3. Check Nimbus logs for the inbound request

## Notes

- OpenCode sends multi-turn conversations — Nimbus preserves full context
- The `apiKey` is your local Nimbus auth key (starts with `sk-fr-`), not a provider key
- Context limits in the config should match the largest provider in the Nimbus route (128K for SambaNova/Groq)
