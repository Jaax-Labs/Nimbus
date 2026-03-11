/**
 * ide-config.ts — Shared IDE configuration module.
 *
 * Supports auto-configuring file-based IDEs and printing instructions
 * for GUI-only IDEs that connect to Nimbus.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

// ─── IDE Registry ────────────────────────────────────────────────────────────

export interface IDEEntry {
  id: string;
  name: string;
  auto: boolean;
  configPath?: string;
  steps: string[];  // Manual steps for GUI-only IDEs
}

export const IDE_REGISTRY: IDEEntry[] = [
  {
    id: 'opencode',
    name: 'OpenCode',
    auto: true,
    configPath: path.join(os.homedir(), '.config', 'opencode', 'opencode.json'),
    steps: [],
  },
  {
    id: 'cursor',
    name: 'Cursor',
    auto: false,
    steps: [
      'Open Cursor Settings (Cmd+,)',
      'Go to Models → OpenAI API',
      'Set Base URL to http://localhost:7766/v1',
      'Paste your API key',
      'Set model name to "code"',
    ],
  },
  {
    id: 'kilo',
    name: 'Kilo Code',
    auto: false,
    steps: [
      'Open Kilo Code settings',
      'Go to Provider → OpenAI Compatible',
      'Set Base URL to http://localhost:7766/v1',
      'Paste your API key',
      'Set model name to "code"',
    ],
  },
  {
    id: 'continue',
    name: 'Continue.dev',
    auto: true,
    configPath: path.join(os.homedir(), '.continue', 'config.json'),
    steps: [],
  },
  {
    id: 'cline',
    name: 'Cline',
    auto: false,
    steps: [
      'Open Cline settings',
      'Go to API Provider → OpenAI Compatible',
      'Set Base URL to http://localhost:7766/v1',
      'Paste your API key',
      'Set model name to "code"',
    ],
  },
  {
    id: 'zed',
    name: 'Zed',
    auto: true,
    configPath: path.join(os.homedir(), '.config', 'zed', 'settings.json'),
    steps: [],
  },
];

// ─── Configuration Result ────────────────────────────────────────────────────

export interface ConfigureResult {
  auto: boolean;
  configPath?: string;
  steps: string[];
}

// ─── Auto-Configure Logic ────────────────────────────────────────────────────

function configureOpenCode(authKey: string): ConfigureResult {
  const configDir = path.join(os.homedir(), '.config', 'opencode');
  const configFile = path.join(configDir, 'opencode.json');

  const nimbusBlock = {
    $schema: 'https://opencode.ai/config.json',
    provider: {
      nimbus: {
        npm: '@ai-sdk/openai-compatible',
        name: 'Nimbus Free Router',
        options: {
          baseURL: 'http://localhost:7766/v1',
          apiKey: authKey,
        },
        models: {
          code: { name: 'Nimbus Code', limit: { context: 128000, output: 4096 } },
          chat: { name: 'Nimbus Chat', limit: { context: 128000, output: 4096 } },
          triage: { name: 'Nimbus Triage', limit: { context: 32000, output: 2048 } },
        },
      },
    },
    model: 'nimbus/code',
    small_model: 'nimbus/chat',
  };

  // Merge with existing config if present
  let config = nimbusBlock;
  if (fs.existsSync(configFile)) {
    try {
      const existing = JSON.parse(fs.readFileSync(configFile, 'utf-8'));
      if (existing.provider) {
        config = { ...existing, ...nimbusBlock, provider: { ...existing.provider, nimbus: nimbusBlock.provider.nimbus } };
      }
    } catch { /* overwrite broken config */ }
  }

  if (!fs.existsSync(configDir)) fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(configFile, JSON.stringify(config, null, 2) + '\n');
  return { auto: true, configPath: configFile, steps: [] };
}

