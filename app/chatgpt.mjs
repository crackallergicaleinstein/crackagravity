/**
 * ChatGPT source for the crackagravity app.
 *
 * Reads the Codex/ChatGPT OAuth pair out of ~/.codex/auth.json, talks to
 * https://chatgpt.com/backend-api/codex, and returns plain chat turns.
 *
 * The Codex harness ships four developer messages (harness prompt, skills
 * roster, multi-agent role, delegation policy) plus the project doc. None of
 * that reaches the backend from here: only the caller's messages are sent, so
 * a turn costs the conversation and nothing else.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import readline from 'node:readline';

const BASE = process.env.AGY_CHATGPT_BASE || 'https://chatgpt.com/backend-api/codex';
const CLIENT_VERSION = process.env.AGY_CHATGPT_CLIENT_VERSION || '0.180.0';
const TIMEOUT_MS = Number(process.env.AGY_CHATGPT_TIMEOUT_MS || 300_000);
const AUTH_FILE = process.env.AGY_CHATGPT_AUTH
  || path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'auth.json');

const MODEL_LABELS = {
  'gpt-6.3-astra': 'GPT-6.3-Astra',
  'gpt-6.2-astra': 'GPT-6.2-Astra',
  'gpt-6.2-sol': 'GPT-6.2-Sol',
  'gpt-6.1-terra': 'GPT-6.1 Terra',
  'gpt-6.1-sol': 'GPT-6.1-Sol',
  'gpt-6-astra': 'GPT-6-Astra',
  'gpt-6-sol': 'GPT-6-Sol',
  'gpt-6-luna': 'GPT-6-Luna',
  'gpt-5.6-luna': 'GPT-5.6-Luna',
  'gpt-5.6-sol': 'GPT-5.6-Sol',
  'gpt-5.6-terra': 'GPT-5.6-Terra',
  'gpt-5.5': 'GPT-5.5',
  'gpt-reserve': 'GPT-Reserve',
  'codex-auto-review': 'Codex Auto Review',
};

export class ChatGptError extends Error {
  constructor(message, { status = 502, code = 'chatgpt_error', body = null } = {}) {
    super(message);
    this.name = 'ChatGptError';
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

function decodeJwt(token) {
  try {
    const part = String(token || '').split('.')[1];
    if (!part) return null;
    const padded = part.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(part.length / 4) * 4, '=');
    return JSON.parse(Buffer.from(padded, 'base64').toString('utf8'));
  } catch {
    return null;
  }
}

/** Read the Codex auth file. Returns null when there is no usable ChatGPT session. */
export function credentials() {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(AUTH_FILE, 'utf8'));
  } catch {
    return null;
  }
  const tokens = raw?.tokens || {};
  if (!tokens.access_token) return null;
  const claims = decodeJwt(tokens.id_token) || {};
  const auth = claims['https://api.openai.com/auth'] || {};
  return {
    file: AUTH_FILE,
    authMode: raw.auth_mode || '',
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token || '',
    accountId: tokens.account_id || auth.chatgpt_account_id || '',
    email: claims.email || '',
    name: claims.name || '',
    plan: auth.chatgpt_plan_type || '',
    expiresAt: Number(claims.exp) ? new Date(Number(claims.exp) * 1000).toISOString() : '',
    lastRefresh: raw.last_refresh || '',
  };
}

/** Account block for the UI, without the tokens. */
export function account() {
  const cred = credentials();
  if (!cred) return { connected: false, file: AUTH_FILE };
  return {
    connected: true,
    file: cred.file,
    email: cred.email,
    name: cred.name,
    plan: cred.plan,
    accountId: cred.accountId,
    authMode: cred.authMode,
    expiresAt: cred.expiresAt,
    lastRefresh: cred.lastRefresh,
  };
}

function headers(cred) {
  return {
    authorization: `Bearer ${cred.accessToken}`,
    'chatgpt-account-id': cred.accountId,
    originator: 'codex_cli_rs',
    'user-agent': `codex_cli_rs/${CLIENT_VERSION} (Windows 10.0.22621; x86_64) dumb (codex_cli_rs; ${CLIENT_VERSION})`,
    'content-type': 'application/json',
    accept: 'text/event-stream',
  };
}

