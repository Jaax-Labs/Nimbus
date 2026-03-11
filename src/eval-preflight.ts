/**
 * eval-preflight.ts
 *
 * Pre-flight budget check for eval mode. Inspects each provider's remaining
 * budget before firing eval requests, auto-excludes exhausted providers,
 * and warns about low-quota situations.
 */

import type { ModelProfile } from './profiles.js';
import { getProviderBudget } from './router.js';
import { ANSI, pad, rpad } from './eval-format.js';

// ─── Types ───────────────────────────────────────────────────────────────────

export interface PreflightEntry {
  provider: string;
  model: string;
  envKey: string;
  rpdRemaining: number | null;
  tpdRemaining: number | null;
  budgetSource: 'measured' | 'estimated';
  warning: string | null;
}

export interface PreflightReport {
  entries: PreflightEntry[];
  excludedProviders: string[];
}

// ─── Constants ───────────────────────────────────────────────────────────────

const STALENESS_THRESHOLD_MS = 5 * 60 * 1000; // 5 minutes
const LOW_RPD_THRESHOLD = 5;

// ─── Preflight ───────────────────────────────────────────────────────────────

export function runPreflight(
  models: ModelProfile[],
  apiKeys: Record<string, string>,
): PreflightReport {
  const entries: PreflightEntry[] = [];
  const excludedSet = new Set<string>();
  const now = Date.now();

  for (const model of models) {
    const budget = getProviderBudget(model.envKey);

    let rpdRemaining: number | null = null;
    let tpdRemaining: number | null = null;
    let budgetSource: 'measured' | 'estimated' = 'estimated';
    let warning: string | null = null;

    if (budget) {
      rpdRemaining = budget.rpdRemaining;
      tpdRemaining = budget.tpdRemaining;

      // Determine source: measured if recently updated, estimated otherwise
      if (budget.lastUpdated > 0 && (now - budget.lastUpdated) < STALENESS_THRESHOLD_MS) {
        budgetSource = 'measured';
      }

      // Auto-exclude: zero RPD or missing/dead key
      if (rpdRemaining === 0) {
        excludedSet.add(model.provider);
        continue;
      }

      // Auto-exclude: key not present
      if (!apiKeys[model.envKey]) {
        excludedSet.add(model.provider);
        continue;
      }

      // Warn: low RPD
      if (rpdRemaining !== null && rpdRemaining < LOW_RPD_THRESHOLD) {
        warning = `< ${LOW_RPD_THRESHOLD} RPD remaining`;
      }

      // Special-case Cohere: non-renewable trial
      if (model.envKey === 'FREE_COHERE_API_KEY') {
        warning = warning
          ? `${warning}; non-renewable trial key`
          : 'non-renewable trial key';
      }
    } else if (!apiKeys[model.envKey]) {
      excludedSet.add(model.provider);
      continue;
    }

    entries.push({
      provider: model.provider,
      model: model.model,
      envKey: model.envKey,
      rpdRemaining,
      tpdRemaining,
      budgetSource,
      warning,
    });
  }

  return { entries, excludedProviders: [...excludedSet] };
}

// ─── Console Summary (ASCII Table) ──────────────────────────────────────────

export function logPreflightSummary(report: PreflightReport): void {
  const { BOLD, DIM, GREEN, YELLOW, RED, CYAN, RESET } = ANSI;
  const entries = report.entries;
  const excluded = report.excludedProviders;

  // Nothing to display
  if (entries.length === 0 && excluded.length === 0) return;

  // Column widths — compute dynamically
  const provCol = Math.max(10, ...entries.map(e => e.provider.length));
  const modelCol = Math.max(10, ...entries.map(e => e.model.length));
  const rpdCol = 10;
  const srcCol = 11;
  const warnCol = Math.max(9, ...entries.map(e => (e.warning ?? '').length));

  const divider = `${'─'.repeat(provCol + modelCol + rpdCol + srcCol + warnCol + 16)}`;

  console.log(`\n${BOLD}${CYAN}  Pre-Flight Budget Check${RESET}  ${DIM}${entries.length} eligible, ${excluded.length} excluded${RESET}\n`);
  console.log(`  ${BOLD}${pad('Provider', provCol)}  ${pad('Model', modelCol)}  ${rpad('RPD', rpdCol)}  ${pad('Source', srcCol)}  ${pad('Warning', warnCol)}${RESET}`);
  console.log(`  ${DIM}${divider}${RESET}`);

  for (const e of entries) {
    const rpd = e.rpdRemaining !== null ? String(e.rpdRemaining) : 'n/a';
    const src = e.budgetSource;
    const warn = e.warning ?? '';

    // Color the RPD value based on health
    let rpdColor = '';
    if (e.rpdRemaining !== null) {
      if (e.rpdRemaining < LOW_RPD_THRESHOLD) rpdColor = RED;
      else if (e.rpdRemaining <= 20) rpdColor = YELLOW;
      else rpdColor = GREEN;
    } else {
      rpdColor = DIM;
    }

    // Color the source tag
    const srcColor = src === 'measured' ? GREEN : DIM;

    // Color warnings
    const warnColor = warn ? YELLOW : '';

    console.log(
      `  ${pad(e.provider, provCol)}  ${pad(e.model, modelCol)}  ${rpdColor}${rpad(rpd, rpdCol)}${RESET}  ${srcColor}${pad(src, srcCol)}${RESET}  ${warnColor}${pad(warn, warnCol)}${RESET}`
    );
  }

  if (excluded.length > 0) {
    console.log(`\n  ${RED}Excluded:${RESET} ${excluded.join(', ')}`);
  }

  console.log('');
}

// ─── Markdown Summary ────────────────────────────────────────────────────────

export function formatPreflightMarkdown(report: PreflightReport): string {
  let md = `### Pre-Flight Budget Check\n\n`;
  md += `| Provider | Model | RPD Remaining | Source | Warning |\n`;
  md += `|----------|-------|---------------|--------|---------|\n`;

  for (const entry of report.entries) {
    const rpd = entry.rpdRemaining !== null ? String(entry.rpdRemaining) : 'n/a';
    md += `| ${entry.provider} | ${entry.model} | ${rpd} | ${entry.budgetSource} | ${entry.warning ?? '-'} |\n`;
  }

  if (report.excludedProviders.length > 0) {
    md += `\n**Auto-excluded:** ${report.excludedProviders.join(', ')}\n`;
  }

  return md + '\n';
}
