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

  const providers: Array<{
    name: string;
    env: string;
    url: string;
    pitch: string;
    accountIdEnv?: string;
    accountIdLabel?: string;
    accountIdHint?: string;
  }> = [
    { name: 'Cerebras', env: 'FREE_CEREBRAS_API_KEY', url: 'https://cloud.cerebras.ai/', pitch: 'Ultra-fast GPT-OSS-120B — primary code pool workhorse.' },
    { name: 'Gemini', env: 'FREE_GEMINI_API_KEY', url: 'https://aistudio.google.com/apikey', pitch: 'Gemini 2.5 Flash — 1M context, no CC required. Key Cerebras backup.' },
    { name: 'Fireworks AI', env: 'FREE_FIREWORKS_API_KEY', url: 'https://fireworks.ai/api-keys', pitch: 'Kimi K2 + DeepSeek V3.2 — 262K context, 60 RPM free tier, no CC.' },
    { name: 'AI21', env: 'FREE_AI21_API_KEY', url: 'https://studio.ai21.com/account/api-key', pitch: 'Jamba — 256K context, tool support, free tier.' },
    { name: 'SambaNova', env: 'FREE_SAMBANOVA_API_KEY', url: 'https://cloud.sambanova.ai/apis', pitch: 'DeepSeek V3 + R1 — strong code models, 131K context, no CC.' },
    { name: 'Groq', env: 'FREE_GROQ_API_KEY', url: 'https://console.groq.com/keys', pitch: 'Lightning-fast Llama + Qwen models — 1K RPD free.' },
    { name: 'Mistral', env: 'FREE_MISTRAL_API_KEY', url: 'https://console.mistral.ai/api-keys', pitch: 'Codestral (256K ctx) + devstral — specialist code models.' },
    { name: 'GitHub Models', env: 'FREE_GITHUB_API_KEY', url: 'https://github.com/marketplace/models', pitch: 'GPT-4.1 — reliable fallback, needs GitHub account.' },
    {
      name: 'Cloudflare Workers AI',
      env: 'FREE_CLOUDFLARE_API_KEY',
      url: 'https://dash.cloudflare.com/profile/api-tokens',
      pitch: 'Qwen 2.5 Coder 32B + Llama 3.3 70B — 10K neurons/day free.',
      accountIdEnv: 'FREE_CLOUDFLARE_ACCOUNT_ID',
      accountIdLabel: 'Account ID',
      accountIdHint: 'Find it at dash.cloudflare.com → right sidebar → Account ID',
    },
  ];

  for (const p of providers) {
    const answer = await rl.question(`${bold}Setup ${p.name}?${reset} (${p.pitch}) [Y/n]: `);
    if (answer.toLowerCase() !== 'n') {
      console.log(`${blue}➜ Press Enter to open ${p.name} dashboard...${reset} (or Ctrl+C to abort)`);
      await rl.question('');

      const startCmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start' : 'xdg-open';
      exec(`${startCmd} ${p.url}`, () => { });

      // For providers that need "Workers AI:Run" token scope
      if (p.name === 'Cloudflare Workers AI') {
        console.log(`${yellow}  ⚠️  When creating the token, select "Workers AI" → "Run" permission.${reset}`);
      }

      const key = await rl.question(`Paste your ${p.name} ${bold}API Key${reset} here: `);
      if (key.trim()) {
        const trimmedKey = key.trim();
        await updateConfigSafe((cfg) => {
          cfg.keys[p.env] = trimmedKey;
        });

        // Prompt for account ID if required (e.g. Cloudflare)
        if (p.accountIdEnv) {
          console.log(`${yellow}  ${p.accountIdHint}${reset}`);
          const accountId = await rl.question(`Paste your ${p.name} ${bold}${p.accountIdLabel}${reset} here: `);
          if (accountId.trim()) {
            await updateConfigSafe((cfg) => {
              cfg.keys[p.accountIdEnv!] = accountId.trim();
            });
          }
        }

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
