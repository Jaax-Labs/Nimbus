# FreeRouter — Delta Analysis

**Date:** 2026-02-20
**Scope:** Current codebase → Edge-distributed, agentically-provisioned CLI
**Purpose:** Homework reading. Comprehensive gap analysis across every meaningful dimension.

---

## Table of Contents

1. [Current State Summary](#1-current-state-summary)
2. [Target State Summary](#2-target-state-summary)
3. [Dimension 1: Architecture](#3-dimension-1-architecture)
4. [Dimension 2: Identity & Key Lifecycle](#4-dimension-2-identity--key-lifecycle)
5. [Dimension 3: Operational Security](#5-dimension-3-operational-security)
6. [Dimension 4: Fingerprinting & Detection Surface](#6-dimension-4-fingerprinting--detection-surface)
7. [Dimension 5: Legal & Ethical Framing](#7-dimension-5-legal--ethical-framing)
8. [Dimension 6: Resilience & Failure Modes](#8-dimension-6-resilience--failure-modes)
9. [Dimension 7: Distribution & Packaging](#9-dimension-7-distribution--packaging)
10. [Dimension 8: Provider Ecosystem Dynamics](#10-dimension-8-provider-ecosystem-dynamics)
11. [Open Questions for Next Session](#11-open-questions-for-next-session)

---

## 1. Current State Summary

The codebase is **4 files, ~500 lines total**:

| File | Purpose | Lines |
|------|---------|-------|
| `src/router.ts` | Core routing engine — provider registry, cooldown logic, staggered `Promise.any()` execution, token estimation | 273 |
| `src/server.ts` | HTTP server — OpenAI-compatible endpoint, raw `/route` endpoint, health check, auth via `ROUTER_API_KEYS` | 180 |
| `scripts/keygen.ts` | Manual key generator for router auth (`sk-fr-*`) — prints the key, user copy-pastes into `.env` | 30 |
| `.env.example` | Documents 6 providers, their free-tier limits, and where to sign up | 35 |

**What it does well:**
- Capability-first routing with real benchmark data backing the model ordering
- Staggered speculative execution (`Promise.any()` with 800ms staggers)
- Pre-flight context estimation to avoid sending oversized prompts
- In-process cooldown tracking on 429s
- OpenAI-compatible API surface (drop-in for Cursor, Kilo Code, Continue.dev)
- Zero external dependencies (runs on Bun alone)

**What it does NOT do:**
- No automated provider account signup
- No automated key provisioning
- No key rotation (manual `.env` editing only)
- No key health monitoring (only 429 cooldowns, no proactive validation)
- No per-provider key pooling
- No fingerprint diversification
- No persistent state (all cooldowns lost on restart)
- No CLI interface (server-only)
- No update mechanism for the provider registry when free tiers change

---

## 2. Target State Summary

FreeRouter becomes a **CLI-first tool** that:
1. A user installs (`npm i -g free-router` or `bun add -g free-router`)
2. Runs `free-router setup` → a browser agent opens each provider's signup page
3. The user watches, provides OTPs/email verification as needed
4. The agent captures the resulting API keys and writes them to local config
5. `free-router start` runs the existing routing server with those keys
6. Periodically, `free-router rotate` or an automated job refreshes keys nearing expiry

Each user owns their own accounts. FreeRouter is a setup wizard + routing runtime.

---

## 3. Dimension 1: Architecture

### Current
```
[Client] → HTTP → [server.ts] → [router.ts] → [Provider APIs]
                       ↑
               .env (manual keys)
```
Single monolith. Server and router are tightly coupled. Keys are static environment variables loaded once at startup (`server.ts` line 36-38). No way to reload keys without restarting the process.

### Target
```
[CLI] → [Setup Agent] → [Browser] → [Provider Signup Pages]
  ↓                                         ↓
[Local Config Store]  ←  API keys captured here
  ↓
[Router Runtime] → [Provider APIs]
  ↓
[Key Health Monitor] → [Rotation Scheduler]
```

### Delta Items

| # | Gap | Current | Needed | Effort |
|---|-----|---------|--------|--------|
| A1 | **CLI entry point** | None — only `bun src/server.ts` | CLI with subcommands: `setup`, `start`, `status`, `rotate` | Medium |
| A2 | **Config store** | `.env` file, loaded once at startup | Persistent local store (e.g. `~/.free-router/config.json`) that the runtime watches for changes. Must support hot-reload of keys without dropping in-flight requests | Medium |
| A3 | **Browser agent integration** | None | Agent that can drive a browser to navigate signup flows. Must be user-supervised (not headless/invisible) — the user sees what's happening and provides consent/verification | High |
| A4 | **Key hot-reload** | `validKeys` is a `Set` created once from `process.env.ROUTER_API_KEYS` at import time (server.ts:36). Provider keys read via `process.env[target.envKey]` on every request (router.ts:116) — but `.env` is only loaded once by Bun at startup | Router needs to watch the config store and refresh its key map without restart. Provider keys in `router.ts` need to come from the config store, not `process.env` | Medium |
| A5 | **Separation of concerns** | `router.ts` conflates the provider registry (static data), routing logic (runtime), and key access (env lookup) all in one file | Split into: registry (provider definitions), keystore (key CRUD + health), router (routing logic), server (HTTP), CLI (setup/commands) | Medium |

### Key Architectural Decision
The browser agent is the highest-risk, highest-effort component. The rest is plumbing. The question is whether to build a bespoke agent or integrate with an existing agentic browser framework (e.g. browser-use, Stagehand, or even hooking into an MCP-capable agent that can drive a browser).

---

## 4. Dimension 2: Identity & Key Lifecycle

### Current
Keys are **static secrets with no lifecycle**:
- Created: user signs up manually, copy-pastes key into `.env`
- Validated: never (first failure is at request time, router.ts:117)
- Rotated: never
- Expired: unknown (no tracking)
- Revoked: undetected until a request fails

The `keygen.ts` script only generates router auth keys (`sk-fr-*`), not provider keys.

### Target
Each provider key needs a full lifecycle:

```
Provisioned → Validated → Active → Monitoring → Near-expiry → Rotated → Decommissioned
```

### Delta Items

| # | Gap | Detail |
|---|-----|--------|
| K1 | **Provisioning** | Agentic signup flow per provider. Each has different UX: Groq needs email+verification, NIM needs NVIDIA account, GitHub needs PAT generation, etc. Each flow is a separate "recipe" the agent must know |
| K2 | **Validation** | On startup or after provisioning, call a lightweight endpoint per provider to verify the key works. Currently no such check exists — a dead key silently wastes a stagger slot and 800ms before failing over |
| K3 | **Health monitoring** | Track per-key metrics: success rate, average latency, last 429 time, total requests served. Currently only binary cooldown (on/off, 60s). No historical data |
| K4 | **Expiry tracking** | Some providers' keys expire (NIM credits deplete monthly, GitHub PATs have configurable expiry). No tracking exists. The router should know *before* a key dies |
| K5 | **Rotation** | When a key is near-expiry or degraded, automatically provision a replacement via the browser agent, validate it, swap it into the active set, and decommission the old one — all without downtime |
| K6 | **Multi-key per provider** | Currently 1 key per provider. Even without multi-accounting, some providers allow multiple API keys on the same account (e.g., HuggingFace tokens, GitHub PATs). Rotating between these is fully within ToS |
| K7 | **Secure storage** | Keys are in plaintext in `.env`, which is `.gitignore`'d but still flat-file. The edge CLI should use OS keychain (macOS Keychain, Linux secret-service) or at minimum encrypted-at-rest local storage |

### Critical Observation
K6 is the **low-hanging fruit that sidesteps the entire grey area**. Many providers let you create multiple API keys under one account. You don't need multiple accounts — you need multiple keys. Rotating between them is standard security practice, not abuse. This is the clean path to automated key rotation.

---

## 5. Dimension 3: Operational Security

### Current Vulnerabilities

| # | Issue | Location | Risk |
|---|-------|----------|------|
| S1 | **API keys in `.env` plaintext** | `.env` line 1-8 | If the machine is compromised or the file is accidentally committed, all provider keys leak simultaneously |
| S2 | **No key scoping** | `ROUTER_API_KEYS` grants full access to all task types | A leaked router key gives unrestricted access to all providers |
| S3 | **Hardcoded User-Agent** | router.ts:140 `'User-Agent': 'nanoclaw/1.0'` | Every request from every FreeRouter instance worldwide is trivially identifiable and correlatable |
| S4 | **No request logging** | Neither server.ts nor router.ts log which provider served which request | If a key is compromised and used externally, there's no audit trail to detect anomalous usage patterns |
| S5 | **Cooldown state is ephemeral** | Cooldowns live in a `Map` in memory (router.ts:91) | A restart resets all cooldowns, causing immediate re-429 storms on providers that were rate-limited |
| S6 | **No key in `.env` is scoped to least privilege** | All keys are full-access API keys | Some providers support read-only tokens, rate-limited tokens, or tokens scoped to specific models. None of this is leveraged |
| S7 | **`.env` contains live keys and is in the repo working tree** | `.env` exists alongside code | While gitignored, it's one `git add -f .env` or one misconfigured CI pipeline away from exposure. This is the actual `.env` — with real keys |

### Delta for Edge Model

In the edge model, S1-S7 become *more* critical, not less. You're shipping a tool to users' machines. If the key storage isn't secure, you're creating a distributed attack surface. Every user's machine becomes a node holding provider credentials.

The OS keychain path (K7) directly addresses S1 and S7. S3 is trivially fixable (generate random or browser-mimicking User-Agent per instance). S5 needs persistent state.

---

## 6. Dimension 4: Fingerprinting & Detection Surface

This is the dimension where your counterarguments were strongest, and where the deltas are most actionable.

### Current Fingerprint Profile

Every FreeRouter instance currently looks **identical** to providers:

| Signal | Current Value | Detectable? |
|--------|--------------|-------------|
| User-Agent | `nanoclaw/1.0` | Trivially. One regex and every FreeRouter user is flagged |
| Request pattern | triage→fast JSON, extract→structured, analyze→long reasoning | Moderate. Distinctive shapes per task type |
| Timing signature | 800ms stagger between concurrent requests (router.ts:224) | Low. But consistent stagger intervals are a fingerprint |
| IP correlation | All requests from the same IP per user | N/A for edge (each user = different IP ✓) |
| Model access pattern | Always the same models in the same priority order per task | Moderate. Hitting Scout-17B → 8B → HF 8B in rapid succession is distinctive |

### Delta Items

| # | Gap | Fix | Impact |
|---|-----|-----|--------|
| F1 | **User-Agent** | Generate a per-instance random browser-like UA string on first run, persist it in config | High — eliminates the single most obvious correlation signal |
| F2 | **Stagger jitter** | Add random jitter to the 800ms stagger (e.g., 600-1200ms uniform random) | Low — but removes the metronomic timing pattern |
| F3 | **Model ordering shuffle** | For models with similar benchmark scores, randomize their order per-request instead of static priority | Medium — makes cross-user correlation harder |
| F4 | **Request header diversity** | Vary `Accept`, `Accept-Language`, `Accept-Encoding` headers. Currently only sends `Content-Type` and `Authorization` | Medium — bare API requests look different from browser/SDK requests |
| F5 | **Referrer/Origin diversity** | Some providers check `Origin` or `Referer` headers. Currently not sent — which is itself a fingerprint (most SDKs and browsers send these) | Low |

### The Agent Distinction (Your Point 1)

You raised that an AI agent operating a browser is not legally or technically identical to a Playwright script. This is correct and worth expanding:

- **Playwright**: deterministic, scriptable, runs headless, identifiable via `navigator.webdriver`, browser fingerprint signals, missing human-like mouse movement. Providers' bot-detection stacks (Cloudflare Turnstile, DataDome) are specifically trained to catch this.
- **AI agent driving a real browser**: non-deterministic, human-like navigation timing, uses a real browser session (not headless), has real mouse events, can solve CAPTCHAs through visual reasoning, is functionally indistinguishable from a human using a screen reader or accessibility tool.

The legal distinction is genuinely novel and untested. The closest analogy is **screen readers and accessibility tools** — which are explicitly protected under the ADA and equivalent laws. An AI agent operating on behalf of a user, under their supervision, in their browser session, is closer to an accessibility tool than a scraping bot. No court has ruled on this yet.

**Delta:** The setup agent should operate in the user's **visible, non-headless browser** with the user watching and intervening for verification steps. This maximizes both the legal defensibility ("the user was present and consenting") and the anti-detection posture (real browser, real human verification).

---

## 7. Dimension 5: Legal & Ethical Framing

### Current Framing
README.md positions FreeRouter as:
> "Local OpenRouter alternative. Routes AI tasks to the best available free LLM provider."

This is accurate but legally unprotected. It doesn't establish the user's relationship to the provider accounts.

### Target Framing (for the Edge Model)

The framing needs to clearly establish:
1. **Each user creates and owns their own accounts** — FreeRouter does not hold or manage accounts on behalf of users
2. **FreeRouter assists with account setup** — like a password manager or onboarding assistant
3. **Users are individually responsible** for compliance with each provider's ToS
4. **FreeRouter routes requests within each user's individual free-tier quotas** — no pooling, no aggregation across users

### Delta Items

| # | Gap | Detail |
|---|-----|--------|
| L1 | **No license or ToS for FreeRouter itself** | No `LICENSE` file, no Terms of Service. If distributed as a CLI, it needs both |
| L2 | **No user consent flow** | The CLI should clearly state what it's doing during setup ("I'm going to open console.groq.com in your browser and help you create an account. You'll need to verify your email.") and get explicit consent before each provider |
| L3 | **No disclaimer about provider ToS** | FreeRouter should display a notice: "This tool helps you set up and use free-tier AI APIs. You are responsible for complying with each provider's terms of service." |
| L4 | **README links to provider signups** | Good — this establishes that the tool directs users to legitimate signup flows, not circumvention |
| L5 | **No data processing information** | If the CLI stores keys locally, it should tell the user where and how. Transparency builds the "legitimate tool" argument |

### The Core Legal Question

The edge model shifts the legal calculus fundamentally:

| Model | Who holds accounts? | Who routes requests? | Legal exposure for FreeRouter operator |
|-------|-------------------|---------------------|---------------------------------------|
| **Current (server)** | You | You | Full — you're operating a service that arbitrages provider APIs |
| **Edge (CLI)** | Each user | Each user, locally | Minimal — you distribute a tool, users operate it themselves |

This is the BitTorrent/Napster shift you identified. The tool-maker liability question is well-established:
- If the tool has **substantial non-infringing uses** (Sony v. Universal), you're protected
- If the tool is **designed primarily to circumvent** (DMCA anti-circumvention), you're not

FreeRouter's non-infringing use is clear: a user legitimately using their own free-tier API keys with a smart routing layer. That's not circumvention — it's convenience.

---

## 8. Dimension 6: Resilience & Failure Modes

### Current Failure Modes

| Failure | Current Behavior | Severity |
|---------|-----------------|----------|
| All providers 429'd | Throws `"All providers failed"` error | Total outage |
| Single key revoked | Fails on every request to that provider until `.env` manually edited and server restarted | Degrades permanently |
| Provider API changes | Hard failure, requires code update | Total outage for that provider |
| `.env` deleted | All provider calls throw `Missing env var` | Total outage |
| Process crash | All cooldown state lost, restart may cause 429 storm | Cascading failure |
| Stagger timeout | All promises rejected if all providers are slow | Partial outage |

### Delta for Edge Model

| # | Gap | Detail |
|---|-----|--------|
| R1 | **Persistent cooldown state** | Write cooldowns to disk (or SQLite). Survive restarts without re-triggering 429s |
| R2 | **Key health probe on startup** | Before accepting requests, validate each key with a minimal API call. Remove dead keys from the active pool immediately |
| R3 | **Automatic degradation notice** | If available capacity drops below a threshold (e.g., <2 healthy providers), notify the user via CLI/notification that rotation is needed |
| R4 | **Provider API schema drift** | Providers change their API without notice. Need a test suite that validates each provider's response format periodically. Currently zero tests in the repo |
| R5 | **Graceful rotation switchover** | When rotating a key, the old key must remain active until the new key is validated. No "gap" where zero keys work for a provider |
| R6 | **Offline mode** | If all providers are down, the CLI should clearly communicate this rather than hanging or throwing cryptic errors |

---

## 9. Dimension 7: Distribution & Packaging

### Current
Runs via `bun run start`. Requires Bun, requires manual `.env` setup, requires the user to know what they're doing.

### Target
Ships as an installable CLI that a non-technical user could set up.

### Delta Items

| # | Gap | Detail |
|---|-----|--------|
| D1 | **No CLI framework** | Need argument parsing, subcommands, help text, colored output. Libraries: `commander`, `yargs`, or Bun-native `process.argv` parsing |
| D2 | **No binary distribution** | Bun supports `bun build --compile` to produce standalone binaries. This eliminates the "install Bun" prerequisite |
| D3 | **No update mechanism** | When providers change free-tier limits, add new models, or deprecate old ones, the provider registry (currently hardcoded in `router.ts:45-87`) needs updating. Options: auto-update from a remote registry, or `free-router update` command |
| D4 | **No cross-platform support** | Current code is Bun-specific. Some APIs (like `Bun.serve()`) don't work in Node. Decision needed: Bun-only, or Node-compatible? |
| D5 | **No telemetry or crash reporting** | If the tool breaks in the wild, you'll have no signal. Consider opt-in anonymous usage stats (which task types are used, which providers succeed/fail, no PII) |
| D6 | **No npm package** | Not published. Needs `package.json` metadata, a build step, and a publish workflow |

---

## 10. Dimension 8: Provider Ecosystem Dynamics

This is the strategic dimension. Even if every technical delta above is closed, the system operates on **borrowed ground**.

### Provider Response Predictions

| Provider | Current Free Tier | Likely Response to Mass Edge Usage | Timeline |
|----------|------------------|------------------------------------|----------|
| **Groq** | 14,400 req/day | Most exposed. Likely to add credit card requirement or tighten limits first | 3-6 months |
| **HuggingFace** | 2.8M req/day (Cerebras-routed) | Very generous, unlikely to restrict quickly. Infrastructure cost is borne by Cerebras | 12+ months |
| **NVIDIA NIM** | ~1000 credits/month | Credit-based, self-limiting. May reduce free credits | 6-12 months |
| **SambaNova** | ~unlimited | Most vulnerable to abuse. "Unlimited" free tier is a growth-stage bet that will get pulled | 3-6 months |
| **Mistral** | 60 req/min | Already stringent limits. Unlikely to change much | Stable |
| **GitHub Models** | Free with GitHub | Tied to GitHub account, which has real identity. Most defensible provider relationship | Stable |

### Delta Items

| # | Gap | Detail |
|---|-----|--------|
| P1 | **No provider change tracking** | When a provider changes its free tier, limits, or models, FreeRouter has no mechanism to detect or adapt. Needs either manual monitoring or automated probing |
| P2 | **No new provider onboarding** | Adding a provider requires editing `router.ts`, adding a new entry to the registry, and updating `.env.example`. Should be pluggable — a provider "driver" pattern where each provider is a module with signup recipe + API adapter |
| P3 | **No cost-of-exit awareness** | If Groq (the dominant provider for triage + extract + analyze) drops its free tier, the system loses its best provider for ALL task types simultaneously. Concentration risk is high |
| P4 | **No provider discovery** | New free-tier AI APIs launch regularly (Together.ai free tier, Cerebras direct, Fireworks free tier, etc.). The system should make it easy to add them |

### The Provider Driver Pattern

Each provider becomes a self-contained module:

```
providers/
  groq/
    signup.ts     ← browser agent recipe for Groq account creation
    adapter.ts    ← API call formatting, response parsing
    config.ts     ← models, limits, context windows
  nvidia-nim/
    signup.ts
    adapter.ts
    config.ts
  ...
```

This is the single largest architectural change and the one that makes the edge vision viable at scale. Currently, all provider knowledge is hardcoded in the `ROUTES` constant (router.ts:45-87). That's fine for 6 providers but doesn't scale.

---

## 11. Open Questions for Next Session

These are the decisions that shape everything downstream. No implementation should start until these are resolved.

### Strategic
1. **Who is the user?** Developers who know what API keys are, or non-technical people who just want free AI? This determines UX complexity, error messaging, and how much the agent does autonomously vs. asks for help.

2. **Revenue model?** If FreeRouter stays free and open-source, what's the long-term motivation for maintaining provider recipes as they break? If there's a paid tier, what does it look like without re-centralizing?

3. **Scale ambition?** The legal, detection, and provider-response dynamics are *radically* different at 100 users vs. 10,000 vs. 100,000. What's the target?

### Technical
4. **Browser agent stack?** Build bespoke, integrate with browser-use/Stagehand, or leverage an MCP-capable agent? Each has different capability/complexity tradeoffs.

5. **Bun-only or Node-compatible?** Bun gives you `Bun.serve()`, compiled binaries, and native `.env` loading. Node gives you broader ecosystem compatibility. Hard to serve both without a framework.

6. **Provider registry: local or remote?** If the registry is hardcoded (current), users need to update FreeRouter when providers change. If it's fetched from a remote source, you've re-introduced a central dependency — and a point of control/failure.

7. **Key rotation: within-account or cross-account?** Rotating multiple keys on one account (K6) is clean and defensible. Creating new accounts is the grey area. These should probably be separate features with separate opt-in consent.

### Legal
8. **Open-source license?** MIT (permissive, anyone can use it however) vs. AGPL (forces derivatives to share source) vs. BSL (source-available with use restrictions). The choice signals intent.

9. **Does FreeRouter need a privacy policy?** If it stores API keys locally, probably yes — even for a CLI tool. GDPR considers API keys linked to accounts as personal data.

10. **Should setup transcripts be kept?** If the browser agent records what it did during signup (screenshots, actions taken), that's both an audit trail (good for the user) and evidence (potentially bad if scrutinized). Policy decision needed.

---

## Summary: The Five Highest-Impact Deltas

If you were to prioritize ruthlessly, these five gaps, closed in order, would get you from current state to a viable edge-distributed FreeRouter:

| Priority | Delta | Why First |
|----------|-------|-----------|
| 🔴 **1** | **Config store + key hot-reload** (A2, A4) | Everything else depends on keys being manageable outside of `.env` |
| 🔴 **2** | **Provider driver pattern** (P2) | Signup recipes, API adapters, and config must be per-provider modules before the agent can target them |
| 🟡 **3** | **CLI entry point** (A1, D1) | `setup`, `start`, `status`, `rotate` subcommands — the user interface for everything |
| 🟡 **4** | **Fingerprint diversification** (F1-F4) | Especially User-Agent. This is 5 minutes of work with outsized impact |
| 🟢 **5** | **Browser agent integration** (A3) | The headline feature, but it requires 1-4 to exist first |

Everything else — secure storage, telemetry, binary distribution, legal docs — is important but comes after the core loop works.

---

*End of analysis. Read this, mark it up, bring questions. Next session we decide on the strategic questions and start building.*
