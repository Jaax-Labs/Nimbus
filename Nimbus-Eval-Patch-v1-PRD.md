# Nimbus Router — Evaluation Patch v1

**Product Requirements Document**

Author: Arjun | Date: March 2026 | Version: 1.0
Status: Draft | Classification: Internal

---

## 1. Problem Statement

Developers building AI-powered applications face a critical blind spot: they cannot compare how different free-tier LLM models handle their specific prompts without manually configuring and querying each provider individually. This leads to uninformed model selection, wasted development time, and suboptimal production deployments.

Nimbus Router currently operates as a passive proxy, routing requests to the fastest available free-tier provider. It makes routing decisions on behalf of the developer but provides no visibility into how alternative models would have responded. A developer using Nimbus today trusts the router's judgment without any mechanism to validate or challenge it.

**The cost of not solving this:** Developers either burn paid API credits (Claude, GPT-4) for testing during development, or they ship applications routed to models they've never actually evaluated against their specific use case. The "vibe coding" movement (Cursor, Replit Agent, Claude Code) is accelerating this problem — developers are spending $20–100/month in API credits just to test whether their code works.

---

## 2. Goals

### 2.1 User Goals

- **Prompt Visibility:** A developer can send a single prompt and see how every configured free-tier model responds, with performance metrics and structural quality checks, in under 30 seconds.
- **Informed Model Selection:** A developer can identify which 3–4 models best suit their use case before writing a single line of application code.
- **Zero-Cost Development Testing:** A developer can test their application logic against multiple free-tier models without consuming paid API credits.

### 2.2 Business Goals

- **Lifecycle Capture:** Nimbus becomes the tool developers use from experimentation through deployment, not just for production routing.
- **Differentiation:** No existing tool provides infrastructure-aware evaluation (real-world latency across hardware backends like Groq LPU, Cerebras WSE, SambaNova RDU) combined with free-tier arbitrage.
- **Retention:** The evaluate-then-deploy workflow creates stickiness — developers who eval with Nimbus deploy with Nimbus.

---

## 3. Non-Goals

| Non-Goal | Rationale |
|:---|:---|
| TTFT (Time to First Token) measurement | Requires refactoring `callProvider()` to support streaming reads from upstream providers. This touches the core proxy mode execution path and introduces new failure surfaces (partial streams, malformed SSE). Deferred to v2 to avoid destabilizing proxy mode. |
| LLM-as-a-Judge scoring | Consumes rate-limited free-tier resources for the judge call itself. Introduces position bias, verbosity bias, self-affinity bias, and stochasticity. Layer 1 hard filters provide deterministic quality signals without these drawbacks. Judge is a v2 feature. |
| Academic evaluation metrics (BERTScore, RAGAS, Faithfulness) | Would require Python dependencies (DeepEval, HuggingFace), breaking Nimbus's zero-dependency TypeScript architecture. Users needing these metrics can export eval logs to DeepEval. |
| Streaming eval results to client | v1 buffers all results and returns a complete markdown report. Live-rendering partial results adds WebSocket complexity for marginal UX benefit at this stage. |
| Automated routing table updates from eval results | The "self-healing router" concept (eval results automatically adjusting routing weights) is architecturally sound but premature. v1 focuses on giving developers data; v2 can act on it. |

---

## 4. User Stories

### 4.1 Eval Mode Stories

- **Prompt Evaluation:** As a developer building an AI application, I want to send a single prompt to all available free-tier models so that I can compare their responses side by side and select the best model for my use case.
- **Task-Aware Evaluation:** As a developer writing a coding assistant, I want the eval to automatically test against code-specialized models (not chat models) so that the comparison is relevant to my task.
- **Budget Awareness:** As a developer with limited daily API quotas, I want to see how many requests each provider has remaining before an eval run so that I don't accidentally exhaust my free-tier limits.
- **Quality Verification:** As a developer expecting JSON output from my prompt, I want the eval to automatically flag which models returned valid JSON and which didn't so that I can eliminate unreliable models quickly.
- **Consistency Check:** As a developer choosing a model for production, I want to see how consistently each model responds to the same prompt across multiple runs so that I can trust it won't behave erratically.

