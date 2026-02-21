/**
 * setup.ts — Interactive setup wizard (no side effects).
 *
 * Extracted so both server.ts and reset.ts can import it
 * without triggering Bun.serve or other top-level effects.
 */

import { updateConfigSafe, type RouterConfig } from './config.js';
import * as readline from 'readline/promises';
import * as crypto from 'crypto';
import { exec } from 'child_process';

export async function runSetupWizard(config: RouterConfig) {
  if (process.env.NODE_ENV === 'test') return; // Skip interactive wizard in test mode

  // If they already have keys, skip the wizard
  if (Object.keys(config.keys).length > 0) return;

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

  // ANSI Color codes
  const reset = '\x1b[0m';
  const bold = '\x1b[1m';
  const green = '\x1b[32m';
  const blue = '\x1b[34m';
  const cyan = '\x1b[36m';
  const yellow = '\x1b[33m';

  console.log(`${cyan}      _  _ ${reset}`);
  console.log(`${cyan}    (  )  )_ ${reset}`);
  console.log(`${cyan}   (   (   ) ) ${reset}  ${bold}NIMBUS${reset}`);
  console.log(`${cyan}  (__________ ) ${reset}  The little cloud that routes your AI.${reset}\n`);

  // Step 1: Auto-generate their local Router Key
  const localKey = `sk-fr-${crypto.randomBytes(16).toString('hex')}`;
  await updateConfigSafe((cfg) => {
    cfg.keys['ROUTER_AUTH_KEY'] = localKey;
  });

  console.log(`${bold}We will open your browser to grab free API keys.${reset}`);
  console.log('You only have to do this once.\n');

  const providers = [
    { name: 'SambaNova', env: 'FREE_SAMBANOVA_API_KEY', url: 'https://cloud.sambanova.ai/apis', pitch: 'Provides DeepSeek V3.2 — top-tier code model.' },
    { name: 'Groq', env: 'FREE_GROQ_API_KEY', url: 'https://console.groq.com/keys', pitch: 'Provides lightning-fast Scout and GPT-OSS models.' },
    { name: 'Mistral', env: 'FREE_MISTRAL_API_KEY', url: 'https://console.mistral.ai/api-keys', pitch: 'Provides Codestral — excellent coding model.' },
    { name: 'Cerebras', env: 'FREE_CEREBRAS_API_KEY', url: 'https://cloud.cerebras.ai/', pitch: 'Provides ultra-fast Llama inference.' },
    { name: 'GitHub Models', env: 'FREE_GITHUB_API_KEY', url: 'https://github.com/marketplace/models', pitch: 'Provides GPT-4.1-mini as a reliable fallback.' },
  ];

  for (const p of providers) {
    const answer = await rl.question(`${bold}Setup ${p.name}?${reset} (${p.pitch}) [Y/n]: `);
    if (answer.toLowerCase() !== 'n') {
      console.log(`${blue}➜ Press Enter to open ${p.name} dashboard...${reset} (or Ctrl+C to abort)`);
      await rl.question('');

      const startCmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start' : 'xdg-open';
      exec(`${startCmd} ${p.url}`, () => { });

      const key = await rl.question(`Paste your ${p.name} ${bold}API Key${reset} here: `);
      if (key.trim()) {
        const trimmedKey = key.trim();
        await updateConfigSafe((cfg) => {
          cfg.keys[p.env] = trimmedKey;
        });
        console.log(`${green}✅ ${p.name} Key Saved!${reset}\n`);
      } else {
        console.log(`${yellow}⚠️  No key provided. Skipping ${p.name}...${reset}\n`);
      }
    } else {
      console.log(`⏭️  Skipped ${p.name}.\n`);
    }
  }

  rl.close();

  // Step 2: The Grand Finale Instructions
  console.log(`\n${green}🎉 SETUP COMPLETE! You are ready to code.${reset}`);
  console.log(`${cyan}╔══════════════════════════════════════════════════╗${reset}`);
  console.log(`${cyan}║${reset} ${bold}IDE CONFIGURATION${reset}                               ${cyan}║${reset}`);
  console.log(`${cyan}╠══════════════════════════════════════════════════╣${reset}`);
  console.log(`${cyan}║${reset} 📍 Base URL: ${bold}http://localhost:7766/v1${reset}      ${cyan}║${reset}`);
  console.log(`${cyan}║${reset} 🔑 API Key:  ${bold}${localKey}${reset}  ${cyan}║${reset}`);
  console.log(`${cyan}║${reset} 🧠 Model:    ${bold}code${reset} (or any model name)     ${cyan}║${reset}`);
  console.log(`${cyan}╚══════════════════════════════════════════════════╝${reset}\n`);
}
