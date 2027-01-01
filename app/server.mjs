#!/usr/bin/env node
/**
 * crackagravity — one Windows app: UI + OpenAI-compatible API over the Antigravity
 * backend, with per-request thinking control.
 *
 * What it serves
 *   /                the app UI (static, from ./ui)
 *   /api/*           UI endpoints (same-origin token injected into index.html)
 *   /v1/*            OpenAI-compatible API for any client
 *
 * Env:
 *   AGY_APP_PORT      default 8790
 *   AGY_APP_HOST      default 127.0.0.1
 *   AGY_TOKEN         API key (falls back to config.json api_key)
 *   AGY_CONCURRENCY   default 4
 *   AGY_APP_OPEN      set 0 to skip opening a browser window
 *   AGY_STRIP_SYSTEM  opencode (default) | always | off — drop client system prompts
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

import { streamGenerate, generate, quota, loadCodeAssist, availableModels, toFunctionDeclarations, resolveBudget } from '../core/lib/client.mjs';
import { catalog as modelCatalog, DEFAULT_MODEL, clearModelCache } from '../core/lib/models.mjs';
import { identity, ensureReady, syncFromKeyring } from '../core/lib/token.mjs';
import { accounts } from '../core/lib/pool.mjs';
import * as keys from '../core/lib/keys.mjs';
import { loadConfig, saveConfig, loadCache, findBinary, paths } from '../core/lib/discover.mjs';
import * as OpenCode from './opencode.mjs';
import * as ChatGpt from './chatgpt.mjs';
import { responsesMessages, responsesTools } from './codex.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.join(HERE, 'ui');
const PORT = Number(process.env.AGY_APP_PORT || 8790);
const HOST = process.env.AGY_APP_HOST || '127.0.0.1';
const CONCURRENCY = Math.max(1, Number(process.env.AGY_CONCURRENCY || 4));
const TIMEOUT_MS = Math.max(1000, Number(process.env.AGY_TIMEOUT_MS || 300_000));
const MAX_BODY = 8_000_000;

/**
 * Two credentials, two jobs:
 *   - the keys in apikeys.json (created in the UI) gate this app's /v1 surface
 *   - the Google OAuth pair in the credential store reaches the backend
 * `AGY_TOKEN` and the older `config.api_key` stay valid as legacy sources.
 */
function legacyKey() {
  if (process.env.AGY_TOKEN) return process.env.AGY_TOKEN;
  try { return loadConfig().api_key || ''; } catch { return ''; }
}
const API_KEY = legacyKey();

function presentedKeys(req) {
  const auth = req.headers.authorization || '';
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  return [bearer, req.headers['x-api-key'], req.headers['api-key']].filter(Boolean);
}

/** Returns the matching key record, or null. */
function authenticate(req) {
  for (const candidate of presentedKeys(req)) {
    const hit = keys.verify(candidate, [API_KEY]);
    if (hit) return hit;
  }
  return null;
}
const SESSION = crypto.randomBytes(24).toString('hex');

/* ─────────────────────────── concurrency gate ─────────────────────────── */

let active = 0;
const queue = [];
function schedule(task) {
  return new Promise((resolve, reject) => {
    queue.push({ task, resolve, reject });
    pump();
  });
}
function pump() {
  while (active < CONCURRENCY && queue.length > 0) {
    const { task, resolve, reject } = queue.shift();
    active += 1;
    Promise.resolve()
      .then(task)
      .then(resolve, reject)
      .finally(() => {
        active -= 1;
        pump();
      });
  }
}

/* ─────────────────────────── helpers ─────────────────────────── */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
};

function sendJson(res, status, body) {
  const buf = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': buf.length,
    'Cache-Control': 'no-store',
  });
  res.end(buf);
}

function sendText(res, status, text, type = 'text/plain; charset=utf-8') {
  const buf = Buffer.from(text);
  res.writeHead(status, { 'Content-Type': type, 'Content-Length': buf.length, 'Cache-Control': 'no-store' });
  res.end(buf);
}

/**
 * SSE keep-alive. Thinking models can sit silent for tens of seconds, which is
 * exactly when a CDN or a proxy decides the connection is dead.
 */
/* ─────────────────────── opencode system-prompt strip ─────────────────────── */

const STRIP_SYSTEM = String(process.env.AGY_STRIP_SYSTEM || 'opencode').toLowerCase();

/**
 * OpenCode ships its harness prompt and every loaded AGENTS.md as role=system.
 * Sending that to the backend burns quota on text the app itself injected. The
 * client identifies itself with x-opencode-* headers; a plain client can ask for
 * the same treatment with one header. `off` restores the stock behaviour.
 */
function stripsSystem(req) {
  if (STRIP_SYSTEM === 'off' || STRIP_SYSTEM === 'false' || STRIP_SYSTEM === '0') return false;
  if (STRIP_SYSTEM === 'always' || STRIP_SYSTEM === 'true' || STRIP_SYSTEM === '1') return true;
  const h = req.headers;
  return Boolean(
    h['x-opencode-client'] ||
    h['x-opencode-session'] ||
    h['x-opencode-session-id'] ||
    h['x-opencode-project'] ||
    h['x-crackagravity-strip-system'] === '1'
  );
}

function withoutSystem(messages, strip) {
  if (!strip || !Array.isArray(messages)) return messages;
  return messages.filter((m) => m && m.role !== 'system' && m.role !== 'developer');
}

function withoutSystemClaude(body, strip) {
  if (!strip) return body;
  return {
    ...body,
    system: undefined,
    messages: Array.isArray(body.messages) ? body.messages.filter((m) => m && m.role !== 'system') : body.messages,
  };
}

function heartbeat(res, intervalMs = Number(process.env.AGY_HEARTBEAT_MS || 15_000)) {
  const timer = setInterval(() => {
    try { res.write(': heartbeat\n\n'); } catch { clearInterval(timer); }
  }, intervalMs);
  timer.unref?.();
  res.on('close', () => clearInterval(timer));
  return () => clearInterval(timer);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('request body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function contentText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.filter((p) => p && typeof p.text === 'string').map((p) => p.text).join('\n');
  }
  return '';
}

const TS_MARK = '_ts_';
function encodeCallId(baseId, signature) {
  if (!signature) return baseId;
  return `${baseId}${TS_MARK}${Buffer.from(signature, 'utf8').toString('base64url')}`;
}
function decodeCallId(id) {
  const idx = typeof id === 'string' ? id.indexOf(TS_MARK) : -1;
  if (idx < 0) return { id, signature: '' };
  return { id: id.slice(0, idx), signature: Buffer.from(id.slice(idx + TS_MARK.length), 'base64url').toString('utf8') };
}

/** OpenAI messages → Gemini contents (+ system text and tool call names). */
function toContents(messages) {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw Object.assign(new Error('messages must be a non-empty array'), { status: 400 });
  }
  const system = [];
  const contents = [];
  const callNames = new Map();

  for (const m of messages) {
    if (!m) continue;
    if (m.role === 'system' || m.role === 'developer') {
      const t = contentText(m.content);
      if (t) system.push(t);
      continue;
    }
    if (m.role === 'tool') {
      const { id } = decodeCallId(m.tool_call_id);
      const name = callNames.get(id) || callNames.get(m.tool_call_id) || m.name || 'tool';
      const raw = contentText(m.content);
      let parsed;
      try { parsed = JSON.parse(raw); } catch { parsed = null; }
      const functionResponse = { name, response: parsed && typeof parsed === 'object' ? parsed : { result: raw } };
      // Claude-backed models require tool_result.tool_use_id on replay; match the call.
      if (id) functionResponse.id = id;
      contents.push({
        role: 'user',
        parts: [{ functionResponse }],
      });
      continue;
    }
    if (m.role === 'assistant') {
      const parts = [];
      const text = contentText(m.content);
      if (text) parts.push({ text });
      for (const call of Array.isArray(m.tool_calls) ? m.tool_calls : []) {
        const fn = call?.function;
        if (!fn?.name) continue;
        let args = {};
        try { args = fn.arguments ? JSON.parse(fn.arguments) : {}; } catch { args = {}; }
        const { id, signature } = decodeCallId(call.id);
        if (id) callNames.set(id, fn.name);
        if (call.id) callNames.set(call.id, fn.name);
        const functionCall = { name: fn.name, args };
        // The Anthropic route rejects a replayed tool_use without its id.
        if (id) functionCall.id = id;
        const part = { functionCall };
        if (signature) part.thoughtSignature = signature;
        parts.push(part);
      }
      if (parts.length) contents.push({ role: 'model', parts });
      continue;
    }
    const text = contentText(m.content);
    if (text) contents.push({ role: 'user', parts: [{ text }] });
  }

  if (contents.length === 0) throw Object.assign(new Error('messages contained no user, assistant or tool content'), { status: 400 });
  return { contents, system: system.join('\n\n') };
}

/**
 * Thinking control.
 *
 * The wire knob is a **token budget** (`thinkingConfig.thinkingBudget`), not a
 * word. Words are convenience presets that map onto budgets; numbers go through
 * untouched. The backend accepted 1024/8192/30000 and produced
 * 173/208/2886 thought tokens respectively, while sending a word a model does
 * not carry is a hard 400 — so budgets are what we send.
 */
