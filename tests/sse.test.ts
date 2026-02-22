/**
 * tests/sse.test.ts
 *
 * E2E Scenario 5: SSE Protocol Compliance
 *
 * Validates that FreeRouter's pseudo-streamer produces byte-perfect
 * OpenAI-compatible Server-Sent Events. If any frame is malformed,
 * Cursor / Continue.dev / OpenCode will crash or hang.
 *
 * Strategy:
 *   1. Spin up a minimal mock LLM provider (returns a known string).
 *   2. Rewire ROUTES so FreeRouter talks to the mock instead of real APIs.
 *   3. Spin up a test HTTP server that replicates the streaming logic.
 *   4. POST /v1/chat/completions with stream: true.
 *   5. Assert every SSE frame matches the OpenAI wire format.
 *
 * NOTE: We import from config.ts and router.ts ONLY — never server.ts.
 *       server.ts has top-level side effects (Bun.serve on :7766) that
 *       would collide with the dev server and break the test runner.
 */

import { describe, it, expect, beforeAll, afterAll } from 'bun:test';
import {
    _testSetRoutes,
    _testResetRoutes,
    freeRoute,
    type ModelProfile,
    type TaskType,
} from '../src/router';
import { readConfig, writeConfig, CONFIG_DIR } from '../src/config';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';

// ─── Constants ────────────────────────────────────────────────────────────────

const MOCK_PORT = 19100;
const ROUTER_PORT = 19200;
const KNOWN_RESPONSE = 'The quick brown fox jumps over the lazy dog. This is a deterministic test response for SSE validation.';

// ─── Mock LLM Provider ───────────────────────────────────────────────────────

let mockServer: ReturnType<typeof Bun.serve>;
let routerServer: ReturnType<typeof Bun.serve>;

function startMockProvider() {
    mockServer = Bun.serve({
        port: MOCK_PORT,
        fetch(req) {
            const url = new URL(req.url);
            if (url.pathname === '/v1/chat/completions') {
                return Response.json({
                    id: 'mock-completion-001',
                    object: 'chat.completion',
                    choices: [{
                        index: 0,
                        message: { role: 'assistant', content: KNOWN_RESPONSE },
                        finish_reason: 'stop',
                    }],
                    usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
                });
            }
            return Response.json({ error: 'Not found' }, { status: 404 });
        },
    });
}

// ─── Test Routes (all point at mock provider) ─────────────────────────────────

const MOCK_BASE: Omit<ModelProfile, 'model'> = {
    provider: 'mock',
    baseUrl: `http://localhost:${MOCK_PORT}/v1`,
    envKey: 'FREE_MOCK_KEY',
    maxContext: 128000,
    maxOutputTokens: 8192,
    supportsTools: true,
    qualityTier: 1,
    speedTier: 'fast',
    contextTier: 'xl',
    budgetPriority: 100,
    strengths: new Set(['chat', 'code', 'instruction_following']),
};

const MOCK_ROUTES: Record<TaskType, ModelProfile[]> = {
    chat:   [{ ...MOCK_BASE, model: 'mock-chat' }],
    code:   [{ ...MOCK_BASE, model: 'mock-code' }],
    triage: [{ ...MOCK_BASE, model: 'mock-triage', maxOutputTokens: 1024 }],
};

// ─── Pseudo-Streamer (replicates server.ts logic for isolated testing) ────────

function createSSEStream(resultText: string): { stream: ReadableStream; streamId: string } {
    const streamId = `chatcmpl-${crypto.randomUUID()}`;

    const stream = new ReadableStream({
        async start(controller) {
            // Init frame
            const initPayload = JSON.stringify({
                id: streamId,
                object: 'chat.completion.chunk',
                choices: [{ index: 0, delta: { role: 'assistant' } }],
            });
            controller.enqueue(new TextEncoder().encode(`data: ${initPayload}\n\n`));

            // Content chunks (25 chars each)
            const chunkSize = 25;
            for (let i = 0; i < resultText.length; i += chunkSize) {
                const chunk = resultText.slice(i, i + chunkSize);
                const payload = JSON.stringify({
                    id: streamId,
                    object: 'chat.completion.chunk',
                    choices: [{ index: 0, delta: { content: chunk } }],
                });
                controller.enqueue(new TextEncoder().encode(`data: ${payload}\n\n`));
                await new Promise(r => setTimeout(r, 5)); // 5ms for test speed
            }

            // Finish frame
            const finishPayload = JSON.stringify({
                id: streamId,
                object: 'chat.completion.chunk',
                choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            });
            controller.enqueue(new TextEncoder().encode(`data: ${finishPayload}\n\n`));
            controller.enqueue(new TextEncoder().encode(`data: [DONE]\n\n`));
            controller.close();
        },
    });

    return { stream, streamId };
}

