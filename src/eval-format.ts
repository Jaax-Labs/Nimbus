/**
 * eval-format.ts
 *
 * Shared ANSI constants, padding helpers, and text-cleaning utilities
 * used across eval-mode modules.
 */

// ─── ANSI Colors ─────────────────────────────────────────────────────────────

export const ANSI = {
  BOLD:   '\x1b[1m',
  DIM:    '\x1b[2m',
  GREEN:  '\x1b[32m',
  YELLOW: '\x1b[33m',
  RED:    '\x1b[31m',
  CYAN:   '\x1b[36m',
  RESET:  '\x1b[0m',
} as const;

// ─── Padding Helpers ─────────────────────────────────────────────────────────

export const pad  = (s: string, n: number) => s.padEnd(n);
export const rpad = (s: string, n: number) => s.padStart(n);

// ─── Text Cleaning ───────────────────────────────────────────────────────────

/** Remove <think>…</think> blocks (case-insensitive, multiline). */
export function stripThinkingTags(s: string): string {
  return s.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
}