### 4.2 Proxy Mode Improvement Stories

- **Capacity Forecasting:** As a developer starting a coding session, I want to check how much free-tier capacity I have remaining across all providers so that I can plan my session without unexpected rate-limit interruptions.
- **Budget Confidence:** As a developer reviewing the `/health` endpoint, I want to see whether budget readings are measured from provider headers or estimated from hardcoded defaults so that I know how much to trust the numbers.

---

## 5. Requirements

### 5.1 Must-Have (P0)

> **Design Principle:** The eval patch must not modify, risk, or destabilize the existing proxy mode execution path. Eval is an additive feature with its own execution path that shares the filtering and scoring pipeline but diverges at the execution layer.

#### 5.1.1 Eval Execution Path (`evalRoute`)

A new `evalRoute()` function that shares the existing hard-filter and score-ranking pipeline from `freeRoute()` but replaces the `Promise.any()` race with `Promise.allSettled()`. This function collects all responses rather than discarding losers.

**Pool Selection Logic:** The eval path uses `detectTask()` to determine the appropriate model pool(s):

- **Coding prompts:** Evaluate against the `code` pool only.
- **Chatbot prompts:** Evaluate against both the `chat` pool and the `triage` pool, with results displayed in visually grouped sections (Deep Models vs. Fast Models).

**Stagger Strategy:** Eval mode uses fixed-interval batching (e.g., 3 models every 300ms) rather than the score-gap-weighted delays used in proxy mode. The existing stagger logic is optimized for minimizing wasted requests in a race; eval needs equal network conditions across all candidates for fair latency comparison.

**Acceptance Criteria:**

1. `evalRoute()` calls the same `passesHardFilters()` and `scoreCandidate()` functions as `freeRoute()`.
2. `evalRoute()` uses `Promise.allSettled()`, not `Promise.any()`.
3. `evalRoute()` uses fixed-interval stagger (configurable in `eval.json`), not score-gap stagger.
4. Proxy mode code (`freeRoute`, `callProvider`, speculative execution) is not modified.
5. A failed model (timeout, 429, error) appears in results with its error status, not silently omitted.

#### 5.1.2 Eval Endpoint and CLI

A new dedicated endpoint `POST /v1/eval/completions` that accepts the same OpenAI-compatible request schema as `/v1/chat/completions` but triggers the eval execution path. A `--eval` CLI flag enables the endpoint at startup (disabled by default to prevent accidental rate-limit consumption).

**Acceptance Criteria:**

1. `POST /v1/eval/completions` returns a structured response containing all model results.
2. The endpoint is only active when Nimbus is started with `--eval` or when `eval_settings.enabled` is true in `eval.json`.
3. The standard `/v1/chat/completions` endpoint continues to function identically regardless of eval mode.

#### 5.1.3 Markdown Output

The eval response includes a Markdown-formatted comparison table suitable for pasting into GitHub issues, Notion, or Slack. The table is organized by task pool grouping.

**Output Structure:**

- **Global Summary:** Total models evaluated, total time, winner by latency, prompt used.
- **Deep Models Section** (chat pool): Model name, provider, total latency, token count, structural check pass/fail, response snippet.
- **Fast Models Section** (triage pool, when applicable): Same columns, visually separated.

**Acceptance Criteria:**

1. Markdown renders correctly in VS Code preview, GitHub, and Notion.
2. Chat+triage evals display two grouped sections; code evals display a single section.
3. The report is saved as a `.md` file in the working directory.

#### 5.1.4 Layer 1 Hard Filters (Quality Assessment)

Deterministic, code-based quality checks that run against every model response with zero additional API calls.

**Built-in Checks (no configuration required):**