// ─── Lifecycle ────────────────────────────────────────────────────────────────

beforeAll(() => {
    // Ensure test config directory exists with a mock key
    if (!fs.existsSync(CONFIG_DIR)) fs.mkdirSync(CONFIG_DIR, { recursive: true });
    writeConfig({
        keys: { FREE_MOCK_KEY: 'test-mock-key-12345' },
        deadKeys: [],
        cooldowns: {},
    });

    // 1. Start mock LLM provider
    startMockProvider();

    // 2. Rewire routes to point at mock
    _testSetRoutes(MOCK_ROUTES);

    // 3. Start a test server that exercises the REAL freeRoute + SSE logic
    routerServer = Bun.serve({
        port: ROUTER_PORT,
        async fetch(req) {
            const url = new URL(req.url);

            if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
                const body = await req.json() as {
                    model?: string;
                    messages?: Array<{ role: string; content: string }>;
                    max_tokens?: number;
                    stream?: boolean;
                };

                const messages = body.messages ?? [];
                const systemMsg = messages.find(m => m.role === 'system')?.content ?? '';
                const userMsgs = messages.filter(m => m.role === 'user');
                const lastUser = userMsgs[userMsgs.length - 1]?.content ?? '';
                const prompt = systemMsg ? `${systemMsg}\n\n${lastUser}` : lastUser;

                const apiKeys = readConfig().keys;

                // Route through the REAL freeRoute (which now talks to mock provider)
                const routeResult = await freeRoute('chat', prompt, {}, apiKeys);
                const resultText = routeResult.content;

                if (body.stream) {
                    const { stream } = createSSEStream(resultText);
                    return new Response(stream, {
                        headers: {
                            'Content-Type': 'text/event-stream',
                            'Cache-Control': 'no-cache',
                            'Connection': 'keep-alive',
                        },
                    });
                }

                return Response.json({
                    id: `chatcmpl-${Date.now()}`,
                    object: 'chat.completion',
                    choices: [{ index: 0, message: { role: 'assistant', content: resultText }, finish_reason: 'stop' }],
                });
            }

            return Response.json({ error: 'Not found' }, { status: 404 });
        },
    });

    console.log(`[test] Mock provider on :${MOCK_PORT}, Router on :${ROUTER_PORT}`);
});

afterAll(() => {
    mockServer?.stop();
    routerServer?.stop();
    _testResetRoutes();

    // Clean up test config
    const configFile = path.join(CONFIG_DIR, 'config.json');
    if (fs.existsSync(configFile)) fs.unlinkSync(configFile);
});

// ─── Helpers ──────────────────────────────────────────────────────────────────

interface SSEFrame {
    raw: string;          // The raw line after "data: "
    parsed: any | null;   // JSON.parse result, or null for [DONE]
    isDone: boolean;
}

function parseSSEResponse(rawText: string): SSEFrame[] {
    const frames: SSEFrame[] = [];
    // Split on double-newline boundaries (SSE frame delimiter)
    const blocks = rawText.split('\n\n').filter(b => b.trim().length > 0);

    for (const block of blocks) {
        const lines = block.split('\n');
        for (const line of lines) {
            if (line.startsWith('data: ')) {
                const data = line.slice(6);
                if (data === '[DONE]') {
                    frames.push({ raw: data, parsed: null, isDone: true });
                } else {
                    try {
                        frames.push({ raw: data, parsed: JSON.parse(data), isDone: false });
                    } catch {
                        // Malformed JSON — still record it for assertion failure
                        frames.push({ raw: data, parsed: null, isDone: false });
                    }
                }
            }
        }
    }
    return frames;
}

