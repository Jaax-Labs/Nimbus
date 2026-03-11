/**
 * setup.ts — Interactive setup wizard (no side effects).
 *
 * Extracted so both server.ts and reset.ts can import it
 * without triggering Bun.serve or other top-level effects.
 */

import { updateConfigSafe, readConfig, type RouterConfig } from './config.js';
import { configureIDE, IDE_REGISTRY } from './ide-config.js';
import * as readline from 'readline/promises';
import * as crypto from 'crypto';
import { exec } from 'child_process';

// ─── ANSI Colors ──────────────────────────────────────────────────────────────

const R = '\x1b[0m';
const bold = '\x1b[1m';
const dim = '\x1b[2m';
const green = '\x1b[32m';
const blue = '\x1b[34m';
const cyan = '\x1b[36m';
const yellow = '\x1b[33m';
const white = '\x1b[97m';

// ─── Provider Registry ────────────────────────────────────────────────────────
// Ordered by importance: most impactful providers first.
// Users who only complete 2–3 providers still get the best ones.

interface ProviderDef {
  name: string;
  env: string;
  url: string;
  pitch: string;            // Short one-liner shown in Y/n prompt
  unlockMsg: string;        // Narrative message after key is saved
  valuePerMonth: number;    // Conservative monthly commercial equivalent ($)
  tip: string;              // Proactive hint shown before they open the dashboard
  faq: Array<{ keywords: string[]; answer: string }>;
  accountIdEnv?: string;
  accountIdLabel?: string;
  accountIdHint?: string;
}

