#!/usr/bin/env bun
/**
 * doctor.ts — Self-test for Nimbus: validates provider keys and server health.
 *
 * Usage: bun doctor
 */

import { readConfig, CONFIG_FILE } from './config.js';
import { validateProviderKey } from './validate.js';
import * as fs from 'fs';

// ─── ANSI Colors ──────────────────────────────────────────────────────────────

const R = '\x1b[0m';
const bold = '\x1b[1m';
const dim = '\x1b[2m';
const green = '\x1b[32m';
const red = '\x1b[31m';
const yellow = '\x1b[33m';
const cyan = '\x1b[36m';
const white = '\x1b[97m';

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  console.log(`\n${cyan}${bold}  NIMBUS DOCTOR${R}\n`);

  // 1. Check config exists
  if (!fs.existsSync(CONFIG_FILE)) {
    console.log(`  ${red}✗${R} No config found at ${CONFIG_FILE}`);
    console.log(`  ${dim}Run ${bold}bun start${R}${dim} to set up Nimbus.${R}\n`);
    process.exit(1);
  }

  const config = readConfig();

  // 2. Count provider keys
  const providerKeys = Object.entries(config.keys).filter(
    ([k]) => k !== 'ROUTER_AUTH_KEY',
  );

  console.log(`  ${dim}Config:${R} ${CONFIG_FILE}`);
  console.log(`  ${dim}Provider keys:${R} ${providerKeys.length}`);
  console.log(`  ${dim}Auth key:${R} ${config.keys['ROUTER_AUTH_KEY'] ? 'set' : 'not set'}\n`);

  // 3. Validate each provider key
  let healthy = 0;
  let failed = 0;

  if (providerKeys.length > 0) {
    console.log(`  ${bold}${white}PROVIDER VALIDATION:${R}\n`);

    for (const [envKey, apiKey] of providerKeys) {
      const name = envKey.replace('FREE_', '').replace('_API_KEY', '').replace('_', ' ');
      process.stdout.write(`  ${dim}Testing ${name}...${R}`);

      const result = await validateProviderKey(envKey, apiKey);

      if (result.ok) {
        healthy++;
        if (result.httpStatus === 429) {
          console.log(`\r  ${yellow}⚡${R} ${bold}${name}${R} ${yellow}valid (rate limited)${R} ${dim}${result.latencyMs}ms${R}`);
        } else {
          console.log(`\r  ${green}✓${R} ${bold}${name}${R} ${green}healthy${R} ${dim}${result.latencyMs}ms${R}`);
        }
      } else {
        failed++;
        console.log(`\r  ${red}✗${R} ${bold}${name}${R} ${red}${result.error}${R} ${dim}${result.latencyMs}ms${R}`);
      }
    }
    console.log('');
  }

  // 4. Check dead keys
  if (config.deadKeys.length > 0) {
    console.log(`  ${yellow}⚠${R} ${config.deadKeys.length} dead key(s): ${config.deadKeys.join(', ')}\n`);
  }

  // 5. Test server
  console.log(`  ${bold}${white}SERVER STATUS:${R}\n`);

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 2000);
    const res = await fetch('http://localhost:7766/health', { signal: controller.signal });
    clearTimeout(timeout);

    if (res.ok) {
      console.log(`  ${green}✓${R} Server running on port 7766`);

      // Try a test completion
      try {
        const authKey = config.keys['ROUTER_AUTH_KEY'] ?? '';
        const testController = new AbortController();
        const testTimeout = setTimeout(() => testController.abort(), 10000);
        const testRes = await fetch('http://localhost:7766/v1/chat/completions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${authKey}`,
          },
          body: JSON.stringify({
            model: 'triage',
            messages: [{ role: 'user', content: 'hi' }],
            max_tokens: 1,
          }),
          signal: testController.signal,
        });
        clearTimeout(testTimeout);

        if (testRes.ok) {
          console.log(`  ${green}✓${R} Test completion succeeded`);
        } else {
          const errBody = await testRes.text();
          console.log(`  ${red}✗${R} Test completion failed: HTTP ${testRes.status} ${errBody.slice(0, 100)}`);
        }
      } catch (err) {
        console.log(`  ${yellow}⚠${R} Test completion failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    } else {
      console.log(`  ${red}✗${R} Server returned HTTP ${res.status}`);
    }
  } catch {
    console.log(`  ${yellow}⚠${R} Server not running. Start with: ${bold}bun start${R}`);
  }

  // 6. Summary
  console.log(`\n${cyan}${'─'.repeat(50)}${R}`);
  console.log(`  ${bold}${healthy}/${providerKeys.length}${R} providers healthy.${failed > 0 ? ` ${red}${failed} failed.${R}` : ''} ${config.deadKeys.length > 0 ? `${yellow}${config.deadKeys.length} dead keys.${R}` : ''}`);
  console.log(`${cyan}${'─'.repeat(50)}${R}\n`);
}

main().catch(console.error);