/** Model catalog from the ChatGPT backend, with the Codex client cache as fallback. */
export async function catalog({ signal } = {}) {
  const cred = credentials();
  if (!cred) throw new ChatGptError('no ChatGPT session in ~/.codex/auth.json', { status: 401, code: 'no_session' });

  let rows = [];
  try {
    const res = await fetch(`${BASE}/models?client_version=${encodeURIComponent(CLIENT_VERSION)}`, {
      headers: headers(cred),
      signal: signal || AbortSignal.timeout(20_000),
    });
    if (res.ok) {
      const body = await res.json();
      rows = Array.isArray(body?.models) ? body.models : Array.isArray(body?.data) ? body.data : [];
    } else if (res.status === 401 || res.status === 403) {
      throw new ChatGptError(`ChatGPT session rejected (${res.status})`, { status: 401, code: 'session_rejected' });
    }
  } catch (e) {
    if (e instanceof ChatGptError) throw e;
  }

  if (rows.length === 0) rows = cachedCatalog();

  const models = rows
    .map((row) => {
      const id = String(row.slug || row.id || row.model || '');
      if (!id) return null;
      const levels = (Array.isArray(row.supported_reasoning_levels) ? row.supported_reasoning_levels : [])
        .map((level) => String(level?.effort || level || '').toLowerCase())
        .filter(Boolean);
      return {
        id,
        name: row.display_name || MODEL_LABELS[id] || id,
        description: row.description || '',
        context: Number(row.context_window) || 272_000,
        maxOutput: Number(row.max_output_tokens) || 128_000,
        thinking: levels.length > 0,
        variants: levels,
        defaultEffort: String(row.default_reasoning_level || '').toLowerCase() || 'medium',
        hidden: row.visibility === 'hide' || row.visibility === 'hidden',
        priority: Number(row.priority) || 999,
      };
    })
    .filter(Boolean)
    .sort((a, b) => a.priority - b.priority);

  return { models, source: 'chatgpt', account: account() };
}

function cachedCatalog() {
  const cacheFile = path.join(path.dirname(AUTH_FILE), 'models_cache.json');
  try {
    const cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    return Array.isArray(cache?.models) ? cache.models : [];
  } catch {
    return [];
  }
}

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((part) => part && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n');
}

/**
 * Chat messages to Responses input items.
 *
 * `system` is deliberately not forwarded. The whole point of this source is
 * that the caller's own harness prompt does not ride along.
 */
function toInput(messages) {
  const input = [];
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!message || typeof message !== 'object') continue;
    if (message.role === 'system' || message.role === 'developer') continue;

    if (message.role === 'tool') {
      input.push({
        type: 'function_call_output',
        call_id: message.tool_call_id || 'call_0',
        output: contentText(message.content),
      });
      continue;
    }

    if (message.role === 'assistant') {
      const text = contentText(message.content);
      if (text) {
        input.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
      }
      for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
        const fn = call?.function;
        if (!fn?.name) continue;
        input.push({
          type: 'function_call',
          call_id: call.id || 'call_0',
          name: fn.name,
          arguments: typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {}),
        });
      }
      continue;
    }

    const text = contentText(message.content);
    if (text) input.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
  }
  return input;
}

function toTools(tools) {
  if (!Array.isArray(tools)) return [];
  const out = [];
  for (const tool of tools) {
    const fn = tool?.function || tool;
    if (!fn?.name) continue;
    out.push({
      type: 'function',
      name: fn.name,
      description: fn.description || '',
      parameters: fn.parameters || { type: 'object', properties: {} },
      strict: false,
    });
  }
  return out;
}

