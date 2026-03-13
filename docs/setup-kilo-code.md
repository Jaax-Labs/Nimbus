# Nimbus + Kilo Code

Set up Kilo Code (VS Code extension) to route AI requests through Nimbus.

## Prerequisites

- Nimbus running (`bun run start` or the compiled binary)
- At least one provider API key configured via the setup wizard

## Setup (step by step)

1. Open VS Code with Kilo Code installed
2. Click the **Kilo Code icon** in the left sidebar to open the panel
3. Click the **gear icon** (top-right of the Kilo Code panel) to open settings
4. In the **"Provider"** dropdown, select **OpenAI Compatible**
5. Fill in these three fields:

| Field    | Value                          |
|----------|--------------------------------|
| Base URL | `http://localhost:7766/v1`     |
| API Key  | Your full Nimbus key (starts with `sk-fr-`) |
| Model ID | `code`                         |

   - If you lost your key, run `cat ~/.free-router/config.json` and copy the `ROUTER_AUTH_KEY` value

6. Click **Save** at the bottom of the settings panel
7. Close settings — Kilo Code is now routing through Nimbus

## Recommended Models

- **`code`** — coding tasks (routes to DeepSeek V3.2, Qwen 235B, GPT-OSS, etc.)
- **`chat`** — general chat (routes to Llama 4 Scout, GPT-OSS, etc.)

## Verify

1. Open any file in VS Code
2. Use Kilo Code to ask a question about the code
3. Check Nimbus logs for the inbound request:
   ```
   [📥 INBOUND] Task: code | Messages: N
   ```

## Notes

- Kilo Code sends full conversation history — Nimbus preserves all context
- The API key is your local Nimbus auth key, not a provider key
