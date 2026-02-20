/**
 * config.ts
 *
 * Side-effect-free configuration I/O for the router.
 * Both server.ts and router.ts import from here.
 * Extracted to break the import cycle that made router.ts
 * transitively trigger server.ts side effects (Bun.serve, setup wizard).
 */

import * as os from 'os';
import * as fs from 'fs';
import * as path from 'path';

export const CONFIG_DIR = process.env.NODE_ENV === 'test'
    ? path.join(os.tmpdir(), '.free-router-test')
    : path.join(os.homedir(), '.free-router');

export const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');

export interface RouterConfig {
    keys: Record<string, string>;
    deadKeys: string[];
    cooldowns: Record<string, number>;
}

export function readConfig(): RouterConfig {
    if (!fs.existsSync(CONFIG_FILE)) return { keys: {}, deadKeys: [], cooldowns: {} };
    try {
        const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf-8'));
        return {
            keys: raw.keys || {},
            deadKeys: raw.deadKeys || [],
            cooldowns: raw.cooldowns || {},
        };
    } catch (e) {
        return { keys: {}, deadKeys: [], cooldowns: {} };
    }
}

export function writeConfig(config: RouterConfig) {
    if (!fs.existsSync(CONFIG_DIR)) fs.mkdirSync(CONFIG_DIR, { recursive: true });
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2));
}

// ─── Micro-Mutex: Sequential Config Write Queue ───────────────────────────────
// A running promise chain that acts as a sequential lock for disk writes.
// Concurrent 429 errors (or any other config mutations) are chained onto this
// promise instead of running in parallel, so the last writer always wins cleanly.
let configLock = Promise.resolve();

export function updateConfigSafe(updater: (config: RouterConfig) => void): Promise<void> {
    const nextProcess = configLock.then(() => {
        try {
            const current = readConfig();
            updater(current);
            writeConfig(current);
        } catch (err) {
            console.error('[FreeRouter] Failed to safely update config:', err);
        }
    });

    // Catch errors so the queue doesn't permanently jam on a bad write
    configLock = nextProcess.catch(() => { });
    return nextProcess;
}