function usageFrom(u) {
  if (!u) return null;
  const input = Number(u.input_tokens ?? u.prompt_tokens ?? 0);
  const output = Number(u.output_tokens ?? u.completion_tokens ?? 0);
  return {
    prompt_tokens: input,
    completion_tokens: output,
    total_tokens: Number(u.total_tokens ?? input + output),
    completion_tokens_details: { reasoning_tokens: Number(u.output_tokens_details?.reasoning_tokens ?? u.completion_tokens_details?.reasoning_tokens ?? 0) },
    prompt_tokens_details: { cached_tokens: Number(u.input_tokens_details?.cached_tokens ?? u.prompt_tokens_details?.cached_tokens ?? 0) },
  };
}

/** Split an SSE byte stream into parsed `data:` payloads. */
async function* readSse(response) {
  if (!response.body) throw new ChatGptError('ChatGPT returned no body');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let sep;
    while ((sep = buffer.indexOf('\n\n')) >= 0) {
      const block = buffer.slice(0, sep);
      buffer = buffer.slice(sep + 2);
      for (const line of block.split('\n')) {
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (!data || data === '[DONE]') continue;
        try {
          yield JSON.parse(data);
        } catch { /* keep-alive or partial frame */ }
      }
    }
  }
}

/**
 * One chat turn against the ChatGPT backend.
 *
 * Returns { text, thoughts, toolCalls, usage, finish, model }. The caller's
 * system prompt is dropped before the request leaves this process.
 */
