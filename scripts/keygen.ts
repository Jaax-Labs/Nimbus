/**
 * Generate a new API key for the router server.
 * Usage: bun run keygen
 */

import { randomBytes } from 'crypto';
import { readFileSync, existsSync } from 'fs';
import { join } from 'path';

const key = `sk-fr-${randomBytes(18).toString('hex')}`;

console.log('\nNew router API key:\n');
console.log(`  ${key}\n`);

const envPath = join(process.cwd(), '.env');
const existing = existsSync(envPath) ? readFileSync(envPath, 'utf-8') : '';
const match = existing.match(/^ROUTER_API_KEYS=(.*)$/m);

console.log('Add to .env:\n');
if (match) {
  const current = match[1].trim();
  const updated = current ? `${current},${key}` : key;
  console.log(`  ROUTER_API_KEYS=${updated}`);
  console.log('\n(replace the existing ROUTER_API_KEYS line in .env)');
} else {
  console.log(`  ROUTER_API_KEYS=${key}`);
  console.log('\n(add this line to .env)');
}
console.log('');