function configureContinue(authKey: string): ConfigureResult {
  const configDir = path.join(os.homedir(), '.continue');
  const configFile = path.join(configDir, 'config.json');

  const nimbusModel = {
    title: 'Nimbus Code',
    provider: 'openai',
    model: 'code',
    apiBase: 'http://localhost:7766/v1',
    apiKey: authKey,
  };

  let config: Record<string, unknown> = { models: [nimbusModel] };
  if (fs.existsSync(configFile)) {
    try {
      const existing = JSON.parse(fs.readFileSync(configFile, 'utf-8'));
      const models = Array.isArray(existing.models) ? existing.models : [];
      // Remove any existing Nimbus entries, then prepend
      const filtered = models.filter((m: Record<string, unknown>) => m.apiBase !== 'http://localhost:7766/v1');
      config = { ...existing, models: [nimbusModel, ...filtered] };
    } catch { /* overwrite broken config */ }
  }

  if (!fs.existsSync(configDir)) fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(configFile, JSON.stringify(config, null, 2) + '\n');
  return { auto: true, configPath: configFile, steps: [] };
}

function configureZed(authKey: string): ConfigureResult {
  const configDir = path.join(os.homedir(), '.config', 'zed');
  const configFile = path.join(configDir, 'settings.json');

  const nimbusBlock = {
    nimbus: {
      api_url: 'http://localhost:7766/v1',
      api_key: authKey,
      available_models: [
        { name: 'code', display_name: 'Nimbus Code', max_tokens: 128000 },
        { name: 'chat', display_name: 'Nimbus Chat', max_tokens: 128000 },
        { name: 'triage', display_name: 'Nimbus Triage', max_tokens: 32000 },
      ],
    },
  };

  let config: Record<string, unknown> = { language_models: { openai: nimbusBlock } };
  if (fs.existsSync(configFile)) {
    try {
      const existing = JSON.parse(fs.readFileSync(configFile, 'utf-8'));
      const lm = (existing.language_models as Record<string, unknown>) ?? {};
      const openai = (lm.openai as Record<string, unknown>) ?? {};
      config = {
        ...existing,
        language_models: { ...lm, openai: { ...openai, ...nimbusBlock } },
      };
    } catch { /* overwrite broken config */ }
  }

  if (!fs.existsSync(configDir)) fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(configFile, JSON.stringify(config, null, 2) + '\n');
  return { auto: true, configPath: configFile, steps: [] };
}

// ─── Public API ──────────────────────────────────────────────────────────────

export function configureIDE(ideId: string, authKey: string): ConfigureResult {
  switch (ideId) {
    case 'opencode': return configureOpenCode(authKey);
    case 'continue': return configureContinue(authKey);
    case 'zed':      return configureZed(authKey);
    default: {
      const entry = IDE_REGISTRY.find(e => e.id === ideId);
      return { auto: false, steps: entry?.steps ?? [] };
    }
  }
}

/**
 * Remove Nimbus configuration from an IDE.
 */
export function unconfigureIDE(ideId: string): boolean {
  const entry = IDE_REGISTRY.find(e => e.id === ideId);
  if (!entry?.auto || !entry.configPath) return false;

  if (!fs.existsSync(entry.configPath)) return false;

  try {
    const existing = JSON.parse(fs.readFileSync(entry.configPath, 'utf-8'));

    switch (ideId) {
      case 'opencode': {
        if (existing.provider?.nimbus) {
          delete existing.provider.nimbus;
          if (existing.model?.startsWith('nimbus/')) delete existing.model;
          if (existing.small_model?.startsWith('nimbus/')) delete existing.small_model;
          fs.writeFileSync(entry.configPath, JSON.stringify(existing, null, 2) + '\n');
          return true;
        }
        break;
      }
      case 'continue': {
        if (Array.isArray(existing.models)) {
          existing.models = existing.models.filter((m: Record<string, unknown>) => m.apiBase !== 'http://localhost:7766/v1');
          fs.writeFileSync(entry.configPath, JSON.stringify(existing, null, 2) + '\n');
          return true;
        }
        break;
      }
      case 'zed': {
        if (existing.language_models?.openai?.nimbus) {
          delete existing.language_models.openai.nimbus;
          fs.writeFileSync(entry.configPath, JSON.stringify(existing, null, 2) + '\n');
          return true;
        }
        break;
      }
    }
  } catch { /* config is broken, nothing to remove */ }

  return false;
}
