# Nimbus + Continue.dev

Set up Continue.dev (VS Code / JetBrains extension) to route AI requests through Nimbus.

## Prerequisites

- Nimbus running (`bun run start` or the compiled binary)
- At least one provider API key configured via the setup wizard

## Setup

Edit `~/.continue/config.json` and add a Nimbus model entry:

```json
{
  "models": [
    {
      "title": "Nimbus Code",
      "provider": "openai",
      "model": "code",
      "apiBase": "http://localhost:7766/v1",
      "apiKey": "<your Nimbus key from setup wizard>"
    }
  ]
}
```

You can add multiple entries for different tasks:

```json
{
  "models": [
    {
      "title": "Nimbus Code",
      "provider": "openai",
      "model": "code",
      "apiBase": "http://localhost:7766/v1",
      "apiKey": "<your Nimbus key>"
    },
    {
      "title": "Nimbus Chat",
      "provider": "openai",
      "model": "chat",
      "apiBase": "http://localhost:7766/v1",
      "apiKey": "<your Nimbus key>"
    }
  ]
}
```

## Recommended Models

- **`code`** — coding tasks (uses DeepSeek V3.2, Qwen 235B, GPT-OSS as fallbacks)
- **`chat`** — general chat (uses Llama 4 Scout, GPT-OSS as fallbacks)

## Verify

1. Open VS Code with Continue.dev installed
2. Open the Continue sidebar panel
3. Select "Nimbus Code" from the model dropdown
4. Send a test message
5. Check Nimbus logs for the inbound request

## Notes

- Continue.dev sends full conversation history — Nimbus preserves all context
- The `apiKey` is your local Nimbus auth key (starts with `sk-fr-`), not a provider key
