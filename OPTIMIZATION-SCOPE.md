# Nimbus Code Simplifier — Optimization Scope Report

## Context
Full code-simplifier analysis of Nimbus (~2,500 LOC, 9 source files). The codebase is well-architected but has accumulated duplication in the profile registry, router logic, and header parsing. Below is every optimization area quantified with what changes, why it matters, and what we gain.

---

## 1. Token Estimation Bug — `router.ts:697`

**What:** Line 697 computes tool token overhead as `JSON.stringify(tools).length / 3.5`. But `estimateTokenCount()` at line 664 uses `/2` for the exact same purpose. The comment at line 662 explicitly says `/3.5` was underestimating by ~2x, which is why it was changed to `/2` there.

Line 697 was never updated.

**Why it matters:** This means `toolTokens` in the `RequestContext` (used by `scoreCandidate()` for the 40% context-overhead rejection at line 344) underestimates tool cost by ~43%. Models that should be rejected for tool overhead are getting through, and the scoring bonus for tool proficiency is miscalibrated.

**What we gain:** Correct tool-aware routing decisions. A 1-line fix.

**Files:** `src/router.ts:697` — change `/3.5` to `/2`

---

## 2. Rate-Limit Header Parsing → Table-Driven — `router.ts:175-264`

**What:** 90 lines of switch/case where every provider case does the same thing: read N specific header names, write them to N specific budget fields. 9 cases, each 5-12 lines of `budget.X = h(headers, 'header-name') ?? budget.X`.

**Why it matters:** Adding a new provider requires copy-pasting a case block and changing header names. Easy to make mistakes (e.g., Fireworks tracks `tokens-generated` not `tokens` — easy to overlook). The pattern is 100% mechanical — data, not logic.

**What we gain:** ~60 lines removed. A declarative `HEADER_MAP` config per provider, and a ~20-line generic loop. Adding a provider becomes adding 1 entry to the map, not a code block. Provider-specific quirks (SambaNova epoch timestamps, Groq reset-tokens parsing, Cohere trial headers) stay as post-processing hooks in the map.

**Files:** `src/router.ts:175-264`

---

## 3. Profile Registry Deduplication — `profiles.ts:84-544`

**What:** 460 lines defining 40+ ModelProfile objects across 3 task pools. Many models appear 2-3 times with identical fields. Concrete examples:

| Model | Pools | Fields that differ |
|-------|-------|--------------------|
| `cerebras/gpt-oss-120b` | chat (L87), code (L294) | identical — literally 0 fields differ |
| `groq/gpt-oss-120b` | chat (L107), code (L322) | maxOutputTokens (4096 vs 8192) |
| `groq/llama-3.3-70b-versatile` | chat (L114), code (L340), triage (L512) | maxOutputTokens, supportsTools, strengths |
| `github/gpt-4.1` | chat (L166), code (L357) | identical |
| `gemini/gemini-2.5-flash` | chat (L253), code (L366) | identical |
| `fireworks/kimi-k2` | chat (L200), code (L374) | identical |
| `fireworks/gpt-oss-120b` | chat (L210), code (L384) | identical |
| `sambanova/DeepSeek-R1-0528` | chat (L281), code (L347) | strengths only |

7 out of these 8 are either identical or differ by 1-2 fields.

**Why it matters:** When you update a model's maxContext, maxOutputTokens, or other capability field, you have to find and update every copy. Miss one and routing is silently wrong. This already happened once (Codestral context was 50K in some places and 256K in others per the comments).

**What we gain:** Define each unique model once in a base registry (~25 entries), then compose task pools by referencing the base + per-task overrides (maxOutputTokens, strengths, supportsTools). ~200 lines removed, and model updates become single-source-of-truth. The existing `ALL_MODEL_PROFILES_FLAT` dedup function at line 547 would become unnecessary.

**Files:** `src/profiles.ts:84-560`

---

## 4. Named Constants — `router.ts` (20+ magic numbers)

**What:** Scattered literals control routing behavior with no named binding:

| Value | Line | What it controls |
|-------|------|-----------------|
| `20` | 64 | Min system prompt length for session affinity |
| `500` | 67 | System prompt hash char limit |
| `0.4` / `0.40` | 344, 499 | Tool overhead rejection threshold |
| `2000` | 304 | "Long prompt" complexity threshold |
| `4` | 305 | "Deep conversation" turn threshold |
| `0.75, 0.5, 0.25` | 392-394 | Context headroom scoring tiers |
| `4` | 659 | Chars per token (prose) |
| `2` | 664 | Chars per token (JSON/tools) |
| `65000` | 735 | Budget staleness window (ms) |
| `90_000` | 825 | Max wait-before-retry (ms) |
| `600, 250` | 873 | Base stagger delays (code/chat) |
| `60, 25` | 874 | Score-gap stagger scaling |
| `400` | 879 | Reasoning model early-fire cap |
| `500` | 930 | Session affinity map prune threshold |
| `50` | 778 | Max session affinity bonus |
| `20` | 794 | Global affinity bonus |
| `0.04` | 777 | Session affinity turn decay rate |