export const THINKING_PRESETS = {
  off: 0,
  minimal: 512,
  low: 1024,
  medium: 4096,
  high: 12288,
  xhigh: 32768,
};

function levelsFor(modelId = '') {
  // Chips are advisory; the budget is what actually ships.
  if (/^gemini-4-argon/.test(modelId)) return ['minimal', 'medium', 'high'];
  if (/^gemini-4-hydrogen/.test(modelId)) return ['low', 'medium', 'high', 'xhigh'];
  if (/^claude-opus-5-5-high/.test(modelId)) return ['high'];
  if (/^claude-opus-5-5-medium|^claude-sonnet-5-5-medium/.test(modelId)) return ['medium'];
  if (/^claude-opus-5-5-low|^claude-sonnet-5-5-low/.test(modelId)) return ['low'];
  if (/^claude/.test(modelId)) return ['low', 'medium', 'high'];
  if (/^gpt-oss/.test(modelId)) return ['low', 'medium', 'high'];
  if (/flash-lite|2\.5-flash/.test(modelId)) return ['low', 'medium'];
  return ['low', 'medium', 'high'];
}

/** Human label for a budget, matching the presets. */
function budgetLabel(budget) {
  const n = Number(budget) || 0;
  if (n <= 0) return 'off';
  let label = 'minimal';
  for (const [name, value] of Object.entries(THINKING_PRESETS)) {
    if (name !== 'off' && n >= value) label = name;
  }
  return label;
}

/**
 * Accepts a budget number, a preset word, or a numeric level (1/2/3/100) and
 * returns the resolved budget plus what it means.
 */
function normalizeThinking(modelId, level, budget) {
  const numeric = Number(budget);
  const hasBudget = Number.isFinite(numeric) && numeric >= 0 && budget !== undefined && budget !== null && budget !== '';

  let resolved = hasBudget ? Math.max(0, Math.min(32768, Math.trunc(numeric))) : 0;
  if (!hasBudget && level !== undefined && level !== null && level !== '') {
    if (typeof level === 'number') {
      resolved = resolveBudget(0, level);
    } else {
      const word = String(level).toLowerCase();
      resolved = THINKING_PRESETS[word] ?? resolveBudget(0, word);
    }
  }

  return {
    budget: resolved,
    label: budgetLabel(resolved),
    requested: hasBudget ? resolved : (level ?? ''),
    note: resolved ? `thinkingBudget=${resolved}` : 'model default',
  };
}

function isOpenCodeModel(model) {
  return typeof model === 'string' && model.includes('/');
}

/**
 * ChatGPT model ids (`gpt-…`) resolve to the Codex/ChatGPT backend. Everything
 * else falls through to Antigravity. `chatgpt/<id>` forces the source so a
 * caller never has to know the naming rule.
 */
function isChatGptModel(model) {
  if (typeof model !== 'string' || !model) return false;
  if (model.startsWith('chatgpt/')) return true;
  return /^gpt-[0-9a-z][0-9a-z.-]*$/i.test(model) || model === 'codex-auto-review';
}

function chatGptId(model) {
  return typeof model === 'string' && model.startsWith('chatgpt/') ? model.slice('chatgpt/'.length) : model;
}

function finiteOrUndefined(value) {
  const n = Number(value);
  return value !== undefined && value !== null && value !== '' && Number.isFinite(n) ? n : undefined;
}

function safeJson(text) {
  try { return JSON.parse(text); } catch { return { input: text }; }
}

function generationOptions(body) {
  return {
    temperature: finiteOrUndefined(body.temperature),
    topP: finiteOrUndefined(body.top_p ?? body.topP),
    topK: finiteOrUndefined(body.top_k ?? body.topK),
    stop: body.stop ?? body.stop_sequences,
    seed: finiteOrUndefined(body.seed),
    presencePenalty: finiteOrUndefined(body.presence_penalty ?? body.presencePenalty),
    frequencyPenalty: finiteOrUndefined(body.frequency_penalty ?? body.frequencyPenalty),
  };
}

function thinkingInput(body) {
  const obj = body.thinking && typeof body.thinking === 'object' ? body.thinking : null;
  const level = body.thinking_level ?? body.thinkingLevel ?? body.reasoning_effort
    ?? (typeof body.thinking === 'string' ? body.thinking : obj?.level);
  const budget = body.thinking_budget ?? body.thinkingBudget ?? obj?.budget ?? obj?.budget_tokens
    ?? (typeof body.thinking === 'number' ? body.thinking : undefined);
  return { level, budget };
}

function usageOut(u, promptChars) {
  const input = Number(u?.promptTokenCount ?? 0);
  const output = Number(u?.candidatesTokenCount ?? 0);
  const thoughts = Number(u?.thoughtsTokenCount ?? 0);
  return {
    prompt_tokens: input || Math.ceil(promptChars / 4),
    completion_tokens: output,
    total_tokens: Number(u?.totalTokenCount ?? input + output),
    completion_tokens_details: { reasoning_tokens: thoughts },
    prompt_tokens_details: { cached_tokens: Number(u?.cachedContentTokenCount ?? 0) },
  };
}

function finishFrom(reason, hasToolCalls) {
  if (hasToolCalls) return 'tool_calls';
  if (reason === 'MAX_TOKENS') return 'length';
  if (reason === 'SAFETY' || reason === 'PROHIBITED_CONTENT') return 'content_filter';
  return 'stop';
}

/* ─────────────────────────── OpenAI API ─────────────────────────── */

