/**
 * OpenCode local-service adapter.
 *
 * The desktop app keeps an authenticated background server at
 * ~/.local/state/opencode/service.json. This module turns it into a second
 * model source for the app: its free/paid catalog, its Go and Console budgets,
 * and a stateless chat call over the server's session API.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SERVICE_FILE = process.env.OPENCODE_SERVICE_FILE
  || path.join(os.homedir(), '.local', 'state', 'opencode', 'service.json');

/** An error raised by the OpenCode service or by the adapter around it. */
export class OpenCodeError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = 'OpenCodeError';
    this.status = options.status || 502;
    this.code = options.code || 'opencode_error';
    this.retryAfterMs = Number(options.retryAfterMs) || 0;
    this.body = options.body;
  }
}

let serviceCache = null;
let catalogCache = null;
let usageCache = null;
let freeLimitCache = null;

function readService() {
  try {
    const stat = fs.statSync(SERVICE_FILE);
    if (serviceCache?.mtime === stat.mtimeMs) return serviceCache.value;
    const value = JSON.parse(fs.readFileSync(SERVICE_FILE, 'utf8'));
    serviceCache = { mtime: stat.mtimeMs, value };
    return value;
  } catch {
    serviceCache = null;
    return null;
  }
}

function authorization(service) {
  if (!service?.password) return {};
  return { authorization: `Basic ${Buffer.from(`opencode:${service.password}`).toString('base64')}` };
}