**Why it matters:** Anyone tuning routing behavior has to search for bare numbers. No way to see all tunable knobs at a glance. Two people changing the same `0.4` in different places could diverge.

**What we gain:** A single `ROUTING_CONSTANTS` or `TUNING` object at the top of router.ts. All tuning knobs visible in one place. Zero lines saved (reorganization), but huge maintainability win for a config-heavy system.

**Files:** `src/router.ts` (top section)

---

## 5. Extract 3 Duplicated Helpers — `router.ts`

### 5a. `getBudgetHealthRatio(budget)`
**Locations:** Lines 377-385 (in `scoreCandidate`) and lines 769-775 (in `freeRoute`)
**What:** Identical 6-line block computing `Math.min(1.0, rpd%, tpd%, tpmMonth%)`.
**Gain:** Single function, 2 call sites. ~6 lines saved, one truth for health ratio logic.

### 5b. `isCooledDown(target, config, now)`
**Locations:** Lines 719-721 (hard filter) and lines 889-891 (stagger re-check)
**What:** Same 3-line pattern: read provider cooldown, read model cooldown, check `now < Math.max(...)`.
**Gain:** ~3 lines saved, eliminates divergence risk.

### 5c. `passesHardFilters(target, requiredTokens, maxTokens, config, budget, now)`
**Locations:** Lines 716-741 (main filter) and lines 810-814 (partial repeat for retry logic)
**What:** 25-line filter block that checks dead keys, cooldowns, context limits, output limits, budget exhaustion.
**Gain:** ~15 lines saved. The retry-path filter at line 810 currently only checks 2 of the 7 conditions — extracting ensures consistency.

---

## 6. Error Cooldown Decay — `router.ts:614-616`

**What:** Line 614-616 already clears the error count on success:
```typescript
if (providerErrorCounts.has(`${target.envKey}/${target.model}`)) {
  providerErrorCounts.delete(`${target.envKey}/${target.model}`);
}
```
But this only clears the *count* — the *cooldown timestamp* written to `config.cooldowns` at line 602 persists until it expires. If a model gets 3 strikes (2h cooldown), then gets fixed, it's still locked out for the remaining duration because the cooldown was already written.

**Why it matters:** Transient provider issues (deployment rollouts, temporary model errors) cause 2h lockouts that don't recover even when the model starts working again. The user has to manually reset or wait.

**What we gain:** On successful response, also clear the model's cooldown entry from config if one exists. ~3 lines added. Models recover from transient failures as soon as they work again.

**Files:** `src/router.ts:614-616` (add cooldown clearing)

---

## 7. Server Error Response Consistency — `server.ts`

**What:** Two different error shapes:
- `handleOpenAI` (L128, L144, L149, L173, L233): `{ error: { message: '...', type: '...' } }` (OpenAI spec)
- `handleRoute` (L260, L268, L274, L278, L286): `{ error: '...' }` (flat string)

**Why it matters:** Low impact — `/route` is an internal endpoint and its consumers already handle flat strings. But the inconsistency makes it easy to accidentally swap formats. An `errorResponse()` helper would prevent this.

**What we gain:** Extract `openAIError(status, message, type)` and `plainError(status, message)`. ~10 lines saved, consistent pattern. Low priority — cosmetic.

**Files:** `src/server.ts`

---

## Summary

| # | Change | Lines Saved | Risk | Priority | What You Get |
|---|--------|:-----------:|:----:|:--------:|-------------|
| 1 | Token estimation fix | 1 | None | **Critical** | Correct tool-overhead filtering in scoring |
| 2 | Header parsing table | ~60 | Low | High | Adding providers becomes config, not code |
| 3 | Profile dedup | ~200 | Medium | High | Single-source model definitions, no silent drift |
| 4 | Named constants | 0 | None | High | All routing knobs visible in one place |
| 5 | Extract 3 helpers | ~25 | Low | Medium | DRY, testable routing primitives |
| 6 | Error cooldown decay | +3 | Low | Medium | Models recover from transient failures |
| 7 | Server error factory | ~10 | None | Low | Consistent error shapes |

**Total: ~300 lines net reduction. Estimated effort: 2-3 hours.**