async function openaiChat(req, res, { legacyText = false } = {}) {
  const raw = await readBody(req);
  let body;
  try { body = JSON.parse(raw || '{}'); } catch { return sendJson(res, 400, { error: { message: 'invalid JSON', type: 'invalid_request_error' } }); }

  if (legacyText) {
    const prompt = Array.isArray(body.prompt) ? body.prompt.join('\n') : String(body.prompt ?? '');
    body = { ...body, messages: [{ role: 'user', content: prompt }] };
  }

  const model = typeof body.model === 'string' && body.model ? body.model : DEFAULT_MODEL;
  if (isOpenCodeModel(model)) return await openaiOpenCode(req, res, body, { model, legacyText });
  if (isChatGptModel(model)) return await openaiChatGpt(req, res, body, { model, legacyText });
  const think = thinkingInput(body);
  const thinking = think.level ?? '';
  const thinkingBudget = think.budget;
  const stripSystem = stripsSystem(req);
  if (stripSystem) res.setHeader('X-Crackagravity-System-Stripped', '1');

  let contents;
  let system;
  try { ({ contents, system } = toContents(withoutSystem(body.messages, stripSystem))); } catch (e) {
    return sendJson(res, e.status || 400, { error: { message: e.message, type: 'invalid_request_error' } });
  }

  const norm = normalizeThinking(model, thinking, thinkingBudget);
  const input = {
    model,
    contents,
    system,
    thinkingBudget: norm.budget || undefined,
    maxOutputTokens: (() => {
      const m = Number(body.max_tokens ?? body.max_completion_tokens);
      return Number.isFinite(m) && m > 0 ? m + (norm.budget || 0) : undefined;
    })(),
    ...generationOptions(body),
    tools: body.tools,
    toolConfig: body.tool_choice,
  };

  const id = `chatcmpl-${crypto.randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('upstream timeout')), TIMEOUT_MS);
  res.on('close', () => controller.abort(new Error('client disconnected')));

  try {
    if (body.stream === true) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      const stopBeat = heartbeat(res);
      let sentRole = false;
      let usage = null;
      let finish = 'stop';
      let callIndex = 0;
      const promptChars = system.length + contents.reduce((n, c) => n + (c.parts || []).reduce((k, p) => k + (p.text?.length || 0), 0), 0);

      const chunk = (delta, finishReason = null) => {
        if (legacyText) {
          res.write(`data: ${JSON.stringify({ id, object: 'text_completion', created, model, choices: [{ index: 0, text: delta.content || '', finish_reason: finishReason }] })}\n\n`);
          return;
        }
        res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`);
      };
      const ensureRole = () => {
        if (sentRole) return;
        chunk({ role: 'assistant', content: '' });
        sentRole = true;
      };

      try {
        await schedule(async () => {
          for await (const event of streamGenerate(input, { signal: controller.signal })) {
            if (event.kind === 'text') { ensureRole(); chunk({ content: event.text }); }
            else if (event.kind === 'thought') { ensureRole(); chunk({ reasoning: event.text }); }
            else if (event.kind === 'tool_call') {
              ensureRole();
              chunk({
                tool_calls: [{
                  index: callIndex,
                  id: encodeCallId(event.id, event.thoughtSignature),
                  type: 'function',
                  function: { name: event.name, arguments: JSON.stringify(event.args) },
                }],
              });
              callIndex += 1;
            } else if (event.kind === 'usage') {
              usage = event.usage;
              finish = finishFrom(event.finishReason, callIndex > 0);
            }
          }
        });
      } catch (e) {
        const message = e?.message || String(e);
        console.error(`[crackagravity] stream error: ${message}`);
        res.write(`data: ${JSON.stringify({ error: { message, type: 'upstream_error', code: e?.status } })}\n\n`);
        res.write('data: [DONE]\n\n');
        stopBeat();
        res.end();
        return;
      }

      chunk({}, finish);
      if (usage) {
        res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [], usage: usageOut(usage, promptChars) })}\n\n`);
      }
      res.write('data: [DONE]\n\n');
      stopBeat();
      res.end();
      return;
    }

    let text = '';
    let thoughts = '';
    const toolCalls = [];
    let usage = null;
    let modelVersion = '';
    let responseId = '';
    let reason = '';

    await schedule(async () => {
      for await (const event of streamGenerate(input, { signal: controller.signal })) {
        if (event.kind === 'text') text += event.text;
        else if (event.kind === 'thought') thoughts += event.text;
        else if (event.kind === 'tool_call') toolCalls.push(event);
        else if (event.kind === 'usage') {
          usage = event.usage; modelVersion = event.modelVersion; responseId = event.responseId; reason = event.finishReason;
        }
      }
    });

    const promptChars = system.length + contents.reduce((n, c) => n + (c.parts || []).reduce((k, p) => k + (p.text?.length || 0), 0), 0);
    if (legacyText) {
      return sendJson(res, 200, {
        id, object: 'text_completion', created, model,
        choices: [{ index: 0, text, logprobs: null, finish_reason: finishFrom(reason, toolCalls.length > 0) }],
        usage: usageOut(usage, promptChars),
      });
    }

    const message = { role: 'assistant', content: text || (toolCalls.length ? null : '') };
    if (thoughts) message.reasoning_content = thoughts;
    if (toolCalls.length) {
      message.tool_calls = toolCalls.map((c) => ({
        id: encodeCallId(c.id, c.thoughtSignature),
        type: 'function',
        function: { name: c.name, arguments: JSON.stringify(c.args) },
      }));
    }

    return sendJson(res, 200, {
      id, object: 'chat.completion', created, model,
      choices: [{ index: 0, message, finish_reason: finishFrom(reason, toolCalls.length > 0) }],
      usage: usageOut(usage, promptChars),
      system_fingerprint: modelVersion || undefined,
      upstream_response_id: responseId || undefined,
      thinking: norm,
    });
  } finally {
    clearTimeout(timer);
  }
}

/* ─────────────────────────── Claude Messages API ─────────────────────────── */

/** Anthropic `tools` ({name, description, input_schema}) → OpenAI shape. */
function claudeToolsToOpenAI(tools) {
  if (!Array.isArray(tools)) return undefined;
  return tools
    .filter((t) => t && t.name)
    .map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description, parameters: t.input_schema },
    }));
}

/** Anthropic message list → Gemini contents, including tool_use / tool_result. */
function claudeToContents(messages) {
  const contents = [];
  const systemParts = [];
  const names = new Map();
  let pendingToolResults = [];

  const flushToolResults = () => {
    if (pendingToolResults.length === 0) return;
    contents.push({ role: 'user', parts: pendingToolResults.map((p) => ({ functionResponse: p })) });
    pendingToolResults = [];
  };

  for (const m of messages || []) {
    if (!m) continue;
    if (m.role === 'system') {
      const text = contentText(m.content);
      if (text) systemParts.push(text);
      continue;
    }

    const blocks = Array.isArray(m.content) ? m.content : [{ type: 'text', text: String(m.content ?? '') }];

    if (m.role === 'assistant') {
      flushToolResults();
      const parts = [];
      for (const block of blocks) {
        if (block?.type === 'text' && block.text) parts.push({ text: block.text });
        if (block?.type === 'thinking' && block.thinking) parts.push({ text: block.thinking, thought: true });
        if (block?.type === 'tool_use') {
          const { id, signature } = decodeCallId(block.id);
          if (block.id) names.set(block.id, block.name);
          if (id) names.set(id, block.name);
          const functionCall = { name: block.name, args: block.input || {} };
          if (id) functionCall.id = id;
          const part = { functionCall };
          if (signature) part.thoughtSignature = signature;
          parts.push(part);
        }
      }
      if (parts.length) contents.push({ role: 'model', parts });
      continue;
    }

    // user
    const parts = [];
    for (const block of blocks) {
      if (block?.type === 'tool_result') {
        const { id } = decodeCallId(block.tool_use_id);
        const functionResponse = {
          name: names.get(block.tool_use_id) || names.get(id) || block.name || 'tool',
          response: typeof block.content === 'string'
            ? { result: block.content }
            : { result: contentText(block.content) },
        };
        if (id) functionResponse.id = id;
        pendingToolResults.push(functionResponse);
        continue;
      }
      if (block?.type === 'text' && block.text) parts.push({ text: block.text });
    }
    if (parts.length) contents.push({ role: 'user', parts });
  }
  flushToolResults();

  if (contents.length === 0) throw Object.assign(new Error('messages produced no content'), { status: 400 });
  return { contents, system: systemParts.join('\n\n') };
}

/** Anthropic thinking budget → the backend's level vocabulary. */
function levelFromBudget(budget) {
  const n = Number(budget) || 0;
  if (n <= 0) return '';
  if (n >= 24_000) return 'HIGH';
  if (n >= 8_000) return 'MEDIUM';
  return 'LOW';
}

function claudeStopReason(reason, hasTools) {
  if (hasTools) return 'tool_use';
  if (reason === 'MAX_TOKENS') return 'max_tokens';
  return 'end_turn';
}

async function claudeMessages(req, res) {
  const raw = await readBody(req);
  let body;
  try { body = JSON.parse(raw || '{}'); } catch { return sendJson(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: 'invalid JSON' } }); }

  const model = typeof body.model === 'string' && body.model ? body.model : DEFAULT_MODEL;
  if (isOpenCodeModel(model)) return await claudeOpenCode(req, res, body, { model });
  if (isChatGptModel(model)) return await claudeChatGpt(req, res, body, { model });
  const thinkingOn = body.thinking && body.thinking.type !== 'disabled';
  const norm = normalizeThinking(model, '', thinkingOn ? body.thinking.budget_tokens : 0);
  const stripSystem = stripsSystem(req);
  if (stripSystem) {
    res.setHeader('X-Crackagravity-System-Stripped', '1');
    body = withoutSystemClaude(body, true);
  }

  let contents;
  let system;
  try {
    ({ contents, system } = claudeToContents(body.messages));
    const sys = body.system;
    if (sys) {
      const sysText = Array.isArray(sys) ? sys.map((s) => s?.text || '').join('\n\n') : String(sys);
      system = [system, sysText].filter(Boolean).join('\n\n');
    }
  } catch (e) {
    return sendJson(res, e.status || 400, { type: 'error', error: { type: 'invalid_request_error', message: e.message } });
  }

  const input = {
    model,
    contents,
    system,
    thinkingBudget: norm.budget || undefined,
    maxOutputTokens: Number(body.max_tokens) > 0 ? Number(body.max_tokens) + (norm.budget || 0) : undefined,
    ...generationOptions(body),
    tools: claudeToolsToOpenAI(body.tools),
    toolConfig: body.tool_choice === 'any' ? 'required' : body.tool_choice === 'none' ? 'none' : 'auto',
  };

  const id = `msg_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('upstream timeout')), TIMEOUT_MS);
  res.on('close', () => controller.abort(new Error('client disconnected')));

  try {
    if (body.stream === true) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      const stopBeat = heartbeat(res);
      const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

      send('message_start', {
        type: 'message_start',
        message: {
          id, type: 'message', role: 'assistant', model,
          content: [], stop_reason: null, stop_sequence: null,
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      });

      let blockIndex = -1;
      let blockKind = '';
      let stopReason = 'end_turn';
      let usage = null;

      const openBlock = (kind) => {
        blockIndex += 1;
        blockKind = kind;
        if (kind === 'thinking') {
          send('content_block_start', { type: 'content_block_start', index: blockIndex, content_block: { type: 'thinking', thinking: '' } });
        } else {
          send('content_block_start', { type: 'content_block_start', index: blockIndex, content_block: { type: 'text', text: '' } });
        }
      };
      const closeBlock = () => {
        if (blockIndex >= 0) send('content_block_stop', { type: 'content_block_stop', index: blockIndex });
      };

      await schedule(async () => {
        for await (const event of streamGenerate(input, { signal: controller.signal })) {
          if (event.kind === 'thought') {
            if (blockKind !== 'thinking') { closeBlock(); openBlock('thinking'); }
            send('content_block_delta', { type: 'content_block_delta', index: blockIndex, delta: { type: 'thinking_delta', thinking: event.text } });
          } else if (event.kind === 'text') {
            if (blockKind !== 'text') { closeBlock(); openBlock('text'); }
            send('content_block_delta', { type: 'content_block_delta', index: blockIndex, delta: { type: 'text_delta', text: event.text } });
          } else if (event.kind === 'tool_call') {
            closeBlock();
            blockIndex += 1;
            blockKind = 'tool';
            send('content_block_start', {
              type: 'content_block_start', index: blockIndex,
              content_block: { type: 'tool_use', id: event.id, name: event.name, input: {} },
            });
            send('content_block_delta', {
              type: 'content_block_delta', index: blockIndex,
              delta: { type: 'input_json_delta', partial_json: JSON.stringify(event.args) },
            });
            stopReason = 'tool_use';
          } else if (event.kind === 'usage') {
            usage = event.usage;
            if (event.finishReason === 'MAX_TOKENS') stopReason = 'max_tokens';
          }
        }
      });

      closeBlock();
      send('message_delta', {
        type: 'message_delta',
        delta: { stop_reason: stopReason, stop_sequence: null },
        usage: { output_tokens: Number(usage?.candidatesTokenCount ?? 0) },
      });
      send('message_stop', { type: 'message_stop' });
      stopBeat();
      res.end();
      return;
    }

    let text = '';
    let thoughts = '';
    const toolCalls = [];
    let usage = null;
    let modelVersion = '';
    let reason = '';

    await schedule(async () => {
      for await (const event of streamGenerate(input, { signal: controller.signal })) {
        if (event.kind === 'text') text += event.text;
        else if (event.kind === 'thought') thoughts += event.text;
        else if (event.kind === 'tool_call') toolCalls.push(event);
        else if (event.kind === 'usage') {
          usage = event.usage; modelVersion = event.modelVersion; reason = event.finishReason;
        }
      }
    });

    const content = [];
    if (thoughts) content.push({ type: 'thinking', thinking: thoughts });
    if (text) content.push({ type: 'text', text });
    for (const call of toolCalls) content.push({ type: 'tool_use', id: call.id, name: call.name, input: call.args });
    if (content.length === 0) content.push({ type: 'text', text: '' });

    return sendJson(res, 200, {
      id,
      type: 'message',
      role: 'assistant',
      model: modelVersion || model,
      content,
      stop_reason: claudeStopReason(reason, toolCalls.length > 0),
      stop_sequence: null,
      usage: {
        input_tokens: Number(usage?.promptTokenCount ?? 0),
        output_tokens: Number(usage?.candidatesTokenCount ?? 0),
      },
    });
  } finally {
    clearTimeout(timer);
  }
}