/** Fetch one OpenCode HTTP endpoint, with an optional external abort signal. */
async function call(pathname, { method = 'GET', body, signal, timeoutMs = 30_000 } = {}) {
  const service = readService();
  if (!service?.url) {
    throw new OpenCodeError('OpenCode background service is not running', {
      status: 503,
      code: 'opencode_unavailable',
    });
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('opencode timeout')), timeoutMs);
  const abort = () => controller.abort(signal?.reason || new Error('client disconnected'));
  if (signal) {
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  }

  try {
    const res = await fetch(`${String(service.url).replace(/\/+$/, '')}${pathname}`, {
      method,
      headers: {
        ...authorization(service),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
    const raw = await res.text();
    let payload = null;
    if (raw) {
      try { payload = JSON.parse(raw); } catch { payload = raw; }
    }
    if (!res.ok) {
      const message = payload?.error?.error?.message
        || payload?.error?.message
        || payload?.message
        || (typeof payload === 'string' ? payload.slice(0, 400) : `OpenCode HTTP ${res.status}`);
      throw new OpenCodeError(message, {
        status: res.status,
        code: payload?.error?.type || payload?._tag || 'opencode_http_error',
        retryAfterMs: payload?.error?.retryAfterMs || payload?.retryAfterMs,
        body: payload,
      });
    }
    return payload;
  } catch (error) {
    if (error instanceof OpenCodeError) throw error;
    throw new OpenCodeError(`OpenCode request failed: ${error.message || error}`, {
      status: 503,
      code: 'opencode_unavailable',
    });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

function dataOf(payload) {
  return payload && typeof payload === 'object' && 'data' in payload ? payload.data : payload;
}

function isFree(cost) {
  return Array.isArray(cost) && cost.length > 0 && cost.every((item) => Number(item.input) === 0);
}

/** Budget remaining as a 0..1 fraction, or null when the budget has no usable limit. */
function budgetRemaining(budget) {
  const limit = Number(budget?.limit);
  const spent = Number(budget?.spent) || 0;
  if (!Number.isFinite(limit) || limit <= 0) return null;
  return Math.max(0, Math.min(1, 1 - spent / limit));
}

function meterRemaining(meter) {
  if (!meter || !Number.isFinite(Number(meter.percent))) return null;
  if (meter.limited) return 0;
  return Math.max(0, Math.min(1, (100 - Number(meter.percent)) / 100));
}

/** A single "paid models" remaining fraction from the workspace's Go allowance and Console budgets. */
function paidRemaining(usage) {
  const values = [];
  if (usage?.go && typeof usage.go === 'object') {
    for (const meter of Object.values(usage.go)) {
      const value = meterRemaining(meter);
      if (value !== null) values.push(value);
    }
  }
  for (const budget of Array.isArray(usage?.budgets) ? usage.budgets : []) {
    const value = budgetRemaining(budget);
    if (value !== null) values.push(value);
  }
  return values.length ? Math.min(...values) : null;
}

/**
 * Catalog of OpenCode chat models.
 *
 * The app's OpenCode source is the free/paid part of OpenCode's menu: its own
 * free `opencode/*` models and the priced providers (OpenRouter/Go). Local
 * providers configured in OpenCode such as crackagravity are already the
 * app's Gemini source and are deliberately not duplicated here.
 */
export async function catalog({ signal, timeoutMs } = {}) {
  const now = Date.now();
  if (catalogCache && now - catalogCache.at < 5_000) return catalogCache.value;

  const [modelPayload, providerPayload] = await Promise.all([
    call('/api/model', { signal, timeoutMs }),
    call('/api/provider', { signal, timeoutMs }).catch(() => null),
  ]);
  const providers = new Map((dataOf(providerPayload) || []).map((item) => [item.id, item]));
  const models = [];
  for (const item of dataOf(modelPayload) || []) {
    if (!item || typeof item.id !== 'string' || !item.providerID) continue;
    if (item.type && item.type !== 'chat') continue;
    if (item.enabled === false || item.status === 'deprecated') continue;

    const cost = Array.isArray(item.cost) ? item.cost : [];
    const costKnown = cost.length > 0;
    const costFree = costKnown && isFree(cost);
    const providerFree = item.providerID === 'opencode' && !costKnown;
    const free = providerFree || costFree;
    const paid = !free && (costKnown || item.providerID === 'opencode-go');
    if (!free && !paid) continue;

    const provider = providers.get(item.providerID) || {};
    const variants = (Array.isArray(item.variants) ? item.variants : [])
      .map((variant) => variant?.id)
      .filter((id) => typeof id === 'string' && id);
    models.push({
      ref: `${item.providerID}/${item.id}`,
      providerID: item.providerID,
      id: item.id,
      name: item.name || item.id,
      provider: provider.name || item.providerID,
      group: free ? 'Free models' : 'Paid models',
      free,
      paid,
      cost: costKnown ? cost.map((entry) => ({
        input: Number(entry.input) || 0,
        output: Number(entry.output) || 0,
        cacheRead: Number(entry.cache?.read) || 0,
        cacheWrite: Number(entry.cache?.write) || 0,
      })) : [],
      ctx: Number(item.limit?.context) || null,
      out: Number(item.limit?.output) || null,
      input: Number(item.limit?.input) || null,
      variants,
      tools: Boolean(item.capabilities?.tools),
      quota: null,
    });
  }
  models.sort((a, b) => {
    const group = (a.group === 'Free models' ? 0 : 1) - (b.group === 'Free models' ? 0 : 1);
    if (group) return group;
    const provider = a.provider.localeCompare(b.provider);
    return provider || a.name.localeCompare(b.name);
  });

  catalogCache = { at: now, value: { models, providers: [...providers.values()] } };
  return catalogCache.value;
}

/** Current OpenCode Console usage limits (Go allowance and budgets), or null when signed out. */
export async function usage({ signal } = {}) {
  const now = Date.now();
  if (usageCache && now - usageCache.at < 20_000) return usageCache.value;
  try {
    const payload = await call('/api/experimental/usage/limits', { signal });
    const value = dataOf(payload) ?? null;
    usageCache = { at: now, value };
    return value;
  } catch (error) {
    usageCache = { at: now, value: null };
    throw error;
  }
}

/** The latest stored "free models are exhausted" window, if it has not reset yet. */
function scanFreeLimitFromSessions() {
  if (freeLimitCache && Date.now() - freeLimitCache.at < 60_000) return freeLimitCache.value;
  return undefined;
}

const OPENCODE_DB = process.env.AGY_OPENCODE_DB
  || path.join(os.homedir(), '.local', 'share', 'opencode', 'opencode-local.db');

/**
 * Read the newest `provider.free-limit` refusal straight out of OpenCode's own
 * SQLite store. This is the only free-limit signal that survives the service
 * being closed, so the rail keeps telling the truth with nothing running.
 *
 * `node:sqlite` only exists on newer runtimes, so it is imported lazily and a
 * missing module just means "no offline signal".
 */
async function scanFreeLimitFromDb() {
  if (!fs.existsSync(OPENCODE_DB)) return null;
  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import('node:sqlite'));
  } catch {
    return null;
  }
  let db;
  try {
    db = new DatabaseSync(OPENCODE_DB, { readOnly: true });
    const rows = db.prepare(
      "SELECT time_created, data FROM session_message WHERE data LIKE '%provider.free-limit%' ORDER BY time_created DESC LIMIT 6",
    ).all();
    let best = null;
    for (const row of rows) {
      let payload;
      try { payload = JSON.parse(row.data); } catch { continue; }
      const error = payload?.error;
      if (error?.type !== 'provider.free-limit') continue;
      const retryAfterMs = Number(error.retryAfterMs) || 0;
      if (!retryAfterMs) continue;
      const until = Number(row.time_created) + retryAfterMs;
      if (!best || until > best.until) best = { until, retryAfterMs, message: error.message || '', at: Number(row.time_created) };
    }
    return best;
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch { /* already closed */ }
  }
}

let probeCache = { at: 0, value: null };
const PROBE_TTL_MS = Number(process.env.AGY_OPENCODE_PROBE_TTL_MS || 300_000);

/**
 * Our own last-known free-limit state, persisted next to the app's other state.
 * OpenCode's DB only keeps refusals that happened to land in a saved session,
 * so a probe result would otherwise vanish the moment the service closes.
 */
const LIMIT_STATE_FILE = process.env.AGY_OPENCODE_LIMIT_STATE
  || path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'crackagravity', 'opencode-limit.json');

function readLimitState() {
  try {
    const raw = JSON.parse(fs.readFileSync(LIMIT_STATE_FILE, 'utf8'));
    const until = Number(raw?.until) || 0;
    if (!until) return null;
    return { until, retryAfterMs: Number(raw.retryAfterMs) || 0, message: raw.message || '', at: Number(raw.at) || 0 };
  } catch {
    return null;
  }
}

function writeLimitState(value) {
  try {
    fs.mkdirSync(path.dirname(LIMIT_STATE_FILE), { recursive: true });
    if (value && value.until > Date.now()) {
      fs.writeFileSync(LIMIT_STATE_FILE, JSON.stringify({ ...value, savedAt: Date.now() }));
    } else {
      fs.rmSync(LIMIT_STATE_FILE, { force: true });
    }
  } catch { /* state file is best-effort */ }
}

/**
 * Ask the gateway for real: one throwaway session on a free model. A 429 costs
 * nothing, and the refusal is the only ground truth about the free window.
 * Cached so a page refresh does not burn a request every time.
 */
async function probeFreeLimit({ signal } = {}) {
  if (probeCache.value && Date.now() - probeCache.at < PROBE_TTL_MS) return probeCache.value;
  let value = null;
  let sessionID = '';
  try {
    const created = await call('/api/session', {
      method: 'POST',
      signal,
      body: {
        title: 'limit probe',
        model: { providerID: 'opencode', id: 'deepseek-v4.1-flash-free' },
        permissions: [{ action: '*', resource: '*', effect: 'deny' }],
      },
    });
    sessionID = dataOf(created)?.id || '';
    if (!sessionID) throw new Error('no session');
    await call(`/api/session/${sessionID}/prompt`, {
      method: 'POST',
      signal,
      body: { text: 'hi' },
    });
    for (let i = 0; i < 30; i += 1) {
      await new Promise((r) => setTimeout(r, 1000));
      const messages = dataOf(await call(`/api/session/${sessionID}/message?type=assistant&limit=3&order=desc`, { signal })) || [];
      const last = Array.isArray(messages) ? messages[0] : null;
      if (!last || !last.finish || last.finish === 'pending') continue;
      const error = last.error;
      if (error?.type === 'provider.free-limit') {
        const retryAfterMs = Number(error.retryAfterMs) || 0;
        value = { until: Date.now() + retryAfterMs, retryAfterMs, message: error.message || '', at: Date.now() };
      }
      break;
    }
  } catch {
    value = null;
  } finally {
    if (sessionID) {
      try { await call(`/api/session/${sessionID}`, { method: 'DELETE', timeoutMs: 8000 }); } catch { /* best effort */ }
    }
  }
  probeCache = { at: Date.now(), value };
  if (value) writeLimitState(value);
  else writeLimitState(null);
  return value;
}

async function scanFreeLimit({ signal } = {}) {
  const cached = scanFreeLimitFromSessions();
  if (cached !== undefined) return cached;

  const now = Date.now();

  // 1. Our own persisted state: the last probe result, valid with the service closed.
  const saved = readLimitState();
  if (saved && saved.until > now) {
    freeLimitCache = { at: now, value: saved };
    return saved;
  }

  // 2. Disk first: newest refusal, valid even with the service closed.
  const stored = await scanFreeLimitFromDb();
  if (stored && stored.until > now) {
    freeLimitCache = { at: now, value: stored };
    writeLimitState(stored);
    return stored;
  }

  // 3. Live probe: confirms the window is open again instead of assuming.
  const probed = await probeFreeLimit({ signal }).catch(() => null);
  if (probed && probed.until > now) {
    freeLimitCache = { at: now, value: probed };
    return probed;
  }

  // 3. Session scan as the last resort for older OpenCode layouts.
  let value = null;
  try {
    const sessions = (dataOf(await call('/api/session?limit=20', { signal })) || [])
      .filter((session) => session?.model?.providerID === 'opencode')
      .sort((a, b) => (Number(b.time?.updated) || Number(b.time?.created) || 0)
        - (Number(a.time?.updated) || Number(a.time?.created) || 0));
    for (const session of sessions.slice(0, 8)) {
      const messages = dataOf(await call(
        `/api/session/${session.id}/message?type=assistant&limit=4&order=desc`,
        { signal },
      )) || [];
      for (const message of messages) {
        const error = message?.error;
        if (error?.type !== 'provider.free-limit' || !Number(error.retryAfterMs)) continue;
        const until = (Number(message.time?.created) || now) + Number(error.retryAfterMs);
        if (until > now && (!value || until > value.until)) {
          value = { until, retryAfterMs: Number(error.retryAfterMs), message: error.message || '' };
        }
      }
      if (value) break;
    }
  } catch {
    value = null;
  }
  freeLimitCache = { at: now, value };
  return value;
}

/** Remember a free-limit refusal from a chat call so the quota panel can show it at once. */
function rememberFreeLimit(error, createdAt = Date.now()) {
  const retryAfterMs = Number(error?.retryAfterMs) || 0;
  if (error?.type !== 'provider.free-limit' || !retryAfterMs) return;
  const until = createdAt + retryAfterMs;
  if (until <= Date.now()) return;
  freeLimitCache = {
    at: Date.now(),
    value: { until, retryAfterMs, message: error.message || '', at: createdAt },
  };
  writeLimitState(freeLimitCache.value);
}

function quotaGroups(usageInfo, freeLimit) {
  const groups = [];
  const now = Date.now();
  const exhausted = Boolean(freeLimit && freeLimit.until > now);

  if (exhausted) {
    const mins = Math.max(0, Math.round((freeLimit.until - now) / 60_000));
    groups.push({
      displayName: 'OpenCode Free',
      buckets: [{
        bucketId: 'free',
        displayName: 'Free limit remaining',
        remainingFraction: 0,
        resetTime: new Date(freeLimit.until).toISOString(),
        description: `free models exhausted · resets in ${mins < 60 ? `${mins}m` : `${Math.round(mins / 60)}h`}`,
      }],
    });
  } else if (usageInfo !== null || freeLimit !== null) {
    // Only claim free capacity when something actually answered.
    groups.push({
      displayName: 'OpenCode Free',
      buckets: [{
        bucketId: 'free',
        displayName: 'Free limit remaining',
        remainingFraction: 1,
        description: 'free models responding · no refusal on record',
      }],
    });
  } else {
    groups.push({
      displayName: 'OpenCode Free',
      buckets: [{
        bucketId: 'free',
        displayName: 'Free limit remaining',
        remainingFraction: 0,
        description: 'unknown — OpenCode service closed and no refusal on disk',
      }],
    });
  }
  const paid = [];
  if (usageInfo?.go && typeof usageInfo.go === 'object') {
    for (const [name, meter] of Object.entries(usageInfo.go)) {
      const remaining = meterRemaining(meter);
      if (remaining === null) continue;
      paid.push({
        bucketId: `go-${name}`,
        displayName: `Go ${name}`,
        remainingFraction: remaining,
        resetTime: meter.resetsAt ? new Date(Number(meter.resetsAt)).toISOString() : undefined,
        description: 'OpenCode Go allowance',
      });
    }
  }
  const budgets = Array.isArray(usageInfo?.budgets) ? usageInfo.budgets : [];
  budgets.forEach((budget, index) => {
    const remaining = budgetRemaining(budget);
    if (remaining === null) return;
    paid.push({
      bucketId: budgets.length === 1 ? 'budget' : `budget-${index + 1}`,
      displayName: `Console ${budget.id}`,
      remainingFraction: remaining,
      resetTime: budget.resetsAt ? new Date(Number(budget.resetsAt)).toISOString() : undefined,
      description: `$${Number(budget.spent || 0).toFixed(2)} spent of $${Number(budget.limit || 0).toFixed(2)}`,
    });
  });
  if (paid.length) groups.push({ displayName: 'OpenCode Paid', buckets: paid });

  return groups;
}

/** Model catalog plus OpenCode's current quotas for the app. */
export async function status({ signal } = {}) {
  const [catalogData, usageData, freeLimit] = await Promise.all([
    catalog({ signal }),
    usage({ signal }).catch(() => null),
    scanFreeLimit({ signal }).catch(() => null),
  ]);
  const paidQuota = paidRemaining(usageData);
  const models = catalogData.models.map((model) => ({
    ...model,
    quota: model.free
      ? (model.providerID === 'opencode' && freeLimit ? 0 : null)
      : paidQuota,
  }));
  return {
    available: true,
    models,
    usage: usageData,
    freeLimit,
    groups: quotaGroups(usageData, freeLimit),
  };
}

/** Quota groups in the same shape as /v1/quota, ready to append to the Antigravity groups. */
export async function quota() {
  const [usageData, freeLimit] = await Promise.all([
    usage().catch(() => null),
    scanFreeLimit().catch(() => null),
  ]);
  return quotaGroups(usageData, freeLimit);
}

function parseRef(ref) {
  if (typeof ref !== 'string' || !ref.includes('/')) throw new OpenCodeError(`invalid OpenCode model: ${String(ref)}`, { status: 400 });
  const slash = ref.indexOf('/');
  const providerID = ref.slice(0, slash);
  let id = ref.slice(slash + 1);
  let variant;
  const hash = id.indexOf('#');
  if (hash >= 0) {
    variant = id.slice(hash + 1) || undefined;
    id = id.slice(0, hash);
  }
  if (!providerID || !id) throw new OpenCodeError(`invalid OpenCode model: ${ref}`, { status: 400 });
  return { providerID, id, variant };
}

function pickVariant(model, thinking, thinkingBudget) {
  const variants = Array.isArray(model?.variants) ? model.variants : [];
  if (!variants.length) return undefined;
  const wanted = String(thinking || '').trim().toLowerCase();
  if (wanted) {
    const exact = variants.find((variant) => variant.toLowerCase() === wanted);
    if (exact) return exact;
    if (wanted === 'off' || wanted === 'none') {
      return variants.find((variant) => /^(none|off|default)$/i.test(variant));
    }
  }
  const budget = Number(thinkingBudget) || 0;
  if (budget > 0) {
    const presets = [['xhigh', 32768], ['high', 12288], ['medium', 4096], ['low', 1024], ['minimal', 512]];
    for (const [name, minimum] of presets) {
      if (budget >= minimum) {
        const match = variants.find((variant) => variant.toLowerCase() === name);
        if (match) return match;
      }
    }
  }
  return undefined;
}

function contentText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (typeof part === 'string') return part;
      if (part?.type === 'text' && typeof part.text === 'string') return part.text;
      if (part?.type === 'thinking' && typeof part.thinking === 'string') return part.thinking;
      if (part?.type === 'input_text' && typeof part.text === 'string') return part.text;
      if (part?.type === 'tool_use') return `[tool ${part.name || ''}]`;
      if (part?.type === 'tool_result') return `[tool result]`;
      return '';
    }).filter(Boolean).join('\n');
  }
  if (content && typeof content === 'object') return contentText(content.content ?? content.text ?? '');
  return '';
}

