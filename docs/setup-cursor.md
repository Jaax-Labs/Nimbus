# Nimbus + Cursor

Set up Cursor to route AI requests through Nimbus.

## Prerequisites

- Nimbus running (`bun run start` or the compiled binary)
- At least one provider API key configured via the setup wizard

## Setup

1. Open Cursor Settings (`Cmd+,` / `Ctrl+,`)
2. Go to **Models** > **OpenAI API**
3. Configure:

| Field    | Value                          |
|----------|--------------------------------|
| Base URL | `http://localhost:7766/v1`     |
| API Key  | Your Nimbus key from setup wizard (starts with `sk-fr-`) |
| Model    | `code`                         |

4. Click **Save** / **Verify**

## Recommended Models

- **`code`** — coding tasks (uses DeepSeek V3.2, Qwen 235B, GPT-OSS as fallbacks)
- **`chat`** — general chat (uses Llama 4 Scout, GPT-OSS as fallbacks)

## Verify

1. Open any file in Cursor
2. Press `Cmd+K` / `Ctrl+K` and ask a question
3. Check Nimbus logs — you should see:
   ```
   [📥 INBOUND] Model: code | Task: code | Messages: N
   [⚡ Turbo] Firing speculative request to sambanova/deepseek-ai/DeepSeek-V3.2...
   [☁️  Nimbus] Success: sambanova/deepseek-ai/DeepSeek-V3.2
   ```

## Notes

- Cursor sends multi-turn conversations — Nimbus preserves full context
- If a provider hits rate limits, Nimbus automatically routes to the next available one
- The API key is your local Nimbus auth key, not a provider key
