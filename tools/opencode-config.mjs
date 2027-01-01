#!/usr/bin/env node
/**
 * Point OpenCode at a running crackagravity instance.
 *
 *   node tools/opencode-config.mjs [--base-url http://127.0.0.1:8790/v1]
 *                                  [--api-key agy_...] [--config <path>]
 *
 * Fetches /v1/models?source=gemini, builds the provider block, and merges it into OpenCode's
 * global config. The v1 npm/options shape is deliberate: OpenCode 2.6.7 leaves
 * the v2 `package` field empty on this config, so a v2 provider fails with
 * "Unsupported package".
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { list as listKeys } from '../core/lib/keys.mjs';

const PROVIDER_ID = 'crackagravity';
const args = process.argv.slice(2);

function flag(name) {
  const i = args.indexOf(`--${name}`);
  if (i === -1) return undefined;
  const value = args[i + 1];
  if (!value || value.startsWith('--')) throw new Error(`--${name} needs a value`);
  return value;
}

function newestEnabledKey() {
  return listKeys({ reveal: true }).find((entry) => entry.enabled !== false && entry.key)?.key || '';
}

const baseURL = (flag('base-url')
  || `http://127.0.0.1:${process.env.AGY_APP_PORT || 8790}/v1`).replace(/\/+$/, '');
const apiKey = flag('api-key') || process.env.AGY_TOKEN || newestEnabledKey();
const configPath = flag('config')
  || path.join(os.homedir(), '.config', 'opencode', 'opencode.json');

if (!apiKey) throw new Error('no API key: pass --api-key, set AGY_TOKEN, or create one in the app');

const res = await fetch(`${baseURL}/models?source=gemini`, {
  headers: { authorization: `Bearer ${apiKey}` },
});
if (!res.ok) throw new Error(`GET ${baseURL}/models?source=gemini -> ${res.status}`);
const catalog = await res.json();
if (!Array.isArray(catalog?.data)) throw new Error('GET /v1/models?source=gemini returned no data array');

const models = {};
for (const item of catalog.data) {
  if (!item || typeof item.id !== 'string' || !item.id) continue;
  const meta = item.antigravity || {};
  models[item.id] = {
    name: String(meta.display_name || item.id),
    limit: {
      context: Number(meta.context_window) || 1_048_576,
      output: Number(meta.max_output_tokens) || 65_536,
    },
    tool_call: true,
    reasoning: Boolean(meta.thinking),
  };
}
if (Object.keys(models).length === 0) throw new Error('catalog listed no usable models');

let config = {};
if (fs.existsSync(configPath)) {
  const raw = fs.readFileSync(configPath, 'utf8');
  config = raw.trim() ? JSON.parse(raw) : {};
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error(`${configPath} is not a JSON object; refusing to overwrite it`);
  }
  fs.copyFileSync(configPath, `${configPath}.bak`);
}
if (!config.provider || typeof config.provider !== 'object' || Array.isArray(config.provider)) {
  config.provider = {};
}
config.provider[PROVIDER_ID] = {
  npm: '@ai-sdk/openai-compatible',
  name: 'Crackagravity',
  options: { baseURL, apiKey },
  models,
};
fs.mkdirSync(path.dirname(configPath), { recursive: true });
fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);

console.log(`wrote ${configPath}`);
console.log(`${PROVIDER_ID}: ${Object.keys(models).length} models from ${baseURL}`);
console.log(`try: opencode run --model ${PROVIDER_ID}/claude-sonnet-5-5-low "your prompt"`);