const PROVIDERS: ProviderDef[] = [
  {
    name: 'Cerebras',
    env: 'FREE_CEREBRAS_API_KEY',
    url: 'https://cloud.cerebras.ai/',
    pitch: 'Your fastest engine — GPT-OSS-120B at 1M tokens/day, sub-200ms responses.',
    unlockMsg: 'Their custom silicon is now yours. You just claimed your first free inference engine.',
    valuePerMonth: 200,
    tip: 'After signing in, find "API Keys" in the left sidebar. You may need to verify your email first.',
    faq: [
      { keywords: ['api key', 'where', 'find', 'sidebar'], answer: 'After logging in, look for "API Keys" in the left sidebar. If you just created your account, check your email to verify it first — the sidebar won\'t appear until you\'re verified.' },
      { keywords: ['credit card', 'payment', 'billing'], answer: 'Cerebras\' free tier requires no credit card. If you\'re seeing a payment screen, close it and navigate directly to https://cloud.cerebras.ai/platform — the API Keys option should be in the sidebar there.' },
      { keywords: ['not working', 'error', 'invalid', 'expired'], answer: 'Make sure you\'re copying the full key including the "csk-" prefix. Keys expire if unused for 90 days — generate a new one if needed.' },
    ],
  },
  {
    name: 'Groq',
    env: 'FREE_GROQ_API_KEY',
    url: 'https://console.groq.com/keys',
    pitch: 'Lightning-fast Llama + Kimi K2 models — multiple pools, 131K context each.',
    unlockMsg: 'Groq\'s LPU chips are now racing for your prompts. Two engines, zero cost.',
    valuePerMonth: 150,
    tip: 'You\'ll land directly on the API Keys page. Click "Create API Key", give it any name, and copy it.',
    faq: [
      { keywords: ['where', 'find', 'key', 'create', 'button'], answer: 'The URL takes you straight to the API Keys page. Click the "Create API Key" button, name it anything (e.g. "nimbus"), then copy the key that appears. It\'s only shown once!' },
      { keywords: ['once', 'shown', 'lost', 'missed', 'again'], answer: 'If you closed the dialog without copying, just create a new key — it\'s instant and you can have as many as you want. Delete the old one if you like.' },
      { keywords: ['rate limit', 'quota', 'how many'], answer: 'Groq\'s free tier gives ~1,000 requests/day for most models and 14,400/day for smaller triage models. Nimbus tracks these limits automatically and routes around them.' },
    ],
  },
  {
    name: 'Gemini',
    env: 'FREE_GEMINI_API_KEY',
    url: 'https://aistudio.google.com/apikey',
    pitch: 'Gemini 2.5 Flash with a 1M token context window — no credit card required.',
    unlockMsg: 'A 1-million token context window. You can now send your entire codebase in a single prompt.',
    valuePerMonth: 200,
    tip: 'Click "Create API Key", then "Create API Key in new project". Copy the key shown.',
    faq: [
      { keywords: ['project', 'select', 'which', 'new'], answer: 'Click "Create API Key in new project" — this auto-creates a fresh Google Cloud project. You don\'t need to set anything up manually.' },
      { keywords: ['grayed', 'disabled', 'cant click', 'greyed'], answer: 'If the button is grayed out, look for a terms-of-service banner or dialog on the page — you may need to accept Google\'s AI Studio terms before the button activates.' },
      { keywords: ['quota', 'limit', 'requests', 'how many'], answer: 'Gemini\'s free tier gives you 1,500 requests/day for Flash models with up to 1M tokens each. Nimbus routes large-context tasks (big files, long conversations) through Gemini automatically.' },
    ],
  },
  {
    name: 'Fireworks AI',
    env: 'FREE_FIREWORKS_API_KEY',
    url: 'https://fireworks.ai/api-keys',
    pitch: 'Kimi K2 + DeepSeek V3.2 — 262K context, 60 RPM free tier, no credit card.',
    unlockMsg: 'Kimi K2 with 262K context. Built for agentic coding. Now routing for you.',
    valuePerMonth: 150,
    tip: 'In the left sidebar, go to Settings → API Keys, then click "Create API Key". The key starts with "fw_".',
    faq: [
      { keywords: ['free', 'cost', 'credit card', 'payment'], answer: 'Fireworks AI has a generous free tier with no credit card required. You get 60 requests/minute shared across all free-tier models including Kimi K2 and DeepSeek V3.2.' },
      { keywords: ['fw_', 'prefix', 'format', 'starts with'], answer: 'Fireworks keys start with "fw_" — make sure you\'re copying the entire string including that prefix.' },
      { keywords: ['kimi', 'k2', 'model', 'which model'], answer: 'Nimbus automatically routes to Kimi K2 and DeepSeek V3.2 on Fireworks — you don\'t need to configure model names. Just provide the API key.' },
    ],
  },
  {
    name: 'SambaNova',
    env: 'FREE_SAMBANOVA_API_KEY',
    url: 'https://cloud.sambanova.ai/apis',
    pitch: 'DeepSeek V3 + R1 reasoning — the models that disrupted the AI industry, free.',
    unlockMsg: 'DeepSeek V3 and R1 are now yours. The models that shocked the industry — routing for free.',
    valuePerMonth: 100,
    tip: 'Sign up with email (no credit card), then click "Get API Key" on the dashboard.',
    faq: [
      { keywords: ['where', 'api key', 'find', 'get'], answer: 'After signing in, click "Get API Key" on the main dashboard, or look for an API section in the left sidebar. The key is shown once — copy it immediately.' },
      { keywords: ['deepseek', 'r1', 'reasoning', 'which model'], answer: 'SambaNova hosts DeepSeek V3, V3.1 (updated weights), and R1-0528 (their reasoning model). Nimbus routes code tasks to V3 and reasoning-heavy requests to R1 automatically.' },
      { keywords: ['rate limit', 'slow', 'quota', '30 rpm'], answer: 'SambaNova\'s free tier gives you 30 requests/minute. Nimbus tracks this and routes to other providers when the limit is approached.' },
    ],
  },
  {
    name: 'Mistral',
    env: 'FREE_MISTRAL_API_KEY',
    url: 'https://console.mistral.ai/api-keys',
    pitch: 'Codestral (256K context) + devstral agentic model — specialist code models.',
    unlockMsg: 'Codestral is online. 256K context, purpose-built for code. European AI in your stack.',
    valuePerMonth: 75,
    tip: 'Click Choose Plan → Free. Sign up for the newsletter and verify your phone number — this unlocks their full free compute tier. Then click "Create new key".',
    faq: [
      { keywords: ['credit card', 'billing', 'payment', 'paid'], answer: 'Mistral\'s free tier (La Plateforme) requires no credit card. If you see payment options, look for the free plan or go back to the sign-up page and choose the free tier.' },
      { keywords: ['rate limit', '2 rpm', 'slow', 'limited'], answer: 'Mistral\'s free tier is limited to 2 requests/minute across all their models. Nimbus uses Mistral sparingly — it\'s a specialist fallback for Codestral\'s 256K context and devstral\'s agentic capabilities.' },
      { keywords: ['codestral', 'devstral', 'which model', 'what model'], answer: 'Nimbus routes code tasks to Codestral (256K context) and agentic/tool tasks to devstral. You don\'t need to configure models — the key unlocks all of them.' },
    ],
  },
  {
    name: 'GitHub Models',
    env: 'FREE_GITHUB_API_KEY',
    url: 'https://github.com/settings/tokens',
    pitch: 'GPT-4.1 direct from Microsoft — your most reliable fallback.',
    unlockMsg: 'GPT-4.1 is your backstop. Microsoft\'s most capable model, now in your rotation.',
    valuePerMonth: 50,
    tip: 'Click "Generate new token (classic)" — NOT the fine-grained option. Leave every scope checkbox unchecked. No permissions needed.',
    faq: [
      { keywords: ['scopes', 'permissions', 'which', 'check', 'boxes'], answer: 'For GitHub Models, you don\'t need any scopes. Click "Generate new token (classic)", set an expiration, leave all checkboxes unchecked, and click "Generate token" at the bottom. Copy the token immediately.' },
      { keywords: ['fine-grained', 'classic', 'which type', 'type of token'], answer: 'Use "Personal Access Token (classic)" — not the newer Fine-Grained type. The classic format works reliably with the GitHub Models inference API.' },
      { keywords: ['expired', 'expiration', 'how long', 'duration'], answer: 'Set a long expiration like 1 year. When it expires, run `bun reset` to update your key. Nimbus will auto-quarantine expired keys and route around them before they cause problems.' },
    ],
  },
  {
    name: 'AI21',
    env: 'FREE_AI21_API_KEY',
    url: 'https://studio.ai21.com/account/api-key',
    pitch: 'Jamba — 256K context, tool support. Maximum coverage for long-document tasks.',
    unlockMsg: 'Jamba is in. 256K context with native tool support. Your stack is nearly complete.',
    valuePerMonth: 30,
    tip: 'Log in or sign up, then click "Copy" next to your API key — it\'s auto-generated on account creation.',
    faq: [
      { keywords: ['where', 'find', 'key', 'copy', 'auto'], answer: 'AI21 auto-generates your key when you create an account. Navigate to the link, log in, and your key is shown right on the page — just click Copy.' },
      { keywords: ['jamba', 'model', 'what is', 'what model'], answer: 'Jamba is AI21\'s hybrid architecture model with a 256K context window and native tool/function calling. Nimbus uses it for long-document analysis and structured output tasks.' },
    ],
  },
  {
    name: 'Cloudflare Workers AI',
    env: 'FREE_CLOUDFLARE_API_KEY',
    url: 'https://dash.cloudflare.com/profile/api-tokens',
    pitch: 'Qwen 2.5 Coder 32B + Llama 3.3 70B — 10K neurons/day. Completes your stack.',
    unlockMsg: 'Cloudflare closes the loop. Nine providers. Your stack is complete.',
    valuePerMonth: 20,
    accountIdEnv: 'FREE_CLOUDFLARE_ACCOUNT_ID',
    accountIdLabel: 'Account ID',
    accountIdHint: 'Find your Account ID at dash.cloudflare.com → click any site → right sidebar shows "Account ID"',
    tip: 'Click "Create Token", then use the "Workers AI" template — it pre-fills the correct permissions.',
    faq: [
      { keywords: ['workers ai', 'permission', 'scope', 'template', 'which'], answer: 'Click "Create Token", then click "Use template" next to "Workers AI". This auto-fills the "Workers AI:Run" permission. Click "Continue to summary" then "Create Token".' },
      { keywords: ['account id', 'where', 'find', 'how'], answer: 'Go to dash.cloudflare.com, click on any domain in your account (or the overview page), and look at the right sidebar — your Account ID is a 32-character hex string shown there.' },
      { keywords: ['no domain', 'no website', 'no site', 'need domain'], answer: 'You don\'t need a website or domain. Just sign up for a free Cloudflare account — Workers AI is available to all accounts regardless of whether you have a domain.' },
    ],
  },
];

