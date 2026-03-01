# Nimbus Launch Copy

All platform copy for the v1.0.0 launch. Do not commit this file to the public repo.

---

## Hacker News — Show HN

**Title:**
```
Show HN: Nimbus – local proxy that turns free AI tiers (~$1k/mo value) into one endpoint for your IDE
```

**Body:**
```
I wanted to try cursor, aider, opencode, kilo, cline etc but I wasn’t about to drop $$$ on separate subscriptions just to see which is better. So we decided to build a middleware layer that aggregates free-tier API sources into a single endpoint. One key to rule them all, zero dollars spent.

It's a zero-dependency local proxy (localhost:7766) that aggregates free API tiers from Groq, Cerebras, Gemini, Fireworks, SambaNova, Mistral, and a few others — then exposes a single OpenAI-compatible endpoint to any AI dev tool that can point at an OpenAI endpoint.

The combined free tiers are worth roughly ~$975/mo of compute. The main tricks:

- Concurrent speculative execution: fires requests to multiple providers simultaneously with a jittered stagger, returns whichever responds first
- Auto-quarantine: when a key dies (401), it's instantly isolated and the request reroutes without breaking your coding session
- Pre-flight context estimation: won't waste time sending a 100k codebase to an 8k-context model
- Session affinity: sticks to the winning provider mid-conversation so quality doesn't drop between turns
- Model aliasing: you can ask for "gpt-4o" or "claude-3.5-sonnet" — it silently routes to an equivalent free model

One-liner to try it:
bunx github:Jaax-Labs/nimbus-router

Works with Cursor, Continue.dev, Zed, Cline, Kilo Code, and OpenCode out of the box.

Feedback welcome — especially from anyone who's tried similar approaches and hit edge cases we haven't seen yet.
```

---

## Twitter / X — Launch Thread

**Tweet 1 (hook):**
```
I built a local proxy that gives you ~$1,000/mo of free AI compute for your coding IDE.

No subscription. No shared keys. No rate limit hell.

Here's how it works 🧵
```

**Tweet 2 (problem):**
```
The big AI labs (Groq, Cerebras, Gemini, Mistral...) are quietly giving away insane free tiers.

But plug them directly into Cursor and you get:
❌ 429s that break your flow
❌ Dead keys with no warning
❌ Context window crashes mid-session
```

**Tweet 3 (solution):**
```
Nimbus fixes this.

It runs on localhost:7766 and races all your free API keys against each other.

Every request goes to whoever responds first. If one provider 429s, the next one catches it automatically.
```

**Tweet 4 (the value table — screenshot this):**
```
What you're actually getting for free:

Cerebras  — 1M tokens/day   → ~$200/mo
Gemini    — 1,500 req/day   → ~$200/mo
Groq      — 14K req/day     → ~$150/mo
Fireworks — 60 RPM          → ~$150/mo
SambaNova — 30 RPM          → ~$100/mo
Mistral   — free tier       → ~$75/mo
+ 3 more

Total: ~$975/mo. Free. Forever.
```

**Tweet 5 (one-liner CTA):**
```
One-liner to run it:

bunx github:Jaax-Labs/nimbus-router

Works with Cursor, Continue.dev, Zed, Cline, and more.

⭐ github.com/Jaax-Labs/nimbus-router
```

---

## LinkedIn Post

```
My co-founder and I got tired of paying $20/month for Cursor Pro and still hitting rate limits.

So we built Nimbus — an open source local proxy that aggregates free API tiers from Groq, Cerebras, Gemini, Fireworks, SambaNova, Mistral, and more into a single endpoint for your coding IDE.

The combined free compute is worth roughly $975/month. Nimbus races all your keys against each other and returns whichever responds first. Dead keys get auto-quarantined. Rate limits get routed around. Your coding session never breaks.

It's our first open source project. One command to try it:

bunx github:Jaax-Labs/nimbus-router

Works with Cursor, Continue.dev, Zed, Cline, Kilo Code, and OpenCode.

Would love honest feedback from anyone in the AI dev tooling space. What are we missing? What breaks?

🔗 github.com/Jaax-Labs/nimbus-router

#OpenSource #AI #DeveloperTools #BuildInPublic
```

---

## Friend / Colleague DM (for first 10 stars)

```
Hey — I just open sourced my first project and could use a quick favor.

It's called Nimbus: a local proxy that combines free AI tiers from Groq, Cerebras, Gemini etc. into one endpoint so you never hit rate limits in Cursor again. Worth roughly $1k/mo of compute, completely free.

Would mean a lot if you starred it — takes 5 seconds:
https://github.com/Jaax-Labs/nimbus-router

And if you actually try it, I'd love your honest take.
```

---

## Reddit Posts

### r/LocalLLaMA

**Title:** `I combined Groq, Cerebras, Gemini and 6 other free tiers into a single local proxy — ~$975/mo of free compute for your IDE`

**Body:**
```
Built a zero-dependency local proxy called Nimbus that aggregates free API tiers from 9 providers:

- Cerebras: 1M tokens/day (~$200/mo value)
- Gemini 2.5 Flash: 1,500 req/day, 1M context (~$200/mo)
- Groq: up to 14K req/day (~$150/mo)
- Fireworks (Kimi K2, DeepSeek V3.2): 60 RPM
- SambaNova (DeepSeek V3 + R1): 30 RPM
- Mistral (Codestral, devstral): free tier
- Plus AI21, Cohere, GitHub Models

It runs on localhost:7766 and exposes a single OpenAI-compatible endpoint.

Main engineering bits: concurrent speculative execution (Promise.any() with jittered stagger), auto-quarantine for dead keys, pre-flight context estimation so it won't send a 100k codebase to an 8k-context model, session affinity so you don't get quality drops mid-conversation.

Works with Cursor, Continue.dev, Zed, Cline, Kilo Code, OpenCode.

One-liner: bunx github:Jaax-Labs/nimbus-router

Repo: github.com/Jaax-Labs/nimbus-router

Happy to answer questions about the routing logic, provider quirks, or anything else.
```

### r/cursor

**Title:** `I built a free router that stops 429 rate limits from breaking your Cursor flow`

**Body:**
```
Been running this internally for a few months and finally open sourced it.

Nimbus is a local proxy that aggregates free API keys from Groq, Cerebras, Gemini, and 6 other providers. When one hits a rate limit, it instantly routes to the next. Dead keys get quarantined automatically.

Setup takes about 15 minutes (wizard walks you through each provider), then you point Cursor at localhost:7766/v1 and forget about rate limits.

One-liner: bunx github:Jaax-Labs/nimbus-router
Full repo: github.com/Jaax-Labs/nimbus-router

Anyone else been doing something similar? Curious what edge cases you've hit.
```

---

## YC / Investor One-Liner

```
Nimbus is an open source local proxy that aggregates ~$1k/mo of free AI compute from 9 providers (Groq, Cerebras, Gemini, etc.) into a single OpenAI-compatible endpoint — eliminating rate limits for developers using AI coding tools.
```

## YC Application "What does your company do" (2-3 sentences)

```
Nimbus lets developers access ~$975/month of free AI compute by aggregating free tiers from providers like Groq, Cerebras, and Gemini into a single local proxy. It runs on localhost, requires no subscription, and exposes an OpenAI-compatible endpoint that any coding IDE can plug into. When one provider rate-limits, Nimbus automatically routes to the next one in under a millisecond — your coding session never breaks.
```
