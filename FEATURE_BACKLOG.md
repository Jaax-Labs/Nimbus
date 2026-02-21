# Feature Backlog

Living document tracking future improvements for Nimbus.

## High Priority

_(none currently — ship what we have)_

## Medium Priority

### Real Streaming
Pipe upstream SSE directly to the client instead of fetch-then-chunk. Reduces TTFB from seconds to milliseconds for providers that support streaming (Groq, SambaNova, GitHub Models).

**Current behavior:** Nimbus fetches the complete response, then artificially chunks it into 25-character pieces with 10ms delays to simulate SSE.

**Target behavior:** Forward the provider's native SSE stream directly to the client. Fall back to fetch-then-chunk for providers that don't support streaming.

### Context Compression
Summarize older messages to fit within smaller context windows (8K providers like GitHub Models, HuggingFace). This would enable long conversations on all providers instead of skipping small-context providers entirely.

**Approach options:**
1. Sliding window — keep last N messages, summarize the rest
2. Token-budget compression — summarize until total fits within target context
3. Hybrid — keep system prompt + last 2 turns verbatim, summarize middle

Needs design discussion before implementation.

## Low Priority

### Provider Health Dashboard
Track success rates, latencies, and remaining credits per provider. Surface via a `/health` endpoint extension or separate `/dashboard` page.

**Metrics to track:** requests per provider, success/fail ratio, p50/p95 latency, rate limit hits, dead key detections.

### Proactive Key Validation
Check API keys on startup by sending a minimal request to each provider, instead of discovering dead keys at request time. Would improve first-request experience.

### Request Deduplication
Identical simultaneous prompts from multiple IDE tabs should share a single upstream call. Requires content-addressed request caching with short TTL (~5s).

### Ghost Promise Cleanup
Cancel in-flight provider requests after `Promise.any` resolves or the global timeout fires. Currently, slower providers continue running to completion even after a faster provider already returned. Would reduce unnecessary API usage.