export async function chat({
  model,
  messages,
  thinking,
  thinkingBudget,
  temperature,
  tools,
  toolChoice,
  maxTokens,
  signal,
  timeoutMs = TIMEOUT_MS,
} = {}) {
  const cred = credentials();
  if (!cred) throw new ChatGptError('no ChatGPT session in ~/.codex/auth.json', { status: 401, code: 'no_session' });

  const input = toInput(messages);
  if (input.length === 0) throw new ChatGptError('messages contained no user content', { status: 400, code: 'empty_input' });

  const effort = String(thinking || '').toLowerCase();
  const body = {
    model: model || 'gpt-6.2-astra',
    stream: true,
    input,
    tool_choice: toolChoice || 'auto',
    parallel_tool_calls: false,
    store: false,
    include: ['reasoning.encrypted_content'],
    text: { verbosity: 'low' },
  };
  if (effort && effort !== 'off') body.reasoning = { effort, context: 'all_turns' };
  else if (Number(thinkingBudget) > 0) body.reasoning = { effort: 'medium', context: 'all_turns' };
  if (temperature !== undefined && temperature !== null && Number.isFinite(Number(temperature))) {
    body.temperature = Number(temperature);
  }
  if (Number(maxTokens) > 0) body.max_output_tokens = Number(maxTokens);
  const toolList = toTools(tools);
  if (toolList.length) body.tools = toolList;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new ChatGptError('ChatGPT timeout', { status: 504, code: 'timeout' })), timeoutMs);
  const onAbort = () => controller.abort(new ChatGptError('client disconnected', { status: 499, code: 'aborted' }));
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    const res = await fetch(`${BASE}/responses`, {
      method: 'POST',
      headers: headers(cred),
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      let parsed = null;
      try { parsed = JSON.parse(text); } catch { /* html error page */ }
      const message = parsed?.error?.message || parsed?.detail || text.slice(0, 400) || `ChatGPT ${res.status}`;
      throw new ChatGptError(message, { status: res.status, code: parsed?.error?.code || 'upstream_error', body: parsed });
    }

    let text = '';
    const thoughts = [];
    const toolCalls = [];
    let usage = null;
    let finish = 'stop';
    let modelVersion = model || '';
    let failure = null;

    for await (const event of readSse(res)) {
      const type = event?.type || '';
      if (type === 'response.output_text.delta') {
        text += event.delta || '';
      } else if (type === 'response.reasoning_summary_text.delta' || type === 'response.reasoning_text.delta') {
        thoughts.push(event.delta || '');
      } else if (type === 'response.output_item.done') {
        const item = event.item || {};
        if (item.type === 'function_call' && item.name) {
          toolCalls.push({
            id: item.call_id || item.id || `call_${toolCalls.length}`,
            name: item.name,
            arguments: item.arguments || '{}',
          });
        } else if (item.type === 'custom_tool_call' && item.name) {
          toolCalls.push({
            id: item.call_id || item.id || `call_${toolCalls.length}`,
            name: item.name,
            arguments: JSON.stringify({ input: item.input || '' }),
          });
        }
      } else if (type === 'response.completed' || type === 'response.done') {
        const response = event.response || {};
        usage = usageFrom(response.usage);
        modelVersion = response.model || modelVersion;
        if (response.status === 'incomplete') finish = 'length';
        for (const item of Array.isArray(response.output) ? response.output : []) {
          if (item.type === 'message' && !text) {
            text = (item.content || []).filter((part) => part?.type === 'output_text').map((part) => part.text).join('');
          }
        }
      } else if (type === 'response.failed') {
        failure = event.response?.error?.message || 'ChatGPT turn failed';
      } else if (type === 'error') {
        failure = event.error?.message || event.message || 'ChatGPT stream error';
      }
    }

    if (failure) throw new ChatGptError(failure, { status: 502, code: 'upstream_error' });
    if (!text && toolCalls.length === 0) throw new ChatGptError('ChatGPT returned no content', { status: 502, code: 'empty_response' });

    return {
      text,
      thoughts: thoughts.join(''),
      toolCalls,
      usage,
      finish: toolCalls.length ? 'tool_calls' : finish,
      model: modelVersion || model,
    };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/* ─────────────────────────── rate limits ─────────────────────────── */

/**
 * Codex does not put rate limits in the response stream, so the only honest
 * source is the app-server RPC `account/rateLimits/read`. That works whether
 * the desktop app is open or closed: a short-lived app-server is spawned here,
 * asked once, and killed. Result is cached because the spawn is not free.
 */
/**
 * Locate the Codex binary. The install directory is a content hash that changes
 * on every Codex update, so it is discovered, never assumed: env override first,
 * then any `codex.exe` under the known bin roots, then `codex` on PATH.
 */
const CODEX_BIN = process.env.AGY_CODEX_BIN || '';
const RATE_LIMIT_TTL_MS = Number(process.env.AGY_CHATGPT_LIMIT_TTL_MS || 120_000);
let rateLimitCache = { at: 0, value: null };
let codexBinCache = '';

function codexBinary() {
  if (codexBinCache) return codexBinCache;
  if (CODEX_BIN && fs.existsSync(CODEX_BIN)) {
    codexBinCache = CODEX_BIN;
    return codexBinCache;
  }

  const roots = [
    path.join(process.env.LOCALAPPDATA || '', 'OpenAI', 'Codex', 'bin'),
    path.join(process.env.APPDATA || '', 'OpenAI', 'Codex', 'bin'),
    path.join(process.env.ProgramFiles || '', 'OpenAI', 'Codex', 'bin'),
  ].filter(Boolean);

  for (const root of roots) {
    let entries = [];
    try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const candidate = path.join(root, entry.name, 'codex.exe');
      if (fs.existsSync(candidate)) {
        codexBinCache = candidate;
        return codexBinCache;
      }
    }
  }

  // Last resort: whatever `codex` resolves to on PATH.
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, process.platform === 'win32' ? 'codex.exe' : 'codex');
    if (fs.existsSync(candidate)) {
      codexBinCache = candidate;
      return codexBinCache;
    }
  }

  return '';
}