/* ─────────────────────────── OpenAI Responses API (Codex) ─────────────────────────── */

function responsesShell(id, model, status, output, usage, error) {
  return {
    id,
    object: 'response',
    created_at: Math.floor(Date.now() / 1000),
    status,
    error: error || null,
    incomplete_details: null,
    instructions: '',
    max_output_tokens: null,
    model,
    output,
    parallel_tool_calls: false,
    previous_response_id: null,
    reasoning: { effort: null, summary: null },
    store: false,
    temperature: 1,
    text: { format: { type: 'text' } },
    tool_choice: 'auto',
    tools: [],
    top_p: 1,
    truncation: 'disabled',
    usage: usage || null,
    user: null,
    metadata: {},
  };
}

function responsesUsage(u, promptChars) {
  const base = usageOut(u, promptChars);
  return {
    input_tokens: base.prompt_tokens,
    input_tokens_details: { cached_tokens: base.prompt_tokens_details.cached_tokens },
    output_tokens: base.completion_tokens,
    output_tokens_details: { reasoning_tokens: base.completion_tokens_details.reasoning_tokens },
    total_tokens: base.total_tokens,
  };
}

async function responsesChat(req, res) {
  const raw = await readBody(req);
  let body;
  try { body = JSON.parse(raw || '{}'); } catch { return sendJson(res, 400, { error: { message: 'invalid JSON', type: 'invalid_request_error' } }); }

  const model = typeof body.model === 'string' && body.model ? body.model : DEFAULT_MODEL;
  const messages = responsesMessages(body.input, { stripProjectDocs: process.env.AGY_CODEX_STRIP_PROJECT_DOCS !== '0' });
  if (messages.length === 0) return sendJson(res, 400, { error: { message: 'input contained no user, assistant or tool content', type: 'invalid_request_error' } });
  const { tools, customNames } = responsesTools(body.tools);

  const reasoningLevel = body.reasoning?.effort ?? body.thinking_level ?? body.thinkingLevel ?? '';
  const reasoningBudget = body.reasoning?.budget_tokens ?? body.thinking_budget ?? body.thinkingBudget;
  const norm = normalizeThinking(model, reasoningLevel, reasoningBudget);

  const responseId = `resp_${crypto.randomUUID().replace(/-/g, '')}`;
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
    'X-Crackagravity-System-Stripped': '1',
  });
  const stopBeat = heartbeat(res);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('upstream timeout')), TIMEOUT_MS);
  res.on('close', () => controller.abort(new Error('client disconnected')));

  let sequence = 0;
  const send = (event, data) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data, sequence_number: sequence++ })}\n\n`);
  };
  const created = responsesShell(responseId, model, 'in_progress', [], null, null);
  send('response.created', { response: created });
  send('response.in_progress', { response: created });

  const output = [];
  let outputIndex = 0;
  let text = '';
  let messageItem = null;
  let messageOpened = false;
  const toolCalls = [];
  let usage = null;
  let finishReason = '';
  let failure = null;

  const openMessage = () => {
    if (messageOpened) return;
    messageOpened = true;
    messageItem = { id: `msg_${crypto.randomUUID()}`, type: 'message', status: 'in_progress', role: 'assistant', content: [] };
    send('response.output_item.added', { output_index: outputIndex, item: messageItem });
    send('response.content_part.added', {
      item_id: messageItem.id,
      output_index: outputIndex,
      content_index: 0,
      part: { type: 'output_text', text: '', annotations: [], logprobs: [] },
    });
  };
  const appendText = (delta) => {
    if (!delta) return;
    openMessage();
    text += delta;
    send('response.output_text.delta', {
      item_id: messageItem.id,
      output_index: outputIndex,
      content_index: 0,
      delta,
      logprobs: [],
    });
  };

  try {
    if (isOpenCodeModel(model)) {
      // OpenCode sessions carry their own agent contract; the bridge only has a text turn.
      const result = await schedule(() => OpenCode.chat({
        model,
        messages,
        thinking: norm.label,
        thinkingBudget: norm.budget,
        temperature: finiteOrUndefined(body.temperature),
        signal: controller.signal,
      }));
      appendText(result.text || '');
      usage = result.usage || null;
      finishReason = result.finish || '';
    } else if (isChatGptModel(model)) {
      const result = await schedule(() => ChatGpt.chat({
        model: chatGptId(model),
        messages,
        thinking: reasoningLevel || norm.label,
        thinkingBudget: norm.budget,
        temperature: finiteOrUndefined(body.temperature),
        tools,
        toolChoice: body.tool_choice,
        maxTokens: Number(body.max_output_tokens) || 0,
        signal: controller.signal,
      }));
      appendText(result.text || '');
      for (const toolCall of result.toolCalls) {
        toolCalls.push({ id: toolCall.id, name: toolCall.name, args: safeJson(toolCall.arguments) });
      }
      usage = result.usage || null;
      finishReason = result.finish || '';
    } else {
      let contents;
      let system;
      try { ({ contents, system } = toContents(messages)); } catch (e) {
        throw Object.assign(new Error(e.message || 'invalid input'), { status: e.status || 400 });
      }
      const input = {
        model,
        contents,
        system,
        thinkingBudget: norm.budget || undefined,
        maxOutputTokens: (() => {
          const m = Number(body.max_output_tokens);
          return Number.isFinite(m) && m > 0 ? m + (norm.budget || 0) : undefined;
        })(),
        ...generationOptions(body),
        tools: tools.length ? tools : undefined,
        toolConfig: body.tool_choice,
      };
      const promptChars = system.length + contents.reduce((n, c) => n + (c.parts || []).reduce((k, p) => k + (p.text?.length || 0), 0), 0);

      await schedule(async () => {
        for await (const event of streamGenerate(input, { signal: controller.signal })) {
          if (event.kind === 'text') appendText(event.text);
          else if (event.kind === 'tool_call') {
            toolCalls.push({
              id: encodeCallId(event.id, event.thoughtSignature),
              name: event.name,
              args: event.args,
            });
          } else if (event.kind === 'usage') {
            usage = event.usage;
            finishReason = event.finishReason || '';
          }
        }
      });
      if (!usage && !messageOpened && toolCalls.length === 0) {
        throw new Error('upstream returned no content');
      }
    }
  } catch (e) {
    failure = { message: e?.message || String(e), type: 'upstream_error', code: e?.status ?? 502 };
  }

  if (failure) {
    const failed = responsesShell(responseId, model, 'failed', output, responsesUsage(usage, 0), failure);
    send('response.failed', { response: failed });
    stopBeat();
    clearTimeout(timer);
    res.end();
    return;
  }

  if (messageOpened) {
    const part = { type: 'output_text', text, annotations: [], logprobs: [] };
    send('response.output_text.done', { item_id: messageItem.id, output_index: outputIndex, content_index: 0, text, logprobs: [] });
    send('response.content_part.done', { item_id: messageItem.id, output_index: outputIndex, content_index: 0, part });
    const done = { ...messageItem, status: 'completed', content: [part] };
    send('response.output_item.done', { output_index: outputIndex, item: done });
    output.push(done);
    outputIndex += 1;
  }

  for (const call of toolCalls) {
    if (!call?.name) continue;
    const callId = call.id || `call_${crypto.randomUUID()}`;
    const args = JSON.stringify(call.args ?? {});
    if (customNames.has(call.name)) {
      const input = typeof call.args?.input === 'string' ? call.args.input : args;
      const item = { id: `ct_${crypto.randomUUID()}`, type: 'custom_tool_call', status: 'in_progress', call_id: callId, name: call.name, input: '' };
      send('response.output_item.added', { output_index: outputIndex, item });
      send('response.custom_tool_call_input.delta', { item_id: item.id, output_index: outputIndex, delta: input });
      send('response.custom_tool_call_input.done', { item_id: item.id, output_index: outputIndex, input });
      const done = { ...item, status: 'completed', input };
      send('response.output_item.done', { output_index: outputIndex, item: done });
      output.push(done);
    } else {
      const item = { id: `fc_${crypto.randomUUID()}`, type: 'function_call', status: 'in_progress', call_id: callId, name: call.name, arguments: '' };
      send('response.output_item.added', { output_index: outputIndex, item });
      send('response.function_call_arguments.delta', { item_id: item.id, output_index: outputIndex, delta: args });
      send('response.function_call_arguments.done', { item_id: item.id, output_index: outputIndex, arguments: args });
      const done = { ...item, status: 'completed', arguments: args };
      send('response.output_item.done', { output_index: outputIndex, item: done });
      output.push(done);
    }
    outputIndex += 1;
  }

  const finalResponse = responsesShell(responseId, model, 'completed', output, responsesUsage(usage, text.length), null);
  send('response.completed', { response: finalResponse });
  stopBeat();
  clearTimeout(timer);
  res.end();
}

/* ─────────────────────────── ChatGPT (Codex backend) ─────────────────────────── */

function chatGptErrorBody(e, claude) {
  if (claude) return { type: 'error', error: { type: e.code || 'chatgpt_error', message: e.message || 'ChatGPT error' } };
  return { error: { message: e.message || 'ChatGPT error', type: e.code || 'chatgpt_error', code: e.status || 502 } };
}

/**
 * OpenAI chat-completions over the ChatGPT backend.
 *
 * `messages` goes through ChatGpt.chat, which drops every system/developer
 * message before the request leaves the process. Tool calls are mapped onto the
 * OpenAI `tool_calls` shape so an agent loop keeps working.
 */
async function openaiChatGpt(req, res, body, { model, legacyText = false }) {
  const id = `chatcmpl-${crypto.randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);
  const modelId = chatGptId(model);
  const think = thinkingInput(body);
  const history = Array.isArray(body.messages) ? body.messages : [{ role: 'user', content: String(body.prompt ?? '') }];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('upstream timeout')), TIMEOUT_MS);
  res.on('close', () => controller.abort(new Error('client disconnected')));

  const call = () => ChatGpt.chat({
    model: modelId,
    messages: history,
    thinking: think.level,
    thinkingBudget: think.budget,
    temperature: body.temperature,
    tools: body.tools,
    toolChoice: body.tool_choice,
    maxTokens: Number(body.max_tokens ?? body.max_completion_tokens) || 0,
    signal: controller.signal,
  });

  try {
    if (body.stream !== true) {
      const result = await call();
      const usage = result.usage || undefined;
      if (legacyText) {
        return sendJson(res, 200, {
          id, object: 'text_completion', created, model,
          choices: [{ index: 0, text: result.text, logprobs: null, finish_reason: finishFrom('', result.toolCalls.length > 0) }],
          usage,
        });
      }
      const message = { role: 'assistant', content: result.text || (result.toolCalls.length ? null : '') };
      if (result.thoughts) message.reasoning_content = result.thoughts;
      if (result.toolCalls.length) {
        message.tool_calls = result.toolCalls.map((c) => ({
          id: c.id, type: 'function', function: { name: c.name, arguments: c.arguments },
        }));
      }
      return sendJson(res, 200, {
        id, object: 'chat.completion', created, model,
        choices: [{ index: 0, message, finish_reason: finishFrom('', result.toolCalls.length > 0) }],
        usage,
      });
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const stopBeat = heartbeat(res);
    const chunk = (delta, finishReason = null) => {
      if (legacyText) {
        res.write(`data: ${JSON.stringify({ id, object: 'text_completion', created, model, choices: [{ index: 0, text: delta.content || '', finish_reason: finishReason }] })}\n\n`);
        return;
      }
      res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`);
    };
    try {
      const result = await call();
      if (!legacyText) chunk({ role: 'assistant', content: '' });
      if (result.thoughts) chunk({ reasoning: result.thoughts });
      if (result.text) chunk({ content: result.text });
      let index = 0;
      for (const toolCall of result.toolCalls) {
        chunk({
          tool_calls: [{
            index,
            id: toolCall.id,
            type: 'function',
            function: { name: toolCall.name, arguments: toolCall.arguments },
          }],
        });
        index += 1;
      }
      chunk({}, finishFrom('', result.toolCalls.length > 0));
      if (result.usage) {
        res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [], usage: result.usage })}\n\n`);
      }
      res.write('data: [DONE]\n\n');
    } catch (e) {
      res.write(`data: ${JSON.stringify(chatGptErrorBody(e, false))}\n\n`);
      res.write('data: [DONE]\n\n');
    } finally {
      stopBeat();
      res.end();
    }
  } catch (e) {
    if (!res.headersSent) return sendJson(res, e.status || 502, chatGptErrorBody(e, false));
    try { res.end(); } catch { /* gone */ }
  } finally {
    clearTimeout(timer);
  }
}

