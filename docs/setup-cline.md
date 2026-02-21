# Nimbus + Cline

Set up Cline (VS Code extension) to route AI requests through Nimbus.

## Prerequisites

- Nimbus running (`bun run start` or the compiled binary)
- At least one provider API key configured via the setup wizard

## Setup

1. Open VS Code with Cline installed
2. Open Cline Settings (gear icon in the Cline panel)
3. Go to **API Provider** > **OpenAI Compatible**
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
2. Use Cline to ask a coding question
3. Check Nimbus logs for the inbound request:
   ```
   [📥 INBOUND] Model: code | Task: code | Messages: N
   ```

## Notes

- Cline sends multi-turn conversations — Nimbus preserves full context
- The API key is your local Nimbus auth key, not a provider key
- Cline's agentic features (file editing, terminal commands) work through Nimbus
