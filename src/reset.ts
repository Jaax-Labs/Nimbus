/**
 * reset.ts — `bun reset`
 *
 * Wipes the Nimbus config and re-runs the setup wizard.
 * If the server is running, it hits POST /reset so the wizard
 * runs in the server process (which owns stdin). Otherwise it
 * runs the wizard directly here.
 */

import { readConfig, writeConfig, CONFIG_FILE } from './config.js';
import { runSetupWizard } from './setup.js';

const PORT = parseInt(process.env.FREE_ROUTER_PORT ?? '7766', 10);

async function main() {
  // Try hitting the running server first
  try {
    const res = await fetch(`http://localhost:${PORT}/reset`, { method: 'POST', signal: AbortSignal.timeout(2000) });
    if (res.ok) {
      const data = await res.json() as { auth_key?: string; providers?: number };
      console.log('✅ Nimbus reset via running server.');
      console.log(`🔑 New API Key: ${data.auth_key}`);
      console.log(`☁️  Providers configured: ${data.providers}`);
      return;
    }
  } catch {
    // Server not running — do it locally
  }

  console.log('No running server detected. Running setup locally...\n');

  // Wipe config
  writeConfig({ keys: {}, deadKeys: [], cooldowns: {} });
  console.log(`🗑️  Wiped ${CONFIG_FILE}\n`);

  // Run the interactive wizard
  await runSetupWizard(readConfig());

  const fresh = readConfig();
  console.log(`\n🔑 New API Key: ${fresh.keys['ROUTER_AUTH_KEY']}`);
  console.log(`☁️  Providers configured: ${Object.keys(fresh.keys).filter(k => k !== 'ROUTER_AUTH_KEY').length}`);
  console.log('\nRun `bun start` to launch Nimbus.');
}

main();
