#!/usr/bin/env bun
/**
 * setup-ide.ts — Standalone IDE configuration entry point.
 *
 * Usage: bun setup-ide
 */

import { readConfig } from './config.js';
import { runIdeSetup } from './ide-setup.js';
import * as readline from 'readline/promises';

const config = readConfig();
const authKey = config.keys['ROUTER_AUTH_KEY'];

if (!authKey) {
  console.error('No auth key found. Run `bun start` first to complete setup.');
  process.exit(1);
}

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
await runIdeSetup(authKey, rl);
rl.close();
