#!/usr/bin/env bun
/**
 * add.ts — Add missing providers without wiping existing keys.
 *
 * Usage: bun add
 *
 * Runs the setup wizard in add mode: already-configured providers are
 * skipped automatically, only missing ones are shown.
 */

import { runSetupWizard } from './setup.js';
import { readConfig } from './config.js';

await runSetupWizard(readConfig(), { skipConfigured: true });