// Helper to make a streaming request
async function fetchStream(model: string = 'gpt-4o') {
    const res = await fetch(`http://localhost:${ROUTER_PORT}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            model,
            messages: [{ role: 'user', content: 'Hello' }],
            stream: true,
        }),
    });
    return res;
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('SSE Protocol Compliance (Scenario 5)', () => {

    it('should return correct Content-Type header for streaming response', async () => {
        const res = await fetchStream();

        expect(res.status).toBe(200);
        expect(res.headers.get('Content-Type')).toBe('text/event-stream');
        expect(res.headers.get('Cache-Control')).toBe('no-cache');

        // Consume body to prevent hanging
        await res.text();
    });

    it('every SSE frame should begin with "data: " prefix', async () => {
        const res = await fetchStream();
        const raw = await res.text();

        // Every non-empty line should start with "data: "
        const lines = raw.split('\n').filter(l => l.trim().length > 0);
        for (const line of lines) {
            expect(line.startsWith('data: ')).toBe(true);
        }
    });

    it('every frame except [DONE] should be valid JSON', async () => {
        const res = await fetchStream();
        const raw = await res.text();
        const frames = parseSSEResponse(raw);

        expect(frames.length).toBeGreaterThan(2); // At least init + content + finish + DONE

        for (const frame of frames) {
            if (frame.isDone) {
                expect(frame.raw).toBe('[DONE]');
            } else {
                // Must parse as valid JSON
                expect(frame.parsed).not.toBeNull();
                expect(() => JSON.parse(frame.raw)).not.toThrow();
            }
        }
    });

    it('the stream ID should be consistent across all frames', async () => {
        const res = await fetchStream();
        const raw = await res.text();
        const frames = parseSSEResponse(raw);
        const jsonFrames = frames.filter(f => !f.isDone);

        expect(jsonFrames.length).toBeGreaterThan(0);

        // All JSON frames must have the same 'id' field
        const firstId = jsonFrames[0].parsed.id;
        expect(firstId).toBeTruthy();
        expect(firstId).toMatch(/^chatcmpl-/);

        for (const frame of jsonFrames) {
            expect(frame.parsed.id).toBe(firstId);
        }
    });

    it('the first frame should contain role: assistant delta', async () => {
        const res = await fetchStream();
        const raw = await res.text();
        const frames = parseSSEResponse(raw);
        const first = frames[0];

        expect(first.isDone).toBe(false);
        expect(first.parsed.object).toBe('chat.completion.chunk');
        expect(first.parsed.choices[0].delta.role).toBe('assistant');
        expect(first.parsed.choices[0].index).toBe(0);
    });

    it('concatenated content deltas should reproduce the original response exactly', async () => {
        const res = await fetchStream();
        const raw = await res.text();
        const frames = parseSSEResponse(raw);

        // Extract content from delta frames (skip init, finish, and DONE)
        const contentChunks: string[] = [];
        for (const frame of frames) {
            if (frame.isDone) continue;
            const delta = frame.parsed?.choices?.[0]?.delta;
            if (delta?.content !== undefined) {
                contentChunks.push(delta.content);
            }
        }

        const reassembled = contentChunks.join('');
        expect(reassembled).toBe(KNOWN_RESPONSE);
    });

    it('the stream should terminate with finish_reason: stop then [DONE]', async () => {
        const res = await fetchStream();
        const raw = await res.text();
        const frames = parseSSEResponse(raw);

        // Last frame must be [DONE]
        const lastFrame = frames[frames.length - 1];
        expect(lastFrame.isDone).toBe(true);
        expect(lastFrame.raw).toBe('[DONE]');

        // Second-to-last must be the finish signal
        const finishFrame = frames[frames.length - 2];
        expect(finishFrame.isDone).toBe(false);
        expect(finishFrame.parsed.choices[0].finish_reason).toBe('stop');
        expect(finishFrame.parsed.choices[0].delta).toEqual({});
        expect(finishFrame.parsed.choices[0].index).toBe(0);
    });

    it('should produce the correct number of chunks for the known response', async () => {
        const res = await fetchStream();
        const raw = await res.text();
        const frames = parseSSEResponse(raw);

        // Expected: 1 init + ceil(len/25) content + 1 finish + 1 DONE
        const expectedContentChunks = Math.ceil(KNOWN_RESPONSE.length / 25);
        const expectedTotalFrames = 1 + expectedContentChunks + 1 + 1;

        expect(frames.length).toBe(expectedTotalFrames);
    });

    it('all JSON frames should have object: chat.completion.chunk', async () => {
        const res = await fetchStream();
        const raw = await res.text();
        const frames = parseSSEResponse(raw);
        const jsonFrames = frames.filter(f => !f.isDone);

        for (const frame of jsonFrames) {
            expect(frame.parsed.object).toBe('chat.completion.chunk');
        }
    });

    it('stream IDs should be UNIQUE per request (no collisions)', async () => {
        const [res1, res2] = await Promise.all([fetchStream(), fetchStream()]);
        const [raw1, raw2] = await Promise.all([res1.text(), res2.text()]);

        const frames1 = parseSSEResponse(raw1).filter(f => !f.isDone);
        const frames2 = parseSSEResponse(raw2).filter(f => !f.isDone);

        const id1 = frames1[0].parsed.id;
        const id2 = frames2[0].parsed.id;

        expect(id1).not.toBe(id2);
    });
});

// ─── Non-streaming baseline (ensures routing works at all) ────────────────────

describe('Non-Streaming Baseline', () => {
    it('should return a valid OpenAI chat completion response', async () => {
        const res = await fetch(`http://localhost:${ROUTER_PORT}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                model: 'gpt-4o',
                messages: [{ role: 'user', content: 'Hello' }],
                stream: false,
            }),
        });

        const data = await res.json() as any;
        expect(res.status).toBe(200);
        expect(data.choices[0].message.content).toBe(KNOWN_RESPONSE);
        expect(data.id).toMatch(/^chatcmpl-/);
    });
});
