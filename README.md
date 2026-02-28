# Nimbus ☁️
**The puffy little router that saves you money.**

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

## 🧠 Under the Hood (Why it never goes down)
This isn't just a list of API endpoints. Nimbus is engineered for extreme fault tolerance:

- **Concurrent Speculative Execution**: Uses a jittered `Promise.any()` stagger. If Groq hangs, it fires a fallback to Cerebras while the first request is still pending. You always get the fastest successful response.
- **Micro-Mutex State Management**: When 20 concurrent requests hit a 429 Rate Limit at the exact same millisecond, Nimbus queues the cooldown states safely to disk (`~/.free-router/config.json`) without race conditions.
- **Auto-Quarantine**: If a provider key dies (401/403), Nimbus instantly quarantines it, routes the prompt to the next provider, and appends a warning to your IDE output so your code generation never fails.
- **Pre-Flight Context Estimation**: A zero-dependency heuristic tokenizer calculates your prompt size before sending. It won't waste time sending a 100k token codebase to an 8k context model.
- **IDE-Native SSE Streaming**: Fully implements the OpenAI Server-Sent Events (SSE) protocol so strict clients like Cursor don't time out or crash. Nimbus buffers the provider response and streams it back to your IDE — this is a deliberate design choice for stability across providers that don't natively support streaming on free tiers.
- **Model Aliasing**: Ask for `gpt-4o` or `claude-3.5-sonnet`. Nimbus silently intercepts the request and routes it to an equivalent free model (like DeepSeek V3 or Qwen3).
- **Session Affinity**: Nimbus tracks which provider is winning for your current coding session (via system prompt fingerprint) and routes subsequent turns to the same provider — preventing quality drops mid-conversation.

## 🔑 Why So Many API Keys?

Each free-tier provider has aggressive rate limits, tiny token-per-minute (TPM) quotas, and occasional outages. A single provider will fail you within minutes of real coding. Nimbus uses multiple keys so it can:

1. **Race providers against each other** — fires speculative requests in parallel and takes whichever responds first
2. **Route around failures instantly** — if SambaNova is rate-limited, Groq or Mistral is already mid-flight
3. **Match the right model to the task** — code tasks use quality-first models (DeepSeek V3.2, Codestral), chat tasks use speed-first models (Scout, Cerebras GPT-OSS-120B)

More keys = more runway. You can skip any provider during setup — Nimbus will route around it — but the more you add, the harder it is for rate limits to take you down.

## 🚀 Quick Start

Nimbus is designed for zero-friction setup. Choose your preferred way to run it:

**Option 1: The One-Liner (Requires Bun)**
If you already have Bun installed, you don't even need to clone the repo. Just run:
```bash
bunx github:Jaax-Labs/nimbus-router
```

**Option 2: Standalone Binary (No dependencies required)**
Don't have Node, Python, or Bun? No problem.
1. Go to the [Releases page](https://github.com/Jaax-Labs/nimbus-router/releases) and download the executable for your OS (`nimbus-mac`, `nimbus-linux`, or `nimbus.exe`).
2. Open your terminal and run it: `./nimbus-mac`

**Option 3: Clone & Run (For the hackers)**
```bash
git clone https://github.com/Jaax-Labs/nimbus-router.git
cd nimbus-router
bun install
bun start
```

Whichever option you choose, Nimbus will immediately launch an interactive setup wizard to help you grab your free API keys and connect your IDE.

## 🔄 Resetting Your Config

Need to swap out API keys, add a new provider, or start fresh? Run:

```bash
bun reset
```

This wipes your saved config and re-runs the setup wizard. If Nimbus is already running, it resets in-place via the server — no restart needed. If the server isn't running, it runs the wizard locally and you can `bun start` afterward.

## 👻 Running in the Background (Daemonizing)

You don't want to keep a terminal window open just to route your AI requests. Once you finish the setup wizard, kill the app (`Ctrl+C`) and run it in the background silently.

**Mac / Linux:**
Use `nohup` to run the binary detached from your terminal. It will stay running even if you close the window.

```bash
nohup ./nimbus-mac > router.log 2>&1 &
```

*(To stop it later, run: `pkill -f nimbus`)*

**Windows:**
Open PowerShell and use `Start-Process` to run it silently in the background without a console window.

```powershell
Start-Process -FilePath ".\nimbus.exe" -WindowStyle Hidden
```

*(To stop it later, open Task Manager and end the `nimbus.exe` process)*

## 🔌 Connecting to Your IDE
Once Nimbus is running on your machine, configuring your favorite AI dev tool is trivial.

**For Cursor / OpenCode / Continue.dev:**

- **Base URL**: `http://localhost:7766/v1`
- **API Key**: Use the custom router key generated by the wizard (e.g., `sk-fr-...`)
- **Model**: You can specify `code`, `triage`, or `chat`. (Alternatively, leave it as `gpt-4o` or `claude`—Nimbus will alias it automatically).

## 🧪 Running the Stress Test
Want to see it dodge rate limits in real-time? Run the included stress test to fire 20 heavy concurrent requests at the proxy:

```bash
bun test tests/sse.test.ts
bun run scripts/stress.ts
```

## ⚖️ Legal & ToS Disclaimer
Nimbus is a **Bring-Your-Own-Key (BYOK)** tool. It does not circumvent authentication, pool keys across users, or provide API access on its own. It is a local routing utility. You are solely responsible for ensuring that your usage complies with the Terms of Service of each respective API provider you configure.

---
Built for the developers who refuse to pay for compute.