/** One RPC against a throwaway app-server. Resolves null on any failure. */
function appServerRequest(method, params, { timeoutMs = 25_000 } = {}) {
  const bin = codexBinary();
  if (!bin) return Promise.resolve(null);

  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(bin, ['app-server'], {
        env: process.env,
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true,
      });
    } catch {
      resolve(null);
      return;
    }

    const pending = new Map();
    let nextId = 1;
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.kill(); } catch { /* already gone */ }
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);

    const send = (id, method2, params2) => {
      try {
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: method2, params: params2 })}\n`);
      } catch { /* pipe closed */ }
    };

    readline.createInterface({ input: child.stdout }).on('line', (line) => {
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (msg.id !== undefined && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(msg.error.message || 'rpc error'));
        else entry.resolve(msg.result);
        return;
      }
      if (msg.method === 'remoteControl/status/changed') return;
    });

    child.on('error', () => finish(null));
    child.on('exit', () => finish(null));

    const call = (method2, params2) => new Promise((res, rej) => {
      const id = nextId++;
      pending.set(id, { resolve: res, reject: rej });
      send(id, method2, params2);
    });

    (async () => {
      try {
        await call('initialize', { clientInfo: { name: 'crackagravity', version: '0.1.0' }, capabilities: {} });
        finish(await call(method, params));
      } catch {
        finish(null);
      }
    })();
  });
}

function windowLabel(minutes) {
  const m = Number(minutes) || 0;
  if (!m) return 'window';
  if (m % 10080 === 0) return m === 10080 ? 'weekly' : `${m / 10080}w`;
  if (m % 1440 === 0) return `${m / 1440}d`;
  if (m % 60 === 0) return `${m / 60}h`;
  return `${m}m`;
}

/**
 * Real ChatGPT rate limits from the app-server, cached briefly.
 * Returns { primary, secondary, plan, credits } or null.
 */
export async function rateLimits() {
  const now = Date.now();
  if (rateLimitCache.value && now - rateLimitCache.at < RATE_LIMIT_TTL_MS) return rateLimitCache.value;

  const result = await appServerRequest('account/rateLimits/read', {});
  const snapshot = result?.rateLimitsByLimitId?.codex || result?.rateLimits || null;
  const value = snapshot ? {
    plan: snapshot.planType || '',
    primary: snapshot.primary || null,
    secondary: snapshot.secondary || null,
    credits: snapshot.credits || null,
    ordinaryUsageAllowed: result?.ordinaryUsageAllowed ?? null,
  } : null;

  rateLimitCache = { at: now, value };
  return value;
}

/** Quota view for the rail. Real windows from the app-server, never a guessed 100%. */
export async function quota() {
  const cred = credentials();
  if (!cred) {
    return [{
      displayName: 'ChatGPT',
      buckets: [{
        bucketId: 'session',
        displayName: 'Codex session',
        remainingFraction: 0,
        description: 'no ChatGPT session in ~/.codex/auth.json — sign in with Codex once',
      }],
    }];
  }

  const info = account();
  const buckets = [];
  const limits = await rateLimits().catch(() => null);

  if (limits) {
    for (const [key, window] of [['primary', limits.primary], ['secondary', limits.secondary]]) {
      if (!window) continue;
      const used = Math.max(0, Math.min(100, Number(window.usedPercent) || 0));
      buckets.push({
        bucketId: key,
        displayName: `${windowLabel(window.windowDurationMins)} window`,
        remainingFraction: (100 - used) / 100,
        resetTime: window.resetsAt ? new Date(Number(window.resetsAt) * 1000).toISOString() : undefined,
        description: `${used}% used of the ${windowLabel(window.windowDurationMins)} window`
          + (limits.plan ? ` · ${limits.plan} plan` : ''),
      });
    }
    if (limits.credits && limits.credits.unlimited === false && Number(limits.credits.balance) === 0) {
      buckets.push({
        bucketId: 'credits',
        displayName: 'Credits',
        remainingFraction: 0,
        description: 'no pay-as-you-go credits; included plan usage only',
      });
    }
  } else {
    // The RPC failed. Say so instead of inventing a number.
    buckets.push({
      bucketId: 'limits',
      displayName: 'Rate limits',
      remainingFraction: 0.5,
      description: 'unavailable — Codex app-server did not answer; limits unknown',
    });
  }

  if (info.plan && !limits) {
    buckets.push({
      bucketId: 'plan',
      displayName: 'Plan',
      remainingFraction: 1,
      description: `${info.plan} plan · ${info.email || 'account'}`,
    });
  }

  return [{ displayName: 'ChatGPT', buckets }];
}
