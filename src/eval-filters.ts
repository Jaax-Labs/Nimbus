/**
 * eval-filters.ts
 *
 * Layer 1 deterministic quality filters for eval results.
 * Runs zero-config checks (JSON validity, refusal detection, code structure)
 * plus user-configurable contains/regex checks.
 */

import type { TaskType } from './profiles.js';
import { ANSI } from './eval-format.js';

// ─── Types ───────────────────────────────────────────────────────────────────

export interface FilterResult {
  jsonValid: boolean | null;       // null if prompt doesn't request JSON
  refusalDetected: boolean;
  emptyResponse: boolean;
  codeStructure: boolean | null;   // null if not a code task
  customChecks: Record<string, boolean>;
}

export interface CustomCheck {
  name: string;
  type: 'contains' | 'regex';
  value: string;
}

export interface CompiledCheck extends CustomCheck {
  compiled: RegExp | null;
}

// ─── Patterns ────────────────────────────────────────────────────────────────

const REFUSAL_PATTERN = /^(I('m| am) sorry|As an AI|I cannot|I can't|I'm unable)/i;

const CODE_KEYWORDS = [
  'function', 'def ', 'class ', 'const ', 'let ', 'import ', '=>', 'return',
];

// ─── Helpers ─────────────────────────────────────────────────────────────────

/** Strip markdown code fences before attempting JSON.parse */
export function stripCodeFences(content: string): string {
  return content
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim();
}

function checkBracketBalance(content: string): boolean {
  const pairs: Array<[string, string]> = [['{', '}'], ['[', ']'], ['(', ')']];
  for (const [open, close] of pairs) {
    let count = 0;
    for (const ch of content) {
      if (ch === open) count++;
      if (ch === close) count--;
    }
    if (count !== 0) return false;
  }
  return true;
}

function hasCodeKeyword(content: string): boolean {
  return CODE_KEYWORDS.some(kw => content.includes(kw));
}

// ─── Main Filter ─────────────────────────────────────────────────────────────

export function runFilters(
  content: string,
  task: TaskType,
  prompt: string,
  compiledChecks?: CompiledCheck[],
): FilterResult {
  const trimmed = content.trim();

  // Empty response
  const emptyResponse = trimmed.length === 0;

  // Refusal detection
  const refusalDetected = REFUSAL_PATTERN.test(trimmed);

  // JSON validity — only if prompt mentions "json"
  let jsonValid: boolean | null = null;
  if (/json/i.test(prompt)) {
    try {
      JSON.parse(stripCodeFences(trimmed));
      jsonValid = true;
    } catch {
      jsonValid = false;
    }
  }

  // Code structure — only for code tasks
  let codeStructure: boolean | null = null;
  if (task === 'code') {
    const balanced = checkBracketBalance(trimmed);
    const hasKeyword = hasCodeKeyword(trimmed);
    codeStructure = balanced && hasKeyword;
  }

  // Custom checks (use pre-compiled regexes when available)
  const customResults: Record<string, boolean> = {};
  if (compiledChecks) {
    for (const check of compiledChecks) {
      if (check.type === 'contains') {
        customResults[check.name] = content.includes(check.value);
      } else if (check.type === 'regex') {
        if (check.compiled) {
          customResults[check.name] = check.compiled.test(content);
        } else {
          customResults[check.name] = false;
        }
      }
    }
  }

  return {
    jsonValid,
    refusalDetected,
    emptyResponse,
    codeStructure,
    customChecks: customResults,
  };
}

// ─── Formatting Helpers ──────────────────────────────────────────────────────

/** Compact summary for markdown table cell */
export function formatFilterSummary(f: FilterResult): string {
  const parts: string[] = [];

  if (f.emptyResponse) return '\u274C empty';
  if (f.refusalDetected) parts.push('\u2717 Refusal');

  if (f.jsonValid === true) parts.push('\u2713 JSON');
  else if (f.jsonValid === false) parts.push('\u2717 JSON');

  if (f.codeStructure === true) parts.push('\u2713 Structure');
  else if (f.codeStructure === false) parts.push('\u2717 Structure');

  for (const [name, pass] of Object.entries(f.customChecks)) {
    parts.push(`${pass ? '\u2713' : '\u2717'} ${name}`);
  }

  return parts.length > 0 ? parts.join(' ') : '\u2713 OK';
}

/** ANSI-colored summary for console output */
export function formatFilterConsole(f: FilterResult): string {
  const { GREEN, RED, RESET } = ANSI;
  const parts: string[] = [];

  if (f.emptyResponse) return `${RED}\u274C empty${RESET}`;
  if (f.refusalDetected) parts.push(`${RED}\u2717 Refusal${RESET}`);

  if (f.jsonValid === true) parts.push(`${GREEN}\u2713 JSON${RESET}`);
  else if (f.jsonValid === false) parts.push(`${RED}\u2717 JSON${RESET}`);

  if (f.codeStructure === true) parts.push(`${GREEN}\u2713 Structure${RESET}`);
  else if (f.codeStructure === false) parts.push(`${RED}\u2717 Structure${RESET}`);

  for (const [name, pass] of Object.entries(f.customChecks)) {
    parts.push(pass ? `${GREEN}\u2713 ${name}${RESET}` : `${RED}\u2717 ${name}${RESET}`);
  }

  return parts.length > 0 ? parts.join(' ') : `${GREEN}\u2713 OK${RESET}`;
}