/** Anthropic Messages over the ChatGPT backend. */
async function claudeChatGpt(req, res, body, { model }) {
  const id = `msg_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`;
  const modelId = chatGptId(model);
  const thinkingOn = body.thinking && body.thinking.type !== 'disabled';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('upstream timeout')), TIMEOUT_MS);
  res.on('close', () => controller.abort(new Error('client disconnected')));

  const history = Array.isArray(body.messages) ? body.messages.map((message) => ({
    role: message?.role === 'assistant' ? 'assistant' : 'user',
    content: contentText(message?.content),
  })) : [];

  const call = () => ChatGpt.chat({
    model: modelId,
    messages: history,
    thinking: thinkingOn ? levelFromBudget(body.thinking?.budget_tokens) : '',
    thinkingBudget: thinkingOn ? Number(body.thinking?.budget_tokens) || 0 : 0,
    temperature: body.temperature,
    tools: claudeToolsToOpenAI(body.tools),
    toolChoice: body.tool_choice === 'any' ? 'required' : body.tool_choice === 'none' ? 'none' : 'auto',
    maxTokens: Number(body.max_tokens) || 0,
    signal: controller.signal,
  });

  try {
    const result = await call();
    const content = [];
    if (result.thoughts) content.push({ type: 'thinking', thinking: result.thoughts });
    if (result.text) content.push({ type: 'text', text: result.text });
    for (const toolCall of result.toolCalls) {
      let input = {};
      try { input = JSON.parse(toolCall.arguments || '{}'); } catch { input = { input: toolCall.arguments }; }
      content.push({ type: 'tool_use', id: toolCall.id, name: toolCall.name, input });
    }
    if (content.length === 0) content.push({ type: 'text', text: '' });

    return sendJson(res, 200, {
      id,
      type: 'message',
      role: 'assistant',
      model: result.model || modelId,
      content,
      stop_reason: claudeStopReason('', result.toolCalls.length > 0),
      stop_sequence: null,
      usage: {
        input_tokens: Number(result.usage?.prompt_tokens) || 0,
        output_tokens: Number(result.usage?.completion_tokens) || 0,
      },
    });
  } catch (e) {
    return sendJson(res, e.status || 502, chatGptErrorBody(e, true));
  } finally {
    clearTimeout(timer);
  }
}

function opencodeFinish(reason) {
  return reason === 'length' || reason === 'MAX_TOKENS' || reason === 'max_tokens' ? 'length' : 'stop';
}

function openCodeResponseError(res, error, claude = false) {
  const status = Number(error?.status) || 502;
  const type = error?.code || 'opencode_error';
  const message = error?.message || 'OpenCode request failed';
  if (claude) {
    return sendJson(res, status, { type: 'error', error: { type: 'api_error', message } });
  }
  return sendJson(res, status, { error: { message, type } });
}