function transcript(messages, system) {
  const lines = [];
  if (system) lines.push(`System: ${contentText(system)}`);
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!message) continue;
    const role = message.role === 'assistant' ? 'Assistant' : message.role === 'tool' ? 'Tool' : message.role === 'system' || message.role === 'developer' ? 'System' : 'User';
    const text = contentText(message.content);
    if (text) lines.push(`${role}: ${text}`);
  }
  return lines.join('\n\n');
}

async function sendPrompt(sessionID, text, signal) {
  await call(`/api/session/${sessionID}/prompt`, {
    method: 'POST',
    body: { text },
    signal,
    timeoutMs: 60_000,
  });
}

async function waitForSession(sessionID, signal, timeoutMs) {
  await call(`/api/experimental/session/${sessionID}/wait`, {
    method: 'POST',
    signal,
    timeoutMs,
  });
}

function assistantMessages(messages) {
  return (Array.isArray(messages) ? messages : [])
    .filter((message) => message?.type === 'assistant')
    .sort((a, b) => (Number(a.time?.created) || 0) - (Number(b.time?.created) || 0));
}

/**
 * One stateless chat turn through OpenCode's session API.
 *
 * The app's conversation is folded into one prompt, the session is deleted
 * afterwards, and tools are denied so a chat cannot touch the workspace.
 */
