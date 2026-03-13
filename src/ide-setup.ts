/**
 * ide-setup.ts — IDE auto-configuration for Nimbus.
 *
 * Auto-configures file-based IDEs (Continue.dev, Zed, OpenCode).
 * Prints manual instructions for GUI-based IDEs (Cursor, Cline, Kilo Code).
 */

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as readline from 'readline/promises';

// ─── ANSI Colors ──────────────────────────────────────────────────────────────

const R = '\x1b[0m';
const bold = '\x1b[1m';
const dim = '\x1b[2m';
const green = '\x1b[32m';
const cyan = '\x1b[36m';
const yellow = '\x1b[33m';
const white = '\x1b[97m';

// ─── Types ────────────────────────────────────────────────────────────────────

export type IdeChoice = 'continue' | 'zed' | 'opencode' | 'cursor' | 'cline' | 'kilo';

export interface IdeSetupResult {
  ide: IdeChoice;
  autoConfigured: boolean;
  configPath?: string;
  message: string;
}

const IDE_LIST: { num: number; name: string; choice: IdeChoice }[] = [
  { num: 1, name: 'Cursor', choice: 'cursor' },
  { num: 2, name: 'Continue.dev (VS Code / JetBrains)', choice: 'continue' },
  { num: 3, name: 'Cline (VS Code)', choice: 'cline' },
  { num: 4, name: 'Kilo Code (VS Code)', choice: 'kilo' },
  { num: 5, name: 'Zed', choice: 'zed' },
  { num: 6, name: 'OpenCode', choice: 'opencode' },
];

// ─── Auto-config: Continue.dev ────────────────────────────────────────────────

function setupContinue(authKey: string): IdeSetupResult {
  const continueDir = path.join(os.homedir(), '.continue');
  const yamlPath = path.join(continueDir, 'config.yaml');
  const jsonPath = path.join(continueDir, 'config.json');

  // If yaml config exists (newer Continue versions), fall back to manual
  if (fs.existsSync(yamlPath)) {
    return {
      ide: 'continue',
      autoConfigured: false,
      message: `Continue.dev is using config.yaml (newer format). Add Nimbus manually:\n` +
        `  Edit ${yamlPath} and add a model with:\n` +
        `    apiBase: http://localhost:7766/v1\n` +
        `    apiKey: ${authKey}\n` +
        `    model: code`,
    };
  }

  const nimbusEntry = {
    title: 'Nimbus',
    provider: 'openai',
    model: 'code',
    apiBase: 'http://localhost:7766/v1',
    apiKey: authKey,
  };

  try {
    if (!fs.existsSync(continueDir)) {
      fs.mkdirSync(continueDir, { recursive: true });
    }

    let config: Record<string, unknown> = {};
    if (fs.existsSync(jsonPath)) {
      config = JSON.parse(fs.readFileSync(jsonPath, 'utf-8'));
    }

    const models = (config.models as Array<Record<string, unknown>>) ?? [];

    // Check for existing Nimbus entry (match apiBase containing 7766)
    const hasNimbus = models.some(
      (m) => typeof m.apiBase === 'string' && m.apiBase.includes('7766'),
    );

    if (!hasNimbus) {
      // Push both code and chat entries
      models.push(nimbusEntry);
      models.push({ ...nimbusEntry, title: 'Nimbus Chat', model: 'chat' });
      config.models = models;
      fs.writeFileSync(jsonPath, JSON.stringify(config, null, 2));
    }

    return {
      ide: 'continue',
      autoConfigured: true,
      configPath: jsonPath,
      message: hasNimbus
        ? 'Nimbus already configured in Continue.dev.'
        : `Continue.dev auto-configured at ${jsonPath}`,
    };
  } catch (err) {
    return {
      ide: 'continue',
      autoConfigured: false,
      message: `Could not auto-configure Continue.dev: ${err instanceof Error ? err.message : String(err)}. Add manually.`,
    };
  }
}

// ─── Auto-config: Zed ─────────────────────────────────────────────────────────