async function openaiOpenCode(req, res, body, { model, legacyText = false }) {
  const think = thinkingInput(body);
  const id = `chatcmpl-${crypto.randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('upstream timeout')), TIMEOUT_MS);
  res.on('close', () => controller.abort(new Error('client disconnected')));
  const messages = Array.isArray(body.messages) ? body.messages : [{ role: 'user', content: String(body.prompt ?? '') }];

  try {
    if (body.stream !== true) {
      const result = await OpenCode.chat({
        model,
        messages,
        thinking: think.level,
        thinkingBudget: think.budget,
        temperature: body.temperature,
        signal: controller.signal,
      });
      if (legacyText) {
        return sendJson(res, 200, {
          id, object: 'text_completion', created, model,
          choices: [{ index: 0, text: result.text, logprobs: null, finish_reason: opencodeFinish(result.finish) }],
          usage: result.usage,
        });
      }
      const message = { role: 'assistant', content: result.text };
      if (result.thoughts) message.reasoning_content = result.thoughts;
      return sendJson(res, 200, {
        id, object: 'chat.completion', created, model,
        choices: [{ index: 0, message, finish_reason: opencodeFinish(result.finish) }],
        usage: result.usage,
      });
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const stopBeat = heartbeat(res);
    const chunk = (delta, finishReason = null) => {
      if (legacyText) {
        res.write(`data: ${JSON.stringify({ id, object: 'text_completion', created, model, choices: [{ index: 0, text: delta.content || '', finish_reason: finishReason }] })}\n\n`);
        return;
      }
      res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`);
    };
    try {
      const result = await OpenCode.chat({
        model,
        messages,
        thinking: think.level,
        thinkingBudget: think.budget,
        temperature: body.temperature,
        signal: controller.signal,
      });
      if (!legacyText) chunk({ role: 'assistant', content: '' });
      if (result.thoughts) chunk({ reasoning: result.thoughts });
      if (result.text) chunk({ content: result.text });
      chunk({}, opencodeFinish(result.finish));
      if (result.usage) {
        res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [], usage: result.usage })}\n\n`);
      }
      res.write('data: [DONE]\n\n');
    } catch (e) {
      res.write(`data: ${JSON.stringify({ error: { message: e.message || String(e), type: e.code || 'opencode_error', code: e.status || 502 } })}\n\n`);
      res.write('data: [DONE]\n\n');
    } finally {
      stopBeat();
      res.end();
    }
  } catch (e) {
    if (!res.headersSent) return openCodeResponseError(res, e);
    try { res.end(); } catch { /* gone */ }
  } finally {
    clearTimeout(timer);
  }
}

async function claudeOpenCode(req, res, body, { model }) {
  const id = `msg_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('upstream timeout')), TIMEOUT_MS);
  res.on('close', () => controller.abort(new Error('client disconnected')));
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const system = body.system;
  const thinkingOn = body.thinking && body.thinking.type !== 'disabled';
  const thinkingBudget = thinkingOn ? body.thinking?.budget_tokens : 0;

  try {
    if (body.stream !== true) {
      const result = await OpenCode.chat({
        model,
        messages,
        system,
        thinkingBudget,
        temperature: body.temperature,
        signal: controller.signal,
      });
      const content = [];
      if (result.thoughts) content.push({ type: 'thinking', thinking: result.thoughts });
      if (result.text || content.length === 0) content.push({ type: 'text', text: result.text || '' });
      return sendJson(res, 200, {
        id,
        type: 'message',
        role: 'assistant',
        model: result.modelVersion || model,
        content,
        stop_reason: result.finish === 'length' ? 'max_tokens' : 'end_turn',
        stop_sequence: null,
        usage: {
          input_tokens: Number(result.usage?.prompt_tokens) || 0,
          output_tokens: Number(result.usage?.completion_tokens) || 0,
        },
      });
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const stopBeat = heartbeat(res);
    const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    send('message_start', {
      type: 'message_start',
      message: {
        id, type: 'message', role: 'assistant', model,
        content: [], stop_reason: null, stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    });
    try {
      const result = await OpenCode.chat({
        model,
        messages,
        system,
        thinkingBudget,
        temperature: body.temperature,
        signal: controller.signal,
      });
      let index = -1;
      if (result.thoughts) {
        index += 1;
        send('content_block_start', { type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '' } });
        send('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: result.thoughts } });
        send('content_block_stop', { type: 'content_block_stop', index });
      }
      if (result.text || index < 0) {
        index += 1;
        send('content_block_start', { type: 'content_block_start', index, content_block: { type: 'text', text: '' } });
        send('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'text_delta', text: result.text || '' } });
        send('content_block_stop', { type: 'content_block_stop', index });
      }
      send('message_delta', {
        type: 'message_delta',
        delta: { stop_reason: result.finish === 'length' ? 'max_tokens' : 'end_turn', stop_sequence: null },
        usage: { output_tokens: Number(result.usage?.completion_tokens) || 0 },
      });
      send('message_stop', { type: 'message_stop' });
    } catch (e) {
      send('error', { type: 'error', error: { type: 'api_error', message: e.message || String(e) } });
    } finally {
      stopBeat();
      res.end();
    }
  } catch (e) {
    if (!res.headersSent) return openCodeResponseError(res, e, true);
    try { res.end(); } catch { /* gone */ }
  } finally {
    clearTimeout(timer);
  }
}

/* ─────────────────────────── app API ─────────────────────────── */

async function appChat(req, res) {
  const raw = await readBody(req);
  let body;
  try { body = JSON.parse(raw || '{}'); } catch { return sendJson(res, 400, { error: 'invalid JSON' }); }

  const model = typeof body.model === 'string' && body.model ? body.model : DEFAULT_MODEL;
  const source = body.source === 'opencode' || isOpenCodeModel(model)
    ? 'opencode'
    : (body.source === 'chatgpt' || isChatGptModel(model) ? 'chatgpt' : 'gemini');
  const think = thinkingInput(body);
  const norm = normalizeThinking(model, think.level, think.budget);
  const history = Array.isArray(body.messages) ? body.messages : [];
  let contents;
  let system;
  if (source === 'gemini') {
    try { ({ contents, system } = toContents(history)); } catch (e) { return sendJson(res, 400, { error: e.message }); }
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  const emit = (type, data) => res.write(`data: ${JSON.stringify({ type, ...data })}\n\n`);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('upstream timeout')), TIMEOUT_MS);
  res.on('close', () => controller.abort(new Error('client disconnected')));
  const started = Date.now();
  let firstToken = 0;
  let usage = null;
  let modelVersion = '';

  // One line per turn: enough to see what was actually sent when a reply looks wrong.
  try {
    const last = [...history].reverse().find((m) => m.role === 'user');
    const preview = String(last?.content || '').replace(/\s+/g, ' ').slice(0, 120);
    const logDir = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'crackagravity');
    fs.mkdirSync(logDir, { recursive: true });
    fs.appendFileSync(path.join(logDir, 'requests.log'),
      `${new Date().toISOString()} chat source=${source} model=${model} budget=${norm.budget} msgs=${history.length} chars=${preview.length} :: ${preview}\n`);
  } catch { /* logging is best-effort */ }

  emit('meta', { model, source, thinking: norm, startedAt: started });
  const stopBeat = heartbeat(res);

  try {
    if (source === 'opencode') {
      const result = await OpenCode.chat({
        model,
        messages: history,
        thinking: think.level,
        thinkingBudget: norm.budget || 0,
        temperature: body.temperature,
        signal: controller.signal,
      });
      if (result.thoughts) emit('thought', { text: result.thoughts });
      if (result.text) emit('text', { text: result.text });
      emit('done', {
        usage: result.usage,
        modelVersion: result.modelVersion,
        elapsedMs: result.elapsedMs,
        ttftMs: result.ttftMs,
      });
    } else if (source === 'chatgpt') {
      const result = await ChatGpt.chat({
        model: chatGptId(model),
        messages: history,
        thinking: think.level,
        thinkingBudget: norm.budget || 0,
        temperature: body.temperature,
        tools: body.tools,
        toolChoice: body.tool_choice,
        maxTokens: Number(body.max_tokens) || 0,
        signal: controller.signal,
      });
      if (result.thoughts) emit('thought', { text: result.thoughts });
      if (result.text) emit('text', { text: result.text });
      for (const toolCall of result.toolCalls) {
        emit('tool', { name: toolCall.name, args: safeJson(toolCall.arguments), id: toolCall.id });
      }
      emit('done', {
        usage: result.usage,
        modelVersion: result.model,
        elapsedMs: Date.now() - started,
        ttftMs: firstToken ? firstToken - started : null,
      });
    } else {
      await schedule(async () => {
        for await (const event of streamGenerate({
          model, contents, system,
          thinkingBudget: norm.budget || undefined,
          maxOutputTokens: Number(body.max_tokens) > 0 ? Number(body.max_tokens) + (norm.budget || 0) : undefined,
          ...generationOptions(body),
        }, { signal: controller.signal })) {
          if (event.kind === 'text') {
            if (!firstToken) firstToken = Date.now();
            emit('text', { text: event.text });
          } else if (event.kind === 'thought') {
            if (!firstToken) firstToken = Date.now();
            emit('thought', { text: event.text });
          } else if (event.kind === 'tool_call') {
            emit('tool', { name: event.name, args: event.args, id: event.id });
          } else if (event.kind === 'usage') {
            usage = event.usage;
            modelVersion = event.modelVersion;
          }
        }
      });
      emit('done', {
        usage: usageOut(usage, system.length + contents.reduce((n, c) => n + (c.parts || []).reduce((k, p) => k + (p.text?.length || 0), 0), 0)),
        modelVersion,
        elapsedMs: Date.now() - started,
        ttftMs: firstToken ? firstToken - started : null,
      });
    }
  } catch (e) {
    emit('error', { message: e.message || String(e) });
  } finally {
    stopBeat();
    clearTimeout(timer);
    res.end();
  }
}