export async function chat({
  model,
  messages,
  system,
  thinking,
  thinkingBudget,
  temperature,
  signal,
  timeoutMs = 300_000,
} = {}) {
  const ref = parseRef(model);
  const catalogData = await catalog({ signal }).catch(() => null);
  const info = catalogData?.models.find((item) => item.providerID === ref.providerID && item.id === ref.id);
  const variant = ref.variant || pickVariant(info, thinking, thinkingBudget);
  const modelRef = {
    providerID: ref.providerID,
    id: ref.id,
    ...(variant ? { variant } : {}),
  };

  const started = Date.now();
  const session = await call('/api/session', {
    method: 'POST',
    body: {
      title: 'crackagravity chat',
      model: modelRef,
      permissions: [{ action: '*', resource: '*', effect: 'deny' }],
    },
    signal,
  });
  const sessionID = dataOf(session)?.id;
  if (!sessionID) throw new OpenCodeError('OpenCode did not return a session id', { status: 502 });

  try {
    const prompt = transcript(messages, system);
    const text = prompt
      ? `Continue the conversation below and answer the last user message. Do not use tools.\n\n${prompt}`
      : 'Respond to the user. Do not use tools.';
    await sendPrompt(sessionID, text, signal);
    await waitForSession(sessionID, signal, timeoutMs);
    const messagePayload = dataOf(await call(
      `/api/session/${sessionID}/message?type=assistant&limit=10&order=asc`,
      { signal },
    ));
    const assistants = assistantMessages(messagePayload);
    const last = assistants[assistants.length - 1];
    if (!last) throw new OpenCodeError('OpenCode returned no assistant message', { status: 502 });
    if (last.error) {
      rememberFreeLimit(last.error, Number(last.time?.created) || Date.now());
      throw new OpenCodeError(last.error.message || 'OpenCode provider error', {
        status: Number(last.error.status) || 502,
        code: last.error.type || 'opencode_provider_error',
        retryAfterMs: last.error.retryAfterMs,
        body: last.error,
      });
    }
    const parts = Array.isArray(last.content) ? last.content : [];
    const reply = parts.filter((part) => part?.type === 'text').map((part) => part.text).join('');
    const thoughts = parts.filter((part) => part?.type === 'reasoning').map((part) => part.text).join('');
    const tokens = last.tokens || {};
    const outputTokens = Number(tokens.output) || 0;
    const reasoningTokens = Number(tokens.reasoning) || 0;
    const inputTokens = Number(tokens.input) || 0;
    const firstToken = Number(last.time?.firstToken) || Number(last.time?.created) || started;
    return {
      text: reply,
      thoughts,
      usage: {
        prompt_tokens: inputTokens,
        completion_tokens: outputTokens + reasoningTokens,
        total_tokens: inputTokens + outputTokens + reasoningTokens,
        completion_tokens_details: { reasoning_tokens: reasoningTokens },
        prompt_tokens_details: { cached_tokens: Number(tokens.cache?.read) || 0 },
      },
      model: model,
      modelVersion: model,
      elapsedMs: Date.now() - started,
      ttftMs: Math.max(0, firstToken - started),
      finish: last.finish || 'stop',
    };
  } finally {
    try {
      await call(`/api/session/${sessionID}`, { method: 'DELETE', timeoutMs: 10_000 });
    } catch { /* session cleanup is best-effort */ }
  }
}