function setupZed(authKey: string): IdeSetupResult {
  const zedDir = path.join(os.homedir(), '.config', 'zed');
  const settingsPath = path.join(zedDir, 'settings.json');

  const nimbusBlock = {
    api_url: 'http://localhost:7766/v1',
    available_models: [
      { name: 'code', display_name: 'Nimbus Code', max_tokens: 16384 },
      { name: 'chat', display_name: 'Nimbus Chat', max_tokens: 16384 },
    ],
    low_speed_timeout_in_seconds: 30,
  };

  try {
    if (!fs.existsSync(zedDir)) {
      fs.mkdirSync(zedDir, { recursive: true });
    }

    let settings: Record<string, unknown> = {};
    if (fs.existsSync(settingsPath)) {
      const raw = fs.readFileSync(settingsPath, 'utf-8');
      try {
        settings = JSON.parse(raw);
      } catch {
        // JSONC (comments) — can't safely parse, fall back to manual
        return {
          ide: 'zed',
          autoConfigured: false,
          message:
            `Zed settings.json contains comments (JSONC) — can't auto-configure safely.\n` +
            `  Edit ${settingsPath} and add under "language_models":\n` +
            `    "openai": { "api_url": "http://localhost:7766/v1", "available_models": [...] }\n` +
            `  API Key: ${authKey}`,
        };
      }
    }

    // Deep merge language_models.openai
    const langModels = (settings.language_models as Record<string, unknown>) ?? {};
    langModels.openai = nimbusBlock;
    settings.language_models = langModels;

    fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2));

    return {
      ide: 'zed',
      autoConfigured: true,
      configPath: settingsPath,
      message: `Zed auto-configured at ${settingsPath}.\n  Set your API key in Zed: Settings → Language Models → OpenAI → API Key: ${authKey}`,
    };
  } catch (err) {
    return {
      ide: 'zed',
      autoConfigured: false,
      message: `Could not auto-configure Zed: ${err instanceof Error ? err.message : String(err)}. Add manually.`,
    };
  }
}

// ─── Auto-config: OpenCode ────────────────────────────────────────────────────

function setupOpenCode(authKey: string): IdeSetupResult {
  const configPath = path.join(process.cwd(), 'opencode.json');

  const nimbusProvider = {
    name: 'nimbus',
    type: 'openai',
    url: 'http://localhost:7766/v1',
    key: authKey,
    models: {
      code: { name: 'code', attachment: true, tool: true },
      chat: { name: 'chat', attachment: true, tool: true },
    },
  };

  try {
    let config: Record<string, unknown> = {};
    if (fs.existsSync(configPath)) {
      config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    }

    const providers = (config.provider as Record<string, unknown>) ?? {};
    providers.nimbus = nimbusProvider;
    config.provider = providers;

    fs.writeFileSync(configPath, JSON.stringify(config, null, 2));

    return {
      ide: 'opencode',
      autoConfigured: true,
      configPath,
      message: `OpenCode auto-configured at ${configPath}`,
    };
  } catch (err) {
    return {
      ide: 'opencode',
      autoConfigured: false,
      message: `Could not auto-configure OpenCode: ${err instanceof Error ? err.message : String(err)}. Add manually.`,
    };
  }
}

// ─── Manual instructions ──────────────────────────────────────────────────────