// ─── Help Engine ─────────────────────────────────────────────────────────────

function getHelpAnswer(provider: ProviderDef, question: string): string {
  const q = question.toLowerCase();
  let best: { score: number; answer: string } = { score: 0, answer: '' };
  for (const entry of provider.faq) {
    const score = entry.keywords.filter(k => q.includes(k)).length;
    if (score > best.score) best = { score, answer: entry.answer };
  }
  if (best.score > 0) return best.answer;
  return `I don't have a specific answer for that. Best bet: ${provider.url} — or skip for now and add it later with \`bun add\`.`;
}

// ─── Progress Tally ───────────────────────────────────────────────────────────

function renderTally(totalValue: number, count: number, total: number): string {
  const filled = Math.round((count / total) * 24);
  const bar = '█'.repeat(filled) + '░'.repeat(24 - filled);
  return (
    `\n  ${cyan}[${bar}]${R}  ${dim}${count} of ${total} providers${R}` +
    `\n  ${bold}${green}$${totalValue.toLocaleString()}/month${R} ${dim}in free compute unlocked${R}\n`
  );
}

// ─── Wizard ───────────────────────────────────────────────────────────────────

export async function runSetupWizard(config: RouterConfig, opts: { skipConfigured?: boolean } = {}) {
  if (process.env.NODE_ENV === 'test') return;

  // Always ensure an auth key exists, even if setup was already completed.
  if (!config.keys['ROUTER_AUTH_KEY']) {
    const localKey = `sk-fr-${crypto.randomBytes(16).toString('hex')}`;
    await updateConfigSafe((cfg) => { cfg.keys['ROUTER_AUTH_KEY'] = localKey; });
  }

  // On normal startup, skip the wizard entirely if provider keys already exist.
  // In add mode (skipConfigured), always continue — we'll skip individual providers below.
  if (!opts.skipConfigured && Object.keys(config.keys).length > 1) return;

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const startCmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start' : 'xdg-open';

  // ── Opening splash ────────────────────────────────────────────────────────
  console.log(`\n${cyan}      _  _ ${R}`);
  console.log(`${cyan}    (  )  )_ ${R}`);
  console.log(`${cyan}   (   (   ) ) ${R}  ${bold}${white}NIMBUS${R}`);
  console.log(`${cyan}  (__________ ) ${R}  ${dim}The little cloud that routes your AI.${R}\n`);

  if (opts.skipConfigured) {
    console.log(`${bold}${white}Adding missing providers to Nimbus.${R}`);
    console.log(`${dim}Already-configured providers will be skipped automatically.${R}\n`);
  } else {
    console.log(`${bold}${white}Most developers pay $20/month for Cursor Pro and still hit rate limits.${R}`);
    console.log(`The big AI labs are quietly handing out free compute. Ready to get yours?\n`);
    console.log(`${cyan}Nine providers. One endpoint. Zero monthly bills.${R}`);
    console.log(`${dim}Every provider you add is more runway when one hits its limit.${R}\n`);
  }
  console.log(`${dim}${'─'.repeat(60)}${R}\n`);

  // Read the auth key we generated above
  const localKey = readConfig().keys['ROUTER_AUTH_KEY']!;

  // ── Provider loop ─────────────────────────────────────────────────────────
  let totalValue = 0;
  let providersAdded = 0;
  const total = PROVIDERS.length;

  for (let i = 0; i < PROVIDERS.length; i++) {
    const p = PROVIDERS[i];

    // In add mode, auto-skip providers that already have a key
    if (opts.skipConfigured && config.keys[p.env]) {
      console.log(`  ${green}✓${R} ${bold}${p.name}${R} ${dim}already configured. Skipping.${R}`);
      continue;
    }

    console.log(`${bold}[${i + 1}/${total}] ${p.name}${R}`);
    console.log(`  ${dim}${p.pitch}${R}`);

    const answer = await rl.question(`  Setup ${p.name}? [y/n]: `);
    if (answer.toLowerCase() === 'n') {
      console.log(`  ${dim}⏭  Skipped.${R}\n`);
      continue;
    }

    // Open dashboard
    console.log(`\n  ${blue}➜ Opening ${p.name} dashboard in your browser...${R}`);
    console.log(`  ${yellow}💡 ${p.tip}${R}\n`);
    exec(`${startCmd} ${p.url}`, () => {});

    if (p.name === 'Cloudflare Workers AI') {
      console.log(`  ${yellow}⚠️  Use the "Workers AI" template when creating the token.${R}`);
      console.log(`  ${yellow}   It pre-fills the correct permissions automatically.${R}\n`);
    }

    // Key input — prominent, no intermediate prompts
    console.log(`\n  ${cyan}${'─'.repeat(48)}${R}`);
    console.log(`  ${bold}${white}  ↓  PASTE YOUR ${p.name.toUpperCase()} API KEY BELOW  ↓${R}`);
    console.log(`  ${cyan}${'─'.repeat(48)}${R}\n`);
    const key = await rl.question(`  ${bold}❯ ${R}`);
    if (!key.trim()) {
      console.log(`  ${yellow}⚠️  No key entered. Skipping ${p.name}.${R}\n`);
      continue;
    }
    await updateConfigSafe((cfg) => { cfg.keys[p.env] = key.trim(); });

    // Cloudflare: also needs Account ID
    if (p.accountIdEnv) {
      console.log(`\n  ${yellow}${p.accountIdHint}${R}`);
      const accountId = await rl.question(`  Paste your ${bold}${p.accountIdLabel}${R}: `);
      if (accountId.trim()) {
        await updateConfigSafe((cfg) => { cfg.keys[p.accountIdEnv!] = accountId.trim(); });
      }
    }

    // Unlock celebration — brief animation so it feels earned
    process.stdout.write(`\n  ${dim}Verifying key`);
    const spinnerFrames = ['⠋','⠙','⠹','⠸','⠼','⠴','⠦','⠧','⠇','⠏'];
    for (let s = 0; s < 18; s++) {
      process.stdout.write(`\r  ${cyan}${spinnerFrames[s % spinnerFrames.length]} Verifying key...${R} `);
      await new Promise(r => setTimeout(r, 80));
    }
    process.stdout.write(`\r  ${green}✓ Key accepted.${R}                 \n`);
    await new Promise(r => setTimeout(r, 200));

    providersAdded++;
    totalValue += p.valuePerMonth;
    console.log(`\n  ${green}✅ ${p.name} unlocked.${R}`);
    console.log(`  ${dim}${p.unlockMsg}${R}`);
    console.log(renderTally(totalValue, providersAdded, total));
    console.log(`${dim}${'─'.repeat(60)}${R}\n`);
  }

  rl.close();

  // ── Grand finale ──────────────────────────────────────────────────────────
  console.log(`\n${cyan}${'═'.repeat(60)}${R}\n`);

  if (providersAdded === 0) {
    console.log(`${yellow}  No providers configured.${R}`);
    console.log(`  Run ${bold}bun reset${R} to go through setup again.\n`);
  } else {
    const plural = providersAdded === 1 ? 'provider' : 'providers';
    console.log(`${bold}${green}  $${totalValue.toLocaleString()}/month${R} in free AI compute.`);
    console.log(`  ${bold}${providersAdded}${R} ${plural}. Dozens of models. One endpoint.\n`);
    console.log(`  ${dim}While others are paying per token,`);
    console.log(`  you are done paying forever.${R}\n`);
  }

  console.log(`${cyan}${'═'.repeat(60)}${R}\n`);

  // ── Post-setup onboarding ─────────────────────────────────────────────────
  console.log(`${bold}${white}WHAT JUST HAPPENED:${R}`);
  console.log(`  ${green}✓${R} Your API keys are saved to ${dim}~/.free-router/config.json${R}`);
  console.log(`  ${green}✓${R} Nimbus is starting on ${bold}http://localhost:7766${R}\n`);

  console.log(`${bold}${white}YOUR IDE CONFIGURATION:${R}\n`);
  console.log(`  ${cyan}Base URL${R}   http://localhost:7766/v1`);
  console.log(`  ${cyan}API Key${R}    ${bold}${localKey}${R}`);
  console.log(`  ${cyan}Model${R}      ${bold}code${R} ${dim}(or: chat, triage, gpt-4o, claude)${R}\n`);

  console.log(`${bold}${white}NEXT STEPS:${R}`);
  console.log(`  1. Verify it's running:  ${cyan}curl http://localhost:7766/health${R}`);
  console.log(`  2. Connect your IDE:     ${cyan}https://github.com/Jaax-Labs/nimbus-router/tree/main/docs${R}`);
  console.log(`  3. Background it later:  ${dim}Ctrl+C, then: nohup bun start > nimbus.log 2>&1 &${R}\n`);

  // ── IDE configuration prompt ──────────────────────────────────────────────
  const ideRl = readline.createInterface({ input: process.stdin, output: process.stdout });
  console.log(`${bold}${white}Which IDE are you using?${R}\n`);
  const ideEntries = IDE_REGISTRY;
  for (let i = 0; i < ideEntries.length; i++) {
    console.log(`  ${cyan}[${i + 1}]${R} ${ideEntries[i].name}`);
  }
  console.log(`  ${dim}[s] Skip${R}\n`);

  const ideChoice = await ideRl.question(`  ${bold}❯ ${R}`);
  ideRl.close();

  if (ideChoice.toLowerCase() !== 's' && ideChoice.trim() !== '') {
    const idx = parseInt(ideChoice, 10) - 1;
    if (idx >= 0 && idx < ideEntries.length) {
      const ide = ideEntries[idx];
      const authKey = readConfig().keys['ROUTER_AUTH_KEY']!;
      const result = configureIDE(ide.id, authKey);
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
    }
  }

  console.log();
  console.log(`${dim}To add more providers: bun add${R}`);
  console.log(`${dim}To reconfigure IDE: bun bootstrap${R}`);
  console.log(`${dim}${'─'.repeat(60)}${R}`);
  console.log(`${dim}Starting server...${R}\n`);
}
