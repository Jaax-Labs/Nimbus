# Nimbus + Kilo Code

Set up Kilo Code (VS Code extension) to route AI requests through Nimbus.

## Prerequisites

- Nimbus running (`bun run start` or the compiled binary)
- At least one provider API key configured via the setup wizard

## Setup

1. Open VS Code with Kilo Code installed
2. Open Kilo Code Settings (gear icon in the Kilo Code panel)
3. Go to **Provider** > **OpenAI Compatible**
4. Configure:

| Field    | Value                          |
|----------|--------------------------------|
| Base URL | `http://localhost:7766/v1`     |
| API Key  | Your Nimbus key from setup wizard (starts with `sk-fr-`) |
| Model ID | `code`                         |

5. Save settings

## Recommended Models

- **`code`** — coding tasks (uses DeepSeek V3.2, Qwen 235B, GPT-OSS as fallbacks)
- **`chat`** — general chat (uses Llama 4 Scout, GPT-OSS as fallbacks)

## Verify

1. Open any file in VS Code
2. Use Kilo Code to ask a question about the code
3. Check Nimbus logs for the inbound request:
   ```
   [📥 INBOUND] Model: code | Task: code | Messages: N
   ```

## Notes

- Kilo Code sends full conversation history — Nimbus preserves all context
- The API key is your local Nimbus auth key, not a provider key