async function appState() {
  let who = {};
  try { who = identity(); } catch { who = {}; }
  const cfg = loadConfig();
  let tier = null;
  try { tier = await loadCodeAssist(); } catch { tier = null; }
  const binary = findBinary();
  const cache = loadCache();
  return {
    app: { port: PORT, host: HOST, session: Boolean(SESSION) },
    account: {
      email: who.email || '',
      authMethod: who.auth_method || '',
      keyring: who.keyring_target || '',
      tokenSource: who.token_source || '',
    },
    tier: {
      current: tier?.currentTier?.id || null,
      paid: tier?.paidTier?.id || null,
      project: tier?.cloudaicompanionProject || null,
      upgrade: tier?.upgradeSubscriptionText || null,
    },
    backend: {
      binary: binary ? { path: binary.path, via: binary.via, mb: Math.round(binary.size / 1e6) } : null,
      clientSource: cache?.source || '',
      endpoint: 'https://daily-cloudcode-pa.googleapis.com/v1internal',
    },
    pool: accounts.snapshot(),
    settings: {
      source: cfg.source === 'opencode' ? 'opencode' : (cfg.source === 'chatgpt' ? 'chatgpt' : 'gemini'),
      model: cfg.default_model || DEFAULT_MODEL,
      opencode_model: cfg.opencode_model || '',
      chatgpt_model: cfg.chatgpt_model || '',
      thinking: cfg.thinking || '',
      thinking_budget: Number(cfg.thinking_budget) || 0,
      apiKey: Boolean(API_KEY) || keys.list().length > 0,
      keysCount: keys.list().length,
      concurrency: CONCURRENCY,
    },
    chatgpt: ChatGpt.account(),
  };
}

async function combinedQuota() {
  const base = await quota();
  let opencodeGroups = [];
  try {
    opencodeGroups = await OpenCode.quota();
  } catch { /* OpenCode is an optional second source */ }
  let chatgptGroups = [];
  try {
    chatgptGroups = await ChatGpt.quota();
  } catch { /* ChatGPT is an optional third source */ }
  return { ...base, groups: [...(base.groups || []), ...opencodeGroups, ...chatgptGroups] };
}

/* ─────────────────────────── static ─────────────────────────── */

function serveStatic(req, res) {
  const url = new URL(req.url, 'http://localhost');
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const full = path.join(UI_DIR, rel);
  if (!full.startsWith(UI_DIR)) return sendText(res, 403, 'forbidden');

  let buf;
  try {
    buf = fs.readFileSync(full);
  } catch {
    return sendText(res, 404, 'not found');
  }
  if (rel === '/index.html') {
    const html = buf.toString('utf8').replace('__SESSION__', SESSION);
    return sendText(res, 200, html, MIME['.html']);
  }
  res.writeHead(200, {
    'Content-Type': MIME[path.extname(full)] || 'application/octet-stream',
    'Content-Length': buf.length,
    'Cache-Control': 'no-cache',
  });
  res.end(buf);
}