- **JSON Validity:** If the prompt requests JSON output, run `JSON.parse()` on the response. Pass/fail.
- **Code Syntax:** For code-oriented prompts, check matching braces, valid import statements, presence of function/class definitions.
- **Empty/Refusal Detection:** Flag responses that are empty, contain only whitespace, or match common refusal patterns ("As an AI language model...").

**User-Configurable Checks (via `eval.json`):**

- **contains:** Response must include a specified string or keyword.
- **max_tokens:** Response must not exceed a token count threshold.
- **regex:** Response must match a user-provided regular expression pattern.

**Acceptance Criteria:**

1. Hard filters are stateless — no accumulated state between eval runs.
2. Built-in checks run automatically without any `eval.json` configuration.
3. Each model's row in the markdown table includes a pass/fail column for structural checks.

#### 5.1.5 Pre-Flight Budget Check

Before firing eval requests, Nimbus reads the in-memory budget state for every provider that would be included and presents a cost preview to the developer.

**Display Format:**

- **Per-Provider Budget:** Remaining requests and tokens with confidence tags: `measured` (from live provider headers), `probed` (from probe-results.json), or `estimated` (from hardcoded bootstrap values).
- **Warnings:** Providers with fewer than 5 remaining daily requests are flagged. Non-renewable limits (Cohere trial) are explicitly called out.
- **Options:** Proceed with all models, skip expensive/low-budget providers, or select models manually.

**Acceptance Criteria:**

1. Pre-flight check displays before any eval API calls are made.
2. Each provider's budget shows a confidence source tag (measured/probed/estimated).
3. Developer can exclude specific providers from the eval run based on the pre-flight report.

#### 5.1.6 Separate Eval Configuration

Eval preferences are stored in a dedicated `eval.json` file (at `~/.free-router/eval.json`), separate from the volatile runtime `config.json` that stores API keys, dead keys, and cooldowns.

**Default `eval.json` Schema:**

- `concurrency_limit` (default: 3) — Models per batch in staggered execution.
- `stagger_ms` (default: 300) — Delay between batches in milliseconds.
- `timeout_per_model` (default: 10000) — Maximum wait per model before marking as timed out.
- `checks` — Array of user-defined hard filter rules.
- `output_dir` — Directory for saved markdown reports (defaults to current working directory).

**Acceptance Criteria:**

1. `eval.json` is never written to by the micro-mutex system that manages `config.json`.
2. If `eval.json` does not exist, Nimbus uses sensible defaults for all eval settings.
3. `eval.json` is human-readable and version-controllable.

---

### 5.2 Nice-to-Have (P1)

#### 5.2.1 Consistency Testing (Multi-Run Evaluation)

Run the same prompt N times per model (configurable, default: 3) and report consistency metrics. This answers the question: "Does this model give a reliable answer, or was the good result a fluke?"

- Report includes: pass rate across runs (e.g., "JSON valid: 2/3"), response variance (did the content change significantly between runs), and latency variance.
- Self-consistency check: diff responses from the same model across runs and flag high-variance models.

#### 5.2.2 Reference Comparison (Golden Answer)

Allow the developer to provide an expected output in the eval request. Compute character-level similarity (Levenshtein distance) and word overlap percentage against each model's response. No API call required — purely local string computation.

#### 5.2.3 Benchmark Suite Support

Support a `benchmarks.json` file containing 5–10 diverse test prompts (coding, logic, creative, summarization) that the eval engine iterates through automatically. Output is an aggregate report showing average scores per model across all benchmark prompts.

#### 5.2.4 Auto-Shortlisting

After an eval run, Nimbus offers to automatically configure a transient proxy endpoint that load-balances only the top N models (e.g., `nimbus --eval --top 3`). This eliminates the manual configuration step identified as a friction point in the developer workflow.

#### 5.2.5 Virtual Cost Display

Even though Nimbus uses free tiers, show what each eval prompt would have cost on paid providers (OpenAI, Anthropic). Helps developers quantify the value of using Nimbus and justify free-tier usage to their team.

---

### 5.3 Future Considerations (P2)

#### 5.3.1 TTFT Measurement

Requires a `callProviderStreaming()` variant that sets `stream: true` on outbound requests and reads SSE chunks to timestamp first-token arrival. This is the gold-standard latency metric for UX-sensitive applications. Deferred because it requires refactoring the core provider call path, which risks proxy mode stability.

**Design-forward requirement:** The v1 timing object must include a `null`-valued `ttft` field so that when streaming support lands, TTFT populates automatically without changing the output schema.

#### 5.3.2 LLM-as-a-Judge (Paid Key)

Support an optional paid API key (e.g., Claude Sonnet) dedicated to judging. The judge receives all model responses with a bias-aware rubric that randomizes presentation order (mitigating position bias), penalizes verbosity, and uses cross-family models to avoid self-affinity. Deferred because Layer 1 hard filters cover the most actionable quality signals for v1.

#### 5.3.3 Self-Healing Routing

Eval results automatically update routing weights in proxy mode. If a model consistently fails structural checks for a specific prompt pattern, the router deprioritizes it for similar future requests. This transforms Nimbus from a tool that reports data into one that acts on it.

#### 5.3.4 Eval History and Trend Tracking

Persist eval results in a local store (JSON or SQLite) so developers can see how their prompt has improved over iterations. Track metrics over time: "Version 3 of this prompt gets valid JSON from 7/9 models, up from 4/9 in version 1."

#### 5.3.5 Quantization and Context Window Warnings

Flag in the eval report when a provider is known to run models at reduced precision (4-bit, 8-bit) or has significantly smaller context windows than paid alternatives. This prevents developers from over-optimizing prompts for constrained free-tier environments that won't reflect production behavior.

---

## 6. Proxy Mode Improvements

The following improvements to existing proxy mode functionality were identified during the eval patch design process. They are independent of eval mode and should be implemented as separate work items.

### 6.1 Budget Confidence Tagging

Tag each field in the `ProviderBudget` interface with a source indicator: `measured` (from live rate-limit headers), `probed` (from probe-results.json), or `estimated` (from hardcoded bootstrap values). Surface these tags on the `/health` endpoint so developers know how much to trust each budget reading.

**Implementation:** Add a `budgetSource: Record<string, 'measured' | 'probed' | 'estimated'>` field to `ProviderBudget`. Set to `'estimated'` at bootstrap, `'probed'` after applying probe results, and `'measured'` after parsing live headers.

### 6.2 Capacity Forecasting on `/health`

Transform the `/health` endpoint from a raw data dump into an actionable capacity forecast. Instead of raw numbers, surface a human-readable summary:

> "You have approximately 45 minutes of normal routing capacity remaining before SambaNova and Cerebras daily limits are exhausted. After that, routing will fall back to Groq, Gemini, and GitHub only."

This helps developers plan their session duration and understand which providers are nearing exhaustion without interpreting raw RPD/TPD numbers themselves.

### 6.3 Ghost Request Documentation

The current speculative execution fires multiple providers via `Promise.any()`. Losing providers that complete before `raceController.abort()` still consume rate-limit quota — their responses are discarded but the provider counts the request. This is pre-existing technical debt that should be documented in code comments and the README so developers understand the true cost of speculative routing.

---

## 7. Technical Architecture

### 7.1 Architectural Principles

| Principle | Implementation |
|:---|:---|
| Zero New Dependencies | All eval logic is TypeScript-native. No tokenizer libraries (use character-ratio approximation), no Python subprocesses, no external frameworks. |
| Additive, Not Modifying | `evalRoute()` is a new function. `freeRoute()` and `callProvider()` are not modified. The eval endpoint is a new route in `server.ts` alongside existing routes. |
| Dynamic Module Loading | Eval logic (markdown formatters, hard filter engine, pre-flight checker) is loaded via dynamic `import()` only when the `--eval` flag is detected. Zero RAM overhead in proxy-only mode. |
| Functional Core | The routing logic (hard filter, scoring, candidate ranking) remains pure functions. Eval mode is a wrapper that calls these functions for all candidates instead of racing them. |

### 7.2 Execution Flow

1. Developer starts Nimbus with `--eval` flag: `bun start --eval`
2. Developer sends `POST /v1/eval/completions` with standard OpenAI request body.
3. Server detects `/eval/` path and routes to eval handler.
4. `detectTask()` classifies the prompt as `code`, `chat`, or `triage`.
5. Eval handler selects the appropriate pool(s) based on task type.
6. Pre-flight budget check runs. Developer sees cost preview and confirms.
7. `evalRoute()` applies hard filters and scoring to get the ranked candidate list.
8. Fixed-interval staggered batching fires candidates (3 per batch, 300ms gap).
9. `Promise.allSettled()` collects all results (successes and failures).
10. Layer 1 hard filters run against each successful response.
11. Results are formatted into grouped markdown table and returned.
12. Report is saved as `eval-[timestamp].md` in the configured output directory.

### 7.3 File Changes

| File | Change Type | Description |
|:---|:---|:---|
| `src/eval-engine.ts` | New | Core eval logic: `evalRoute()`, staggered batching, result collection. |
| `src/eval-filters.ts` | New | Layer 1 hard filter engine: JSON validation, regex, contains, refusal detection. |
| `src/eval-formatter.ts` | New | Markdown table generation with grouped sections. |
| `src/eval-preflight.ts` | New | Budget pre-flight check with confidence tagging. |
| `src/server.ts` | Modified | Add `/v1/eval/completions` endpoint and `--eval` flag detection. No changes to existing endpoint logic. |
| `src/router.ts` | Not Modified | Existing functions (`passesHardFilters`, `scoreCandidate`) are exported for eval use but not changed. |
| `src/config.ts` | Minor Addition | Add `readEvalConfig()` to load `eval.json`. Separate from existing config read/write. |

---

## 8. Target Developer Workflow

The eval patch enables a four-phase developer lifecycle that captures the user from experimentation through deployment.

| Phase | Developer Action | Nimbus Role |
|:---|:---|:---|
| 1. Iterate | Developer drafts a system prompt for their AI application (e.g., a water-reminder character). | **Eval Mode:** Runs the prompt against all relevant free-tier models. |
| 2. Evaluate | Developer reviews the markdown comparison table. Identifies which models pass structural checks, respond within acceptable latency, and produce quality output. | **Eval Output:** Grouped markdown report with hard filter pass/fail, latency, and token counts. |
| 3. Shortlist | Developer selects 3–4 models based on eval results. | **Proxy Mode:** Routes production traffic across shortlisted models only. |
| 4. Deploy | Developer tests their application against free-tier models, saving paid API credits for the final production deployment. | **Proxy Mode:** Load-balances across winners, tracks budget, handles failover. |

> **Key Insight:** This workflow transforms Nimbus from a "proxy" (technical infrastructure) into a "financial buffer" (business tool). Developers save $20–100/month in API credits during the development phase by evaluating and testing against free-tier models before committing to a paid provider for launch.

---

## 9. Known Risks and Mitigations

| Risk | Impact | Mitigation |
|:---|:---|:---|
| Quantization Gap | Free tiers often run models at lower precision (4-bit/8-bit). A prompt that works during eval may behave differently on a paid FP16 endpoint. | v1: Document this limitation clearly in eval output. P2: Add quantization warnings per provider. |
| Context Window Shrinkage | Free tiers have smaller context windows (4K–8K) vs. paid (128K+). Applications that work during simple testing may fail as conversation history grows. | Hard filter already excludes models with insufficient context. Eval report should display each model's context limit. |
| Prompt Over-Optimization | A prompt tuned for Llama-3-8b (common in free tiers) may perform worse on Claude Sonnet (likely production model). | Non-goal for v1. Future: support "shadow eval" that includes one paid model as a reference point. |
| Budget Exhaustion from Repeated Evals | A developer iterating rapidly could exhaust daily quotas across multiple providers. | Pre-flight budget check with provider-level warnings. Developer makes an informed choice before each run. |
| Eval Metrics Without TTFT | Total latency is less granular than TTFT for UX-sensitive applications. | Total latency is sufficient for model selection during development. TTFT is a v2 feature. Timing object reserves a null `ttft` field for forward compatibility. |

---

## 10. Success Metrics

### 10.1 Leading Indicators (Days to Weeks)

| Metric | Target | Measurement Method |
|:---|:---|:---|
| Eval endpoint adoption | 30% of active Nimbus users try `/v1/eval` within 14 days of release | Server logs: count unique IPs hitting `/v1/eval` vs. `/v1/chat` |
| Eval completion rate | >90% of eval runs return results for all non-excluded models | Eval engine logs: `allSettled` success ratio |
| Pre-flight opt-out rate | <20% of pre-flight checks result in the developer cancelling the eval | Pre-flight interaction logs |
| Hard filter utility | >50% of eval runs include at least one model that fails a structural check | Eval output analysis: pass/fail distribution |

### 10.2 Lagging Indicators (Weeks to Months)

| Metric | Target | Measurement Method |
|:---|:---|:---|
| Eval-to-proxy conversion | >40% of developers who run an eval subsequently use proxy mode within the same session | Session logs: eval endpoint followed by chat endpoint |
| GitHub stars growth | 15% increase in weekly star rate within 30 days of eval patch release | GitHub API |
| Community eval reports shared | >10 eval markdown reports shared in GitHub discussions or issues within 60 days | GitHub search / community monitoring |

---

## 11. Open Questions

### 11.1 Blocking (Must Answer Before Implementation)

| Question | Owner | Context |
|:---|:---|:---|
| Should the pre-flight budget check be interactive (CLI prompt) or informational (printed summary with a `--force` flag to skip)? | Engineering | Interactive is safer but adds friction for scripted/automated eval runs. |
| How should `eval.json` handle provider-specific check overrides (e.g., different regex for Groq vs. Cerebras)? | Engineering | Current design uses universal checks. Provider-specific rules add complexity but may be necessary for edge cases. |
| What is the maximum number of models to include in a single eval run? | Product | The code pool alone has ~15 models. Evaluating all 15 with staggered batching takes ~1.5 seconds of stagger delay plus response time. |

### 11.2 Non-Blocking (Can Resolve During Implementation)

| Question | Owner | Context |
|:---|:---|:---|
| Should eval results include the full model response or a truncated snippet? | Product | Full responses make the markdown report very long. Snippets lose context. Consider a summary + expandable detail approach. |
| Should the eval markdown report include a recommended model or just present data? | Product | Recommendation adds value but creates liability if the recommendation is wrong for the developer's specific use case. |
| When Nimbus is not started with `--eval`, should `/v1/eval` return a helpful error message explaining how to enable it? | Engineering | Better DX than a generic 404. |

---

## 12. Timeline Considerations

| Phase | Scope | Dependencies |
|:---|:---|:---|
| Phase 1: Core Eval Engine | `evalRoute()`, fixed-interval stagger, `Promise.allSettled()` collection, basic markdown output. Separate `eval.json` config. | Requires exporting `passesHardFilters()` and `scoreCandidate()` from `router.ts` (non-breaking change). |
| Phase 2: Hard Filters + Pre-Flight | Layer 1 filter engine, pre-flight budget check with confidence tags, grouped markdown output (Deep/Fast sections). | Depends on Phase 1 eval engine. Budget confidence tagging benefits proxy mode `/health` endpoint independently. |
| Phase 3: Proxy Improvements | Budget confidence tagging on `/health`, capacity forecasting, ghost request documentation. | Independent of eval phases. Can be developed in parallel. |
| Phase 4 (P1 Features) | Consistency testing, reference comparison, benchmark suite, auto-shortlisting. | Depends on Phase 1–2 being stable and validated by developer feedback. |

No hard deadlines. Phasing is driven by dependency ordering and risk management, not calendar dates. Phase 3 (proxy improvements) can proceed in parallel with Phases 1–2.
