# Nimbus + Zed

Set up Zed editor to route AI requests through Nimbus.

## Prerequisites

- Nimbus running (`bun run start` or the compiled binary)
- At least one provider API key configured via the setup wizard

## Setup

Edit `~/.config/zed/settings.json` and add the Nimbus configuration:

```json
{
  "language_models": {
    "openai": {
      "api_url": "http://localhost:7766/v1",
      "api_key": "<your Nimbus key from setup wizard>",
      "available_models": [
        {
          "name": "code",
          "display_name": "Nimbus Code",
          "max_tokens": 128000
        },
        {
          "name": "chat",
          "display_name": "Nimbus Chat",
          "max_tokens": 128000
        }
      ]
    }
  }
}
```

## Recommended Models

- **`code`** (Nimbus Code) — coding tasks (uses DeepSeek V3.2, Qwen 235B, GPT-OSS as fallbacks)
- **`chat`** (Nimbus Chat) — general chat (uses Llama 4 Scout, GPT-OSS as fallbacks)

## Verify

1. Open Zed
2. Open the Assistant panel (`Cmd+?` / `Ctrl+?`)
3. Select "Nimbus Code" from the model dropdown
4. Send a test message
5. Check Nimbus logs for the inbound request

## Notes

- Zed sends full conversation history — Nimbus preserves all context
- The `api_key` is your local Nimbus auth key (starts with `sk-fr-`), not a provider key
- `max_tokens` should match the largest provider context window in the Nimbus route
