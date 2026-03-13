# Nimbus + Cursor

Set up Cursor to route AI requests through Nimbus.

## Prerequisites

- Nimbus running (`bun run start` or the compiled binary)
- At least one provider API key configured via the setup wizard

## Setup (step by step)

1. Open Cursor Settings: press **Cmd+,** (Mac) or **Ctrl+,** (Windows/Linux)
2. Click **Models** in the left sidebar
3. Scroll down to the **API Keys** section
4. Find **"OpenAI API Key"** — paste your Nimbus auth key into that field
   - Your key starts with `sk-fr-` and was shown during setup
   - If you lost it, run `cat ~/.free-router/config.json` and copy the `ROUTER_AUTH_KEY` value
5. Right below it, find **"Override OpenAI Base URL"**
   - Toggle it **ON** (green)
   - Replace the URL in the field with: `http://localhost:7766/v1`
6. Scroll back up to the **"Add or search model"** bar at the top of the page
   - Type `code` and press Enter to add it
7. Make sure the **code** model toggle is switched **ON**
8. Leave Anthropic, Google, and Azure API key fields empty — Nimbus handles all providers

## Recommended Models

Add these model names in the "Add or search model" bar:

- **`code`** — coding tasks (routes to DeepSeek V3.2, Qwen 235B, GPT-OSS, etc.)
- **`chat`** — general chat (routes to Llama 4 Scout, GPT-OSS, etc.)
- **`triage`** — fast/cheap tasks like autocomplete (routes to fastest available model)

## Verify

1. Open any file in Cursor
2. Press `Cmd+K` / `Ctrl+K` and ask a question
3. Check Nimbus logs in your terminal — you should see:
   ```
   [📥 INBOUND] Task: code | Messages: N
   [⚡ Turbo] Firing speculative request to sambanova/deepseek-ai/DeepSeek-V3.2...
   [☁️  Nimbus] Success: sambanova/deepseek-ai/DeepSeek-V3.2
   ```

## Notes

- Cursor sends multi-turn conversations — Nimbus preserves full context
- If a provider hits rate limits, Nimbus automatically routes to the next available one
- The API key is your local Nimbus auth key, not a provider key