function printManualInstructions(ide: IdeChoice, authKey: string): IdeSetupResult {
  const keyBox =
    `  ${cyan}┌${'─'.repeat(authKey.length + 2)}┐${R}\n` +
    `  ${cyan}│${R} ${bold}${white}${authKey}${R} ${cyan}│${R}\n` +
    `  ${cyan}└${'─'.repeat(authKey.length + 2)}┘${R}`;

  const instructions: Record<string, string> = {
    cursor:
      `\n  ${bold}${white}CURSOR SETUP:${R}\n` +
      `\n` +
      `  ${dim}1.${R} Open Cursor Settings: press ${bold}Cmd+,${R} (Mac) or ${bold}Ctrl+,${R} (Windows/Linux)\n` +
      `  ${dim}2.${R} Click ${bold}Models${R} in the left sidebar\n` +
      `  ${dim}3.${R} Scroll down to the ${bold}API Keys${R} section\n` +
      `  ${dim}4.${R} Find ${bold}"OpenAI API Key"${R} — paste your Nimbus key into that field:\n` +
      `\n` +
      `${keyBox}\n` +
      `\n` +
      `  ${dim}5.${R} Right below it, find ${bold}"Override OpenAI Base URL"${R}\n` +
      `     Toggle it ${bold}${green}ON${R} (green), then replace the URL with:\n` +
      `     ${bold}http://localhost:7766/v1${R}\n` +
      `\n` +
      `  ${dim}6.${R} Scroll back up to the ${bold}"Add or search model"${R} bar at the top\n` +
      `     Type ${bold}code${R} and press Enter to add it\n` +
      `  ${dim}7.${R} Make sure the ${bold}code${R} model toggle is switched ${bold}${green}ON${R}\n` +
      `\n` +
      `  ${dim}Leave Anthropic, Google, and Azure fields empty — Nimbus handles everything.${R}\n`,
    cline:
      `\n  ${bold}${white}CLINE SETUP:${R}\n` +
      `\n` +
      `  ${dim}1.${R} Open VS Code with Cline installed\n` +
      `  ${dim}2.${R} Click the ${bold}Cline icon${R} in the left sidebar to open the Cline panel\n` +
      `  ${dim}3.${R} Click the ${bold}gear icon${R} (top-right of the Cline panel) to open settings\n` +
      `  ${dim}4.${R} In the ${bold}"API Provider"${R} dropdown, select ${bold}OpenAI Compatible${R}\n` +
      `  ${dim}5.${R} Fill in these three fields:\n` +
      `\n` +
      `     ${cyan}Base URL:${R}  ${bold}http://localhost:7766/v1${R}\n` +
      `     ${cyan}Model ID:${R}  ${bold}code${R}\n` +
      `\n` +
      `     ${cyan}API Key — paste this full key:${R}\n` +
      `${keyBox}\n` +
      `\n` +
      `  ${dim}6.${R} Click ${bold}Save${R} at the bottom of the settings panel\n` +
      `  ${dim}7.${R} Close settings — Cline is now routing through Nimbus\n`,
    kilo:
      `\n  ${bold}${white}KILO CODE SETUP:${R}\n` +
      `\n` +
      `  ${dim}1.${R} Open VS Code with Kilo Code installed\n` +
      `  ${dim}2.${R} Click the ${bold}Kilo Code icon${R} in the left sidebar to open the panel\n` +
      `  ${dim}3.${R} Click the ${bold}gear icon${R} (top-right of the Kilo Code panel) to open settings\n` +
      `  ${dim}4.${R} In the ${bold}"Provider"${R} dropdown, select ${bold}OpenAI Compatible${R}\n` +
      `  ${dim}5.${R} Fill in these three fields:\n` +
      `\n` +
      `     ${cyan}Base URL:${R}  ${bold}http://localhost:7766/v1${R}\n` +
      `     ${cyan}Model ID:${R}  ${bold}code${R}\n` +
      `\n` +
      `     ${cyan}API Key — paste this full key:${R}\n` +
      `${keyBox}\n` +
      `\n` +
      `  ${dim}6.${R} Click ${bold}Save${R} at the bottom of the settings panel\n` +
      `  ${dim}7.${R} Close settings — Kilo Code is now routing through Nimbus\n`,
  };

  const text = instructions[ide] ?? '';
  console.log(text);

  return {
    ide,
    autoConfigured: false,
    message: `Manual instructions printed for ${ide}.`,
  };
}

// ─── Main IDE setup flow ──────────────────────────────────────────────────────

export function printIdeList(): void {
  console.log(`\n  ${bold}${white}CONNECT YOUR IDE:${R}\n`);
  for (const ide of IDE_LIST) {
    console.log(`  ${cyan}${ide.num}.${R} ${ide.name}`);
  }
  console.log('');
}

export async function runIdeSetup(
  authKey: string,
  rl: readline.Interface,
): Promise<IdeSetupResult[]> {
  printIdeList();

  const answer = await rl.question(`  ${bold}Which IDE(s) do you use? (e.g., 1,3 or 'skip'):${R} `);

  if (!answer.trim() || answer.trim().toLowerCase() === 'skip') {
    console.log(`\n  ${dim}Skipped IDE setup. Run ${bold}bun setup-ide${R}${dim} later to configure.${R}\n`);
    return [];
  }

  const selections = answer
    .split(',')
    .map((s) => parseInt(s.trim(), 10))
    .filter((n) => !isNaN(n) && n >= 1 && n <= IDE_LIST.length);

  if (selections.length === 0) {
    console.log(`\n  ${yellow}No valid selections. Run ${bold}bun setup-ide${R}${yellow} later.${R}\n`);
    return [];
  }

  const results: IdeSetupResult[] = [];

  for (const num of selections) {
    const ide = IDE_LIST.find((i) => i.num === num)!;
    let result: IdeSetupResult;

    switch (ide.choice) {
      case 'continue':
        result = setupContinue(authKey);
        break;
      case 'zed':
        result = setupZed(authKey);
        break;
      case 'opencode':
        result = setupOpenCode(authKey);
        break;
      default:
        result = printManualInstructions(ide.choice, authKey);
        break;
    }

    if (result.autoConfigured) {
      console.log(`\n  ${green}✓${R} ${bold}${ide.name}${R}: ${result.message}`);
    } else if (ide.choice === 'cursor' || ide.choice === 'cline' || ide.choice === 'kilo') {
      // Manual instructions already printed by printManualInstructions
    } else {
      console.log(`\n  ${yellow}⚠${R} ${bold}${ide.name}${R}: ${result.message}`);
    }

    results.push(result);
  }

  return results;
}