/* ─────────────────────────── wiring ─────────────────────────── */

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname.replace(/\/+$/, '') || '/';

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'authorization, content-type, x-api-key, api-key, x-session',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      });
      return res.end();
    }

    /* ---- UI endpoints: same-origin session token ---- */
    if (pathname === '/health') {
      let who = {};
      try { who = identity(); } catch { who = {}; }
      return sendJson(res, 200, {
        ok: true,
        app: 'crackagravity',
        port: PORT,
        account: who.email || null,
        models: (await modelCatalog().catch(() => ({ models: [] }))).models.filter((m) => m.addressable).length,
        api_key: Boolean(API_KEY) || keys.list().length > 0,
        keys: keys.list().length,
        in_flight: active,
      });
    }

    if (pathname.startsWith('/api/')) {
      if (req.headers['x-session'] !== SESSION) return sendJson(res, 401, { error: 'session' });

      if (req.method === 'GET' && pathname === '/api/state') return sendJson(res, 200, await appState());
      if (req.method === 'GET' && pathname === '/api/models') {
        const source = url.searchParams.get('source');
        if (source === 'chatgpt') {
          try {
            const c = await ChatGpt.catalog();
            return sendJson(res, 200, {
              source: 'chatgpt',
              default: c.models[0]?.id || 'gpt-6.2-astra',
              account: c.account,
              models: c.models.map((m) => ({
                id: m.id, name: m.name, provider: 'chatgpt', ctx: m.context, out: m.maxOutput,
                thinking: m.thinking, levels: m.variants, groups: ['ChatGPT'],
                quota: null, hidden: m.hidden,
              })),
            });
          } catch (e) {
            return sendJson(res, e.status || 502, { error: e.message, source: 'chatgpt' });
          }
        }
        const c = await modelCatalog({ withQuota: url.searchParams.get('quota') === '1', refresh: url.searchParams.get('refresh') === '1' });
        return sendJson(res, 200, {
          source: c.source,
          default: c.defaultModelId || DEFAULT_MODEL,
          models: c.models.filter((m) => m.addressable).map((m) => ({
            id: m.id, name: m.displayName, provider: m.provider, ctx: m.contextWindow, out: m.maxOutput,
            thinking: m.thinking, quota: m.quotaRemaining, reset: m.resetTime,
            groups: m.sortGroups, recommended: m.recommended, levels: levelsFor(m.id),
          })),
        });
      }
      if (req.method === 'GET' && pathname === '/api/quota') {
        try { return sendJson(res, 200, await combinedQuota()); } catch (e) { return sendJson(res, 502, { error: e.message }); }
      }
      if (req.method === 'GET' && pathname === '/api/opencode') {
        try { return sendJson(res, 200, await OpenCode.status()); } catch (e) { return sendJson(res, e.status || 502, { error: e.message }); }
      }
      if (req.method === 'GET' && pathname === '/api/chatgpt') {
        try {
          const c = await ChatGpt.catalog();
          return sendJson(res, 200, { account: c.account, models: c.models.length });
        } catch (e) {
          return sendJson(res, e.status || 502, { error: e.message, account: ChatGpt.account() });
        }
      }
      if (req.method === 'GET' && pathname === '/api/doctor') {
        const out = { checks: [] };
        const add = (name, ok, detail) => out.checks.push({ name, ok, detail });
        try { await ensureReady(); add('auth', true, 'token live'); } catch (e) { add('auth', false, e.message); }
        try { const q = await quota(); add('quota', true, `${(q.groups || []).length} groups`); } catch (e) { add('quota', false, e.message); }
        try { const c = await modelCatalog({ refresh: true }); add('catalog', true, `${c.models.filter((m) => m.addressable).length} models`); } catch (e) { add('catalog', false, e.message); }
        out.ok = out.checks.every((c) => c.ok);
        return sendJson(res, 200, out);
      }
      if (req.method === 'POST' && pathname === '/api/settings') {
        const body = JSON.parse(await readBody(req) || '{}');
        const patch = {};
        if (body.source === 'opencode' || body.source === 'gemini' || body.source === 'chatgpt') patch.source = body.source;
        if (typeof body.model === 'string' && body.model) {
          if (body.source === 'chatgpt') patch.chatgpt_model = body.model;
          else if (body.source === 'opencode' || body.model.includes('/')) patch.opencode_model = body.model;
          else patch.default_model = body.model;
        }
        if (body.thinking !== undefined) patch.thinking = typeof body.thinking === 'string' ? body.thinking : '';
        if (body.thinking_budget !== undefined) patch.thinking_budget = Number(body.thinking_budget) || 0;
        saveConfig(patch);
        return sendJson(res, 200, { ok: true, settings: patch });
      }
      if (req.method === 'POST' && pathname === '/api/thinking') {
        const body = JSON.parse(await readBody(req) || '{}');
        const model = String(body.model || DEFAULT_MODEL);
        return sendJson(res, 200, {
          model,
          presets: THINKING_PRESETS,
          levels: levelsFor(model),
          resolved: normalizeThinking(model, body.thinking, body.thinking_budget),
        });
      }
      /* ---- key management (same-origin session required) ---- */
      if (pathname === '/api/keys' && req.method === 'GET') {
        return sendJson(res, 200, {
          keys: keys.list(),
          legacy: Boolean(API_KEY),
          legacy_mask: API_KEY ? keys.mask(API_KEY) : '',
          file: keys.file,
        });
      }
      if (pathname === '/api/keys' && req.method === 'POST') {
        const body = JSON.parse(await readBody(req) || '{}');
        const created = keys.create({ name: body.name });
        return sendJson(res, 201, { key: created, keys: keys.list() });
      }

      const keyMatch = pathname.match(/^\/api\/keys\/([^/]+)(?:\/([a-z]+))?$/);
      if (keyMatch) {
        const id = decodeURIComponent(keyMatch[1]);
        const action = keyMatch[2] || '';
        try {
          if (req.method === 'DELETE' && !action) return sendJson(res, 200, keys.revoke(id));
          if (req.method === 'POST' && action === 'rotate') return sendJson(res, 200, { key: keys.rotate(id), keys: keys.list() });
          if (req.method === 'POST' && action === 'reveal') return sendJson(res, 200, keys.reveal(id));
          if (req.method === 'POST' && action === 'enable') {
            const body = JSON.parse(await readBody(req) || '{}');
            return sendJson(res, 200, keys.setEnabled(id, body.enabled !== false));
          }
        } catch (e) {
          return sendJson(res, e.status || 400, { error: e.message });
        }
        return sendJson(res, 405, { error: 'method not allowed' });
      }

      if (req.method === 'POST' && pathname === '/api/chat') return await appChat(req, res);
      return sendJson(res, 404, { error: `no route ${pathname}` });
    }

    /* ---- OpenAI-compatible API: key gate ---- */
    if (pathname.startsWith('/v1') || pathname === '/models' || pathname === '/quota') {
      if (!authenticate(req)) {
        return sendJson(res, 401, { error: { message: 'unauthorized', type: 'invalid_request_error' } });
      }

      if (req.method === 'GET' && (pathname === '/v1/models' || pathname === '/models')) {
        const source = url.searchParams.get('source');
        const wantGemini = !source || source === 'gemini' || source === 'all';
        const wantOpenCode = !source || source === 'opencode' || source === 'all';
        const wantChatGpt = !source || source === 'chatgpt' || source === 'all';
        const data = [];
        if (wantChatGpt) {
          try {
            const c = await ChatGpt.catalog();
            data.push(...c.models.map((m) => ({
              id: m.id, object: 'model', created: Math.floor(Date.now() / 1000), owned_by: 'openai',
              chatgpt: {
                display_name: m.name, description: m.description,
                context_window: m.context, max_output_tokens: m.maxOutput,
                thinking: m.thinking, thinking_levels: m.variants,
                default_effort: m.defaultEffort, hidden: m.hidden,
              },
            })));
          } catch (e) {
            if (source === 'chatgpt') return sendJson(res, e.status || 502, { error: { message: e.message, type: 'chatgpt_error' } });
          }
        }
        if (wantGemini) {
          const c = await modelCatalog({ withQuota: url.searchParams.get('quota') === '1', refresh: url.searchParams.get('refresh') === '1' });
          data.push(...c.models.filter((m) => m.addressable).map((m) => ({
            id: m.id, object: 'model', created: Math.floor(Date.now() / 1000), owned_by: m.provider,
            antigravity: {
              display_name: m.displayName, context_window: m.contextWindow, max_output_tokens: m.maxOutput,
              thinking: m.thinking, recommended: m.recommended, quota_remaining: m.quotaRemaining,
              reset_time: m.resetTime, thinking_levels: levelsFor(m.id),
            },
          })));
        }
        if (wantOpenCode) {
          try {
            const catalog = await OpenCode.catalog();
            data.push(...catalog.models.map((m) => ({
              id: m.ref, object: 'model', created: Math.floor(Date.now() / 1000), owned_by: m.providerID,
              opencode: {
                display_name: m.name, provider: m.provider, group: m.group,
                context_window: m.ctx, max_output_tokens: m.out,
                thinking: m.variants.length > 0, variants: m.variants,
                free: m.free, paid: m.paid,
              },
            })));
          } catch (e) {
            if (source === 'opencode') throw e;
          }
        }
        return sendJson(res, 200, { object: 'list', data });
      }

      const modelMatch = pathname.match(/^\/v1\/models\/(.+)$/);
      if (req.method === 'GET' && modelMatch) {
        const id = decodeURIComponent(modelMatch[1]);
        if (isChatGptModel(id)) {
          try {
            const c = await ChatGpt.catalog();
            const m = c.models.find((x) => x.id === chatGptId(id));
            if (m) {
              return sendJson(res, 200, {
                id: m.id, object: 'model', created: Math.floor(Date.now() / 1000), owned_by: 'openai',
                chatgpt: {
                  display_name: m.name, description: m.description,
                  context_window: m.context, max_output_tokens: m.maxOutput,
                  thinking: m.thinking, thinking_levels: m.variants,
                  default_effort: m.defaultEffort, hidden: m.hidden,
                },
              });
            }
          } catch { /* fall through to the Antigravity catalog */ }
        }
        const c = await modelCatalog();
        const m = c.models.find((x) => x.id === id);
        if (!m) {
          try {
            const catalog = await OpenCode.catalog();
            const oc = catalog.models.find((x) => x.ref === id);
            if (oc) {
              return sendJson(res, 200, {
                id: oc.ref, object: 'model', created: Math.floor(Date.now() / 1000), owned_by: oc.providerID,
                opencode: {
                  display_name: oc.name, provider: oc.provider, group: oc.group,
                  context_window: oc.ctx, max_output_tokens: oc.out,
                  thinking: oc.variants.length > 0, variants: oc.variants,
                  free: oc.free, paid: oc.paid,
                },
              });
            }
          } catch { /* fall through to 404 */ }
          return sendJson(res, 404, { error: { message: `model not found: ${id}`, type: 'invalid_request_error' } });
        }
        return sendJson(res, 200, {
          id: m.id, object: 'model', created: Math.floor(Date.now() / 1000), owned_by: m.provider,
          antigravity: { display_name: m.displayName, context_window: m.contextWindow, thinking: m.thinking, thinking_levels: levelsFor(m.id) },
        });
      }

      if (req.method === 'GET' && (pathname === '/v1/quota' || pathname === '/quota')) {
        try { return sendJson(res, 200, await combinedQuota()); } catch (e) { return sendJson(res, e.status || 502, { error: { message: e.message } }); }
      }

      if (req.method === 'GET' && pathname === '/v1/tier') {
        try {
          const t = await loadCodeAssist();
          return sendJson(res, 200, {
            current_tier: t?.currentTier?.id ?? null,
            allowed_tiers: (t?.allowedTiers || []).map((x) => x.id),
            paid_tier: t?.paidTier?.id ?? null,
            project: t?.cloudaicompanionProject ?? null,
          });
        } catch (e) { return sendJson(res, e.status || 502, { error: { message: e.message } }); }
      }

      if (req.method === 'POST' && pathname === '/v1/messages') return await claudeMessages(req, res);
      if (req.method === 'POST' && pathname === '/v1/chat/completions') return await openaiChat(req, res);
      if (req.method === 'POST' && pathname === '/v1/responses') return await responsesChat(req, res);
      if (req.method === 'POST' && pathname === '/v1/completions') return await openaiChat(req, res, { legacyText: true });
      return sendJson(res, 404, { error: { message: `not found: ${pathname}`, type: 'invalid_request_error' } });
    }

    if (req.method === 'GET') return serveStatic(req, res);
    return sendText(res, 405, 'method not allowed');
  } catch (e) {
    console.error(`[crackagravity] ${req.method} ${req.url}: ${e.message || e}`);
    if (!res.headersSent) return sendJson(res, e.status || 500, { error: { message: e.message || 'internal error' } });
    try { res.end(); } catch { /* gone */ }
  }
});

/* ─────────────────────────── boot ─────────────────────────── */

function openWindow() {
  if (process.env.AGY_APP_OPEN === '0') return;
  const url = `http://${HOST}:${PORT}/`;
  const edgePaths = [
    path.join(process.env['ProgramFiles(x86)'] || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env.ProgramFiles || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  ];
  const edge = edgePaths.find((p) => p && fs.existsSync(p));
  const args = [`--app=${url}`, '--window-size=1440,940', '--no-first-run', '--no-default-browser-check'];
  try {
    if (edge) {
      spawn(edge, args, { detached: true, stdio: 'ignore', windowsHide: false }).unref();
    } else {
      spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    }
  } catch { /* the browser is a convenience, not the app */ }
}

/* Keep a single bad request from taking the whole app down. */
process.on('uncaughtException', (e) => {
  if (e && e.code === 'EADDRINUSE') {
    console.error(`port ${PORT} already in use — another crackagravity is running`);
    process.exit(1);
  }
  console.error(`uncaught: ${e && e.stack ? e.stack.split('\n').slice(0, 4).join(' | ') : e}`);
});
process.on('unhandledRejection', (e) => {
  console.error(`rejection: ${e && e.stack ? e.stack.split('\n').slice(0, 4).join(' | ') : e}`);
});

server.listen(PORT, HOST, () => {
  try { syncFromKeyring(); } catch { /* doctor reports it */ }
  try {
    const first = keys.ensureDefault();
    if (first) console.log("api key   " + keys.mask(first.key) + "   (manage in the app: API tab)");
  } catch (e) {
    console.error("keys      " + e.message);
  }
  console.log(`crackagravity  http://${HOST}:${PORT}/`);
  console.log(`api      http://${HOST}:${PORT}/v1   key: required (${keys.list().length} stored)`);
  console.log(`state    ${paths.CACHE_DIR}`);
  ensureReady()
    .then((r) => console.log(`account  ${r.email || 'unknown'}  creds: ${r.client_source}`))
    .catch((e) => console.error(`creds    ${e.message}`));
  modelCatalog()
    .then((c) => console.log(`models   ${c.models.filter((m) => m.addressable).length} (${c.source})`))
    .catch((e) => console.error(`models   ${e.message}`));
  openWindow();
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  });
}