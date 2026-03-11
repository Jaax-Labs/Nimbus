#!/usr/bin/env bun
/**
 * bootstrap.ts — IDE configurator for Nimbus.
 *
 * Re-run this to configure (or reconfigure) your IDE to use Nimbus
 * without going through the full setup wizard again.
 *
 * Usage:
 *   bun bootstrap                # Pick an IDE and configure it
 *   bun bootstrap --uninstall    # Remove Nimbus from a selected IDE
 */

import * as readline from 'readline/promises';
import { readConfig, CONFIG_FILE } from './config.js';
import { configureIDE, unconfigureIDE, IDE_REGISTRY } from './ide-config.js';

// ─── ANSI Colors ──────────────────────────────────────────────────────────────
const R = '\x1b[0m';
const bold = '\x1b[1m';
const dim = '\x1b[2m';
const green = '\x1b[32m';
const cyan = '\x1b[36m';
const yellow = '\x1b[33m';
const red = '\x1b[31m';
const white = '\x1b[97m';

// ─── Flags ────────────────────────────────────────────────────────────────────

const args = process.argv.slice(2);
const uninstall = args.includes('--uninstall');

// ─── Health Check ─────────────────────────────────────────────────────────────

async function isNimbusRunning(): Promise<boolean> {
  try {
    const resp = await fetch('http://localhost:7766/health', { signal: AbortSignal.timeout(2000) });
    return resp.ok;
  } catch {
    return false;
  }
}

// ─── IDE Menu ─────────────────────────────────────────────────────────────────

async function pickIDE(rl: readline.Interface): Promise<string | null> {
  console.log(`\n${bold}${white}Which IDE are you using?${R}\n`);
  for (let i = 0; i < IDE_REGISTRY.length; i++) {
    const tag = IDE_REGISTRY[i].auto ? `${dim}(auto)${R}` : `${dim}(manual)${R}`;
    console.log(`  ${cyan}[${i + 1}]${R} ${IDE_REGISTRY[i].name} ${tag}`);
  }
  console.log(`  ${dim}[s] Skip${R}\n`);

  const choice = await rl.question(`  ${bold}❯ ${R}`);
  if (choice.toLowerCase() === 's' || choice.trim() === '') return null;

  const idx = parseInt(choice, 10) - 1;
  if (idx < 0 || idx >= IDE_REGISTRY.length) {
    console.log(`  ${yellow}Invalid choice.${R}`);
    return null;
  }
  return IDE_REGISTRY[idx].id;
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  console.log(`\n${cyan}      _  _ ${R}`);
  console.log(`${cyan}    (  )  )_ ${R}`);
  console.log(`${cyan}   (   (   ) ) ${R}  ${bold}${white}NIMBUS IDE CONFIG${R}`);
  console.log(`${cyan}  (__________ ) ${R}  ${dim}Connect your IDE to Nimbus${R}\n`);

  // Check that config exists with provider keys
  const config = readConfig();
  const authKey = config.keys['ROUTER_AUTH_KEY'];
  const providerCount = Object.keys(config.keys).filter(k => k !== 'ROUTER_AUTH_KEY').length;

  if (!authKey || providerCount === 0) {
    console.log(`  ${yellow}⚠${R}  No providers configured yet.`);
    console.log(`  Run ${cyan}bun start${R} first to go through the setup wizard.\n`);
    process.exit(1);
  }

  console.log(`  ${dim}${providerCount} provider(s) configured in ${CONFIG_FILE}${R}\n`);

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

  if (uninstall) {
    console.log(`${bold}${white}Remove Nimbus from which IDE?${R}`);
    const ideId = await pickIDE(rl);
    rl.close();

    if (!ideId) {
      console.log(`  ${dim}Nothing to do.${R}\n`);
      return;
    }

    const entry = IDE_REGISTRY.find(e => e.id === ideId)!;
    if (!entry.auto) {
      console.log(`\n  ${dim}${entry.name} is configured through its GUI — remove Nimbus manually in settings.${R}\n`);
      return;
    }

    const removed = unconfigureIDE(ideId);
    if (removed) {
      console.log(`\n  ${green}✓${R} Removed Nimbus from ${entry.name} config.`);
    } else {
      console.log(`\n  ${dim}Nimbus was not configured in ${entry.name}. Nothing to remove.${R}`);
    }
    console.log();
    return;
  }

  // Normal flow: configure an IDE
  const ideId = await pickIDE(rl);
  rl.close();

  if (!ideId) {
    console.log(`  ${dim}Skipped IDE configuration.${R}\n`);
    return;
  }

  const ide = IDE_REGISTRY.find(e => e.id === ideId)!;
  const result = configureIDE(ideId, authKey);

  if (result.auto) {
    console.log(`\n  ${green}✓${R} ${ide.name} configured → ${dim}${result.configPath}${R}`);
  } else {
    console.log(`\n  ${bold}${white}Configure ${ide.name} manually:${R}\n`);
    console.log(`  ${cyan}Base URL${R}   http://localhost:7766/v1`);
    console.log(`  ${cyan}API Key${R}    ${bold}${authKey}${R}`);
    console.log(`  ${cyan}Model${R}      ${bold}code${R}\n`);
    for (const step of result.steps) {
      console.log(`  ${dim}→${R} ${step}`);
    }
  }

  // Health check
  console.log();
  const running = await isNimbusRunning();
  if (running) {
    console.log(`  ${green}✓${R} Nimbus is running on port 7766`);
  } else {
    console.log(`  ${yellow}⚠${R}  Nimbus is not running. Start it with: ${cyan}bun start${R}`);
  }
  console.log();
}

main().catch(err => {
  console.error(`${red}Bootstrap failed:${R}`, err);
  process.exit(1);
});
