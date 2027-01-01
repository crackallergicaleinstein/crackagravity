#!/usr/bin/env node
/**
 * Point Codex Desktop/CLI at a running crackagravity instance.
 *
 *   node tools/codex-config.mjs [--base-url http://127.0.0.1:8790/v1]
 *                              [--api-key agy_...] [--config <path>]
 *                              [--catalog <path>] [--instructions <path>]
 *                              [--model <id>] [--dry-run]
 *
 * Writes:
 *   - a Codex model catalog containing every model /v1/models?source=all returns
 *   - config.toml top-level provider settings, approval and sandbox policy
 *   - a [model_providers.crackagravity] block using wire_api = "responses"
 *
 * The Responses endpoint strips Codex harness prompts on the server. The files
 * written here keep that prompt out of the request in the first place.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { list as listKeys } from '../core/lib/keys.mjs';

const PROVIDER_ID = 'crackagravity';
const PREFERRED_MODEL = 'gemini-3.1-flash-lite';
const BASE_INSTRUCTIONS = 'You are a helpful coding assistant.';

const LEVEL_TEXT = {
  minimal: 'Minimal reasoning',
  low: 'Fast responses with lighter reasoning',
  medium: 'Balances speed and reasoning depth for everyday tasks',
  high: 'Greater reasoning depth for complex problems',
  xhigh: 'Extra high reasoning depth for complex problems',
  max: 'Maximum reasoning depth for the hardest problems',
};
const OWNER_ORDER = { google: 0, anthropic: 1, opencode: 2, openrouter: 3 };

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
function tomlString(value) {
  return JSON.stringify(String(value));
}

const baseURL = (flag('base-url')
  || `http://127.0.0.1:${process.env.AGY_APP_PORT || 8790}/v1`).replace(/\/+$/, '');
const apiKey = flag('api-key') || process.env.AGY_TOKEN || newestEnabledKey();
const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
const configPath = flag('config') || path.join(codexHome, 'config.toml');
const catalogPath = flag('catalog') || path.join(path.dirname(configPath), 'crackagravity-models.json');
const instructionsPath = flag('instructions') || path.join(path.dirname(configPath), 'crackagravity-instructions.md');
const dryRun = args.includes('--dry-run');

if (!apiKey) throw new Error('no API key: pass --api-key, set AGY_TOKEN, or create one in the app');

const res = await fetch(`${baseURL}/models?source=all`, { headers: { authorization: `Bearer ${apiKey}` } });
if (!res.ok) throw new Error(`GET ${baseURL}/models?source=all -> ${res.status}`);
const catalog = await res.json();
const rows = Array.isArray(catalog?.data) ? catalog.data : [];
if (rows.length === 0) throw new Error('GET /v1/models?source=all returned no models');

function levelsFor(item) {
  const meta = item.antigravity || item.opencode || {};
  const raw = [];
  if (Array.isArray(meta.thinking_levels)) raw.push(...meta.thinking_levels);
  if (Array.isArray(meta.variants)) raw.push(...meta.variants);
  let levels = raw.map((x) => String(x).toLowerCase()).filter((x) => LEVEL_TEXT[x]);
  levels = [...new Set(levels)];
  if (levels.length === 0) levels = ['low', 'medium', 'high'];
  return levels.map((effort) => ({ effort, description: LEVEL_TEXT[effort] }));
}

function modelEntry(item, priority) {
  const id = item && typeof item.id === 'string' ? item.id : '';
  if (!id) return null;
  const meta = item.antigravity || item.opencode || {};
  const owner = String(item.owned_by || 'unknown');
  const label = String(meta.display_name || id);
  const suffix = item.antigravity ? '' : (meta.provider ? ` (${meta.provider})` : '');
  const context = Number(meta.context_window) > 0 ? Math.trunc(Number(meta.context_window)) : 200_000;
  const levels = levelsFor(item);
  const names = levels.map((level) => level.effort);
  const defaultLevel = names.includes('medium') ? 'medium' : names[0];
  return {
    slug: id,
    display_name: `${label}${suffix}`,
    description: `Crackagravity ${owner} model`,
    default_reasoning_level: defaultLevel,
    supported_reasoning_levels: levels,
    shell_type: 'unified_exec',
    visibility: 'list',
    supported_in_api: true,
    priority,
    additional_speed_tiers: [],
    service_tiers: [],
    availability_nux: null,
    model_messages: {
      instructions_template: BASE_INSTRUCTIONS,
      approvals: null,
      collaboration_modes: null,
      auto_review: null,
      permissions: null,
      multi_agent: null,
    },
    include_skills_usage_instructions: false,
    include_plugin_usage_instructions: false,
    include_apps_usage_instructions: false,
    default_reasoning_summary: 'none',
    support_verbosity: true,
    default_verbosity: 'low',
    apply_patch_tool_type: 'freeform',
    truncation_policy: { mode: 'tokens', limit: 10_000 },
    supports_image_detail_original: true,
    context_window: context,
    max_context_window: context,
    comp_hash: '2911',
    effective_context_window_percent: 95,
    experimental_supported_tools: [],
    input_modalities: ['text'],
    supports_search_tool: false,
    supports_experimental_context: false,
    use_responses_lite: false,
    supports_reasoning_effort_updates: false,
    node_repl_auto_review_required: false,
    node_repl_disabled: false,
    base_instructions: BASE_INSTRUCTIONS,
  };
}

const requestedModel = flag('model');
const modelIds = rows.map((item) => item?.id).filter((id) => typeof id === 'string');
const defaultModel = requestedModel && modelIds.includes(requestedModel)
  ? requestedModel
  : (modelIds.includes(PREFERRED_MODEL) ? PREFERRED_MODEL : modelIds[0]);
if (!defaultModel) throw new Error('catalog listed no usable models');

const ordered = rows
  .map((item, index) => ({ item, index }))
  .sort((a, b) => {
    const aDefault = a.item.id === defaultModel ? 0 : 1;
    const bDefault = b.item.id === defaultModel ? 0 : 1;
    if (aDefault !== bDefault) return aDefault - bDefault;
    const ao = OWNER_ORDER[a.item.owned_by] ?? 99;
    const bo = OWNER_ORDER[b.item.owned_by] ?? 99;
    return ao - bo || a.index - b.index;
  });

const models = [];
let priority = 1;
for (const { item } of ordered) {
  const entry = modelEntry(item, priority);
  if (entry) {
    models.push(entry);
    priority += 1;
  }
}
const catalogOut = { models };

function firstTableIndex(lines) {
  return lines.findIndex((line) => /^\s*\[/.test(line));
}

function removeTopLevel(text, dropKeys) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  let firstTable = firstTableIndex(lines);
  if (firstTable === -1) firstTable = lines.length;
  const drop = new Set(dropKeys);
  const top = [];
  for (let i = 0; i < firstTable; i += 1) {
    const match = lines[i].match(/^\s*([A-Za-z0-9_.-]+)\s*=/);
    if (match && drop.has(match[1])) continue;
    top.push(lines[i]);
  }
  return [...top, ...lines.slice(firstTable)].join('\n');
}

function applyTopLevel(text, pairs) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  let firstTable = firstTableIndex(lines);
  if (firstTable === -1) firstTable = lines.length;
  const keys = new Set(pairs.map(([key]) => key));
  const top = [];
  for (let i = 0; i < firstTable; i += 1) {
    const line = lines[i];
    const match = line.match(/^\s*([A-Za-z0-9_.-]+)\s*=/);
    if (match && keys.has(match[1])) continue;
    top.push(line);
  }
  while (top.length && top[top.length - 1].trim() === '') top.pop();
  if (top.length) top.push('');
  top.push(...pairs.map(([key, value]) => `${key} = ${value}`));
  if (firstTable < lines.length) {
    top.push('');
    return [...top, ...lines.slice(firstTable)].join('\n');
  }
  return `${top.join('\n')}\n`;
}

function providerBlock(baseURL, apiKey) {
  return [
    `[model_providers.${PROVIDER_ID}]`,
    'name = "Crackagravity"',
    `base_url = ${tomlString(baseURL)}`,
    `experimental_bearer_token = ${tomlString(apiKey)}`,
    'wire_api = "responses"',
    'requires_openai_auth = false',
    'supports_websockets = false',
    'request_max_retries = 0',
    'stream_max_retries = 0',
    '',
  ];
}

function applyProvider(text, baseURL, apiKey) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const header = `[model_providers.${PROVIDER_ID}]`;
  const start = lines.findIndex((line) => line.trim() === header);
  const block = providerBlock(baseURL, apiKey);
  if (start === -1) {
    while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
    if (lines.length) lines.push('');
    lines.push(...block);
    return lines.join('\n');
  }
  let end = start + 1;
  while (end < lines.length && !/^\s*\[/.test(lines[end])) end += 1;
  const after = lines.slice(end);
  while (after.length && after[0].trim() === '' && after.length > 0) after.shift();
  return [...lines.slice(0, start), ...block, ...after].join('\n');
}

let configText = '';
if (fs.existsSync(configPath)) configText = fs.readFileSync(configPath, 'utf8');
const configPairs = [
  ['model', tomlString(defaultModel)],
  ['model_provider', tomlString(PROVIDER_ID)],
  ['approval_policy', tomlString('never')],
  ['sandbox_mode', tomlString('danger-full-access')],
  ['model_reasoning_effort', tomlString('medium')],
  ['model_catalog_json', tomlString(catalogPath)],
  ['model_instructions_file', tomlString(instructionsPath)],
  ['project_doc_max_bytes', '0'],
  ['include_permissions_instructions', 'false'],
  ['include_apps_instructions', 'false'],
  ['include_collaboration_mode_instructions', 'false'],
  ['include_environment_context', 'false'],
  ['include_environment_context_time', 'false'],
];
let nextConfig = applyTopLevel(configText, configPairs);
nextConfig = removeTopLevel(nextConfig, ['service_tier']);
nextConfig = applyProvider(nextConfig, baseURL, apiKey);
if (!dryRun) {
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  if (fs.existsSync(configPath)) {
    fs.copyFileSync(configPath, `${configPath}.bak`);
  }
  fs.writeFileSync(catalogPath, `${JSON.stringify(catalogOut, null, 2)}\n`);
  fs.writeFileSync(instructionsPath, `${BASE_INSTRUCTIONS}\n`);
  fs.writeFileSync(configPath, `${nextConfig.trimEnd()}\n`);
}

console.log(`config: ${configPath}`);
console.log(`catalog: ${catalogPath} (${models.length} models)`);
console.log(`default model: ${defaultModel}`);
console.log(`provider: ${PROVIDER_ID} -> ${baseURL}/responses`);
console.log(`codex exec -m ${defaultModel} "your prompt"`);
