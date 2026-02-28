# Nimbus ☁️
**The puffy little router that saves you money.**

[![CI](https://github.com/Jaax-Labs/nimbus-router/actions/workflows/ci.yml/badge.svg)](https://github.com/Jaax-Labs/nimbus-router/actions/workflows/ci.yml)
[![MIT License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Bun](https://img.shields.io/badge/runtime-Bun-black)](https://bun.sh)

<div align="center">
  <img src="assets/mascot.png" alt="Nimbus the Mascot" width="400"/>
  <br/>

  | ⚡ Turbo Mode | 💤 Sleepy Mode | 🛑 Quarantined |
  |:---:|:---:|:---:|
  | <img src="assets/turbo.png" width="150" alt="Speculative Routing"> | <img src="assets/sleepy.png" width="150" alt="Hit a 429 Rate Limit"> | <img src="assets/quarantined.png" width="150" alt="Key is 401/Dead"> |
  | **Speculating...** | **Rate Limited...** | **Dead Key...** |
</div>

Free API tiers from Groq, Cerebras, Mistral, SambaNova, and GitHub Models are incredible resources. But if you try to plug them directly into an IDE like Cursor or Continue.dev, you will constantly hit 429 rate limits, context window errors, and dead keys that shatter your workflow.

**Nimbus** fixes this. It is a lightweight, zero-dependency local proxy that runs on `localhost:7766`. You give it your free API keys, and Nimbus (our puffy little mascot) handles the rest—exposing a single, unified, OpenAI-compatible endpoint that aggressively arbitrates between providers to guarantee you get the fastest possible response—for free, forever.

No centralized proxy. No subscription fees. No global IP bans.

<div align="center">
  <img src="demo.gif" alt="Nimbus routing demo" width="700"/>
</div>

---

## 📦 Step 0: Install Bun (30 seconds)

Nimbus runs on [Bun](https://bun.sh) — a fast, modern JavaScript runtime. Install it first:

**Mac / Linux:**
```bash
curl -fsSL https://bun.sh/install | bash
```

**Windows (PowerShell):**
```powershell
powershell -c "irm bun.sh/install.ps1 | iex"
```

Restart your terminal after installing, then continue below.

---

## 💰 What You're Actually Getting (For Free)

Most developers pay $20/month for Cursor Pro and still hit limits. The big AI labs are quietly giving away free compute tiers — Nimbus collects all of them and puts them to work for you.

| Provider | Key Models | Context | Free Tier | Est. Monthly Value |
|:---|:---|:---:|:---|---:|
| **Cerebras** | GPT-OSS-120B | 131K | 1M tokens/day | ~$200/mo |
| **Groq** | Llama 3.3 70B, Kimi K2, Qwen3 | 131K | 1K–14K req/day | ~$150/mo |
| **Gemini** | 2.5 Flash (1M context!) | 1M | 1,500 req/day | ~$200/mo |
| **Fireworks** | Kimi K2, DeepSeek V3.2 | 262K | 60 RPM | ~$150/mo |
| **SambaNova** | DeepSeek V3 + R1-0528 | 131K | 30 RPM | ~$100/mo |
| **Mistral** | Codestral, devstral | 256K | Free tier | ~$75/mo |
| **GitHub** | GPT-4.1 | 8K | 150 req/day | ~$50/mo |
| **AI21** | Jamba 256K | 256K | Free tier | ~$30/mo |
| | | | **Total** | **~$955/mo** |

Nimbus races all of them against each other on every request and takes whichever responds first.

---

## 🧠 Under the Hood (Why it never goes down)
This isn't just a list of API endpoints. Nimbus is engineered for extreme fault tolerance:

- **Concurrent Speculative Execution**: Uses a jittered `Promise.any()` stagger. If Groq hangs, it fires a fallback to Cerebras while the first request is still pending. You always get the fastest successful response.
- **Micro-Mutex State Management**: When 20 concurrent requests hit a 429 Rate Limit at the exact same millisecond, Nimbus queues the cooldown states safely to disk (`~/.free-router/config.json`) without race conditions.
- **Auto-Quarantine**: If a provider key dies (401/403), Nimbus instantly quarantines it, routes the prompt to the next provider, and appends a warning to your IDE output so your code generation never fails.
- **Pre-Flight Context Estimation**: A zero-dependency heuristic tokenizer calculates your prompt size before sending. It won't waste time sending a 100k token codebase to an 8k context model.
- **IDE-Native SSE Streaming**: Fully implements the OpenAI Server-Sent Events (SSE) protocol so strict clients like Cursor don't time out or crash. Nimbus buffers the provider response and streams it back to your IDE — a deliberate design choice for stability across providers that don't natively support streaming on free tiers.
- **Model Aliasing**: Ask for `gpt-4o` or `claude-3.5-sonnet`. Nimbus silently intercepts the request and routes it to an equivalent free model (like DeepSeek V3 or Qwen3).
- **Session Affinity**: Nimbus tracks which provider is winning for your current coding session (via system prompt fingerprint) and routes subsequent turns to the same provider — preventing quality drops mid-conversation.

---

## 🚀 Quick Start

**Option 1: The One-Liner**
```bash
bunx github:Jaax-Labs/nimbus-router
```

**Option 2: Clone & Run**
```bash
git clone https://github.com/Jaax-Labs/nimbus-router.git
cd nimbus-router
bun install
bun start
```

Nimbus will immediately launch an interactive setup wizard to collect your free API keys. It walks you through each provider one at a time, opens the signup page for you, and saves each key automatically. The whole process takes about 10–20 minutes.

---

## ✅ Verify It's Working

After setup, before touching your IDE, confirm Nimbus is alive:

```bash
curl http://localhost:7766/health
```

You should see:
```json
{
  "status": "ok",
  "port": 7766,
  "auth": "1 key(s) configured",
  "timestamp": "2026-02-28T00:00:00.000Z"
}
```

If you see a connection error: Nimbus may not be running. Start it with `bun start`.

---

## 🔌 Connecting to Your IDE

Once Nimbus is running, point your IDE at it:

- **Base URL**: `http://localhost:7766/v1`
- **API Key**: The `sk-fr-...` key shown at the end of setup
- **Model**: `code`, `chat`, or `triage` (or leave it as `gpt-4o` — Nimbus aliases it automatically)

**Step-by-step guides for each IDE:**

| IDE | Setup Guide |
|:---|:---|
| Cursor | [docs/setup-cursor.md](docs/setup-cursor.md) |
| Continue.dev | [docs/setup-continue-dev.md](docs/setup-continue-dev.md) |
| OpenCode | [docs/setup-opencode.md](docs/setup-opencode.md) |
| Zed | [docs/setup-zed.md](docs/setup-zed.md) |
| Cline | [docs/setup-cline.md](docs/setup-cline.md) |
| Kilo Code | [docs/setup-kilo-code.md](docs/setup-kilo-code.md) |

---

## ➕ Adding More Providers

Skipped a provider during setup? Run:

```bash
bun add
```

This runs the wizard for only the providers you haven't configured yet. Existing keys are untouched.

---

## 🔄 Resetting Your Config

Need to swap all keys or start completely fresh? Run:

```bash
bun reset
```

This wipes your saved config and re-runs the full setup wizard.

---

## 👻 Running in the Background (Daemonizing)

You don't want to keep a terminal window open just to route your AI requests. Once Nimbus is running, background it:

**Mac / Linux:**
```bash
nohup bun start > nimbus.log 2>&1 &
```
*(To stop it later: `pkill -f "bun start"`)*

**Windows (PowerShell):**
```powershell
Start-Process bun -ArgumentList "start" -WindowStyle Hidden
```

---

## 🧪 Running the Stress Test

Want to see it dodge rate limits in real-time? Fire 20 heavy concurrent requests at the proxy:

```bash
bun test tests/sse.test.ts
bun run scripts/stress.ts
```

---

## ⚖️ Legal & ToS Disclaimer
Nimbus is a **Bring-Your-Own-Key (BYOK)** tool. It does not circumvent authentication, pool keys across users, or provide API access on its own. It is a local routing utility. You are solely responsible for ensuring that your usage complies with the Terms of Service of each respective API provider you configure.

---
Built for the developers who refuse to pay for compute.
