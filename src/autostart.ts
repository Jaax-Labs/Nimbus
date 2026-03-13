/**
 * autostart.ts — Configure Nimbus to start automatically on login.
 *
 * Mac: LaunchAgent plist
 * Linux: systemd user service
 * Windows: Manual instructions only
 */

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as readline from 'readline/promises';
import { exec } from 'child_process';

// ─── ANSI Colors ──────────────────────────────────────────────────────────────

const R = '\x1b[0m';
const bold = '\x1b[1m';
const dim = '\x1b[2m';
const green = '\x1b[32m';
const yellow = '\x1b[33m';

// ─── Helpers ──────────────────────────────────────────────────────────────────

function getBunPath(): string {
  return process.execPath;
}

function getProjectRoot(): string {
  return path.dirname(path.dirname(import.meta.path));
}

function getServerScript(): string {
  const root = getProjectRoot();
  // Prefer compiled binary if it exists
  const distDir = path.join(root, 'dist');
  if (fs.existsSync(distDir)) {
    const bins = fs.readdirSync(distDir).filter((f) => f.startsWith('freerouter-'));
    if (bins.length > 0) {
      return path.join(distDir, bins[0]);
    }
  }
  return path.join(root, 'src', 'server.ts');
}

// ─── macOS LaunchAgent ────────────────────────────────────────────────────────

function setupMacLaunchAgent(): { success: boolean; message: string } {
  const plistName = 'com.jaaxlabs.nimbus.plist';
  const plistDir = path.join(os.homedir(), 'Library', 'LaunchAgents');
  const plistPath = path.join(plistDir, plistName);
  const logPath = path.join(os.homedir(), '.free-router', 'nimbus.log');
  const bunPath = getBunPath();
  const serverScript = getServerScript();

  // Determine ProgramArguments based on whether it's a compiled binary
  const isCompiledBinary = !serverScript.endsWith('.ts');
  const programArgs = isCompiledBinary
    ? `    <array>\n      <string>${serverScript}</string>\n    </array>`
    : `    <array>\n      <string>${bunPath}</string>\n      <string>run</string>\n      <string>${serverScript}</string>\n    </array>`;

  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>com.jaaxlabs.nimbus</string>
    <key>ProgramArguments</key>
${programArgs}
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>StandardOutPath</key>
    <string>${logPath}</string>
    <key>StandardErrorPath</key>
    <string>${logPath}</string>
    <key>WorkingDirectory</key>
    <string>${getProjectRoot()}</string>
</dict>
</plist>`;

  try {
    if (!fs.existsSync(plistDir)) {
      fs.mkdirSync(plistDir, { recursive: true });
    }
    fs.writeFileSync(plistPath, plist);

    // Load the LaunchAgent
    exec(`launchctl load "${plistPath}"`, (err) => {
      if (err) console.error(`  ${dim}Warning: launchctl load failed: ${err.message}${R}`);
    });

    return {
      success: true,
      message: `LaunchAgent installed at ${plistPath}\n  Nimbus will start automatically on login.\n  Logs: ${logPath}`,
    };
  } catch (err) {
    return {
      success: false,
      message: `Failed to create LaunchAgent: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

// ─── Linux systemd ────────────────────────────────────────────────────────────

function setupLinuxSystemd(): { success: boolean; message: string } {
  const serviceDir = path.join(os.homedir(), '.config', 'systemd', 'user');
  const servicePath = path.join(serviceDir, 'nimbus.service');
  const bunPath = getBunPath();
  const serverScript = getServerScript();

  const isCompiledBinary = !serverScript.endsWith('.ts');
  const execStart = isCompiledBinary ? serverScript : `${bunPath} run ${serverScript}`;

  const unit = `[Unit]
Description=Nimbus AI Router
After=network.target

[Service]
Type=simple
ExecStart=${execStart}
WorkingDirectory=${getProjectRoot()}
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
`;

  try {
    if (!fs.existsSync(serviceDir)) {
      fs.mkdirSync(serviceDir, { recursive: true });
    }
    fs.writeFileSync(servicePath, unit);

    // Enable and start
    exec('systemctl --user daemon-reload && systemctl --user enable nimbus && systemctl --user start nimbus', (err) => {
      if (err) console.error(`  ${dim}Warning: systemctl commands failed: ${err.message}${R}`);
    });

    return {
      success: true,
      message: `systemd user service installed at ${servicePath}\n  Nimbus will start automatically on login.\n  Check status: systemctl --user status nimbus`,
    };
  } catch (err) {
    return {
      success: false,
      message: `Failed to create systemd service: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

// ─── Windows (manual only) ────────────────────────────────────────────────────

function printWindowsInstructions(): { success: boolean; message: string } {
  return {
    success: true,
    message:
      `Auto-start on Windows requires manual setup:\n` +
      `  1. Press Win+R, type "shell:startup", press Enter\n` +
      `  2. Create a shortcut to: bun run ${getServerScript()}\n` +
      `  Or use PowerShell: Start-Process -FilePath "bun" -ArgumentList "run","${getServerScript()}"`,
  };
}

// ─── Public API ───────────────────────────────────────────────────────────────

export async function offerAutostart(rl: readline.Interface): Promise<void> {
  const answer = await rl.question(`\n  ${bold}Start Nimbus automatically on login? [y/n]:${R} `);

  if (answer.trim().toLowerCase() !== 'y') {
    console.log(`  ${dim}Skipped auto-start. You can set it up later.${R}\n`);
    return;
  }

  let result: { success: boolean; message: string };

  switch (process.platform) {
    case 'darwin':
      result = setupMacLaunchAgent();
      break;
    case 'linux':
      result = setupLinuxSystemd();
      break;
    case 'win32':
      result = printWindowsInstructions();
      break;
    default:
      result = { success: false, message: `Unsupported platform: ${process.platform}` };
      break;
  }

  if (result.success) {
    console.log(`\n  ${green}✓${R} ${result.message}\n`);
  } else {
    console.log(`\n  ${yellow}⚠${R} ${result.message}\n`);
  }
}
