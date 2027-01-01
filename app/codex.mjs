/**
 * Conversions for the OpenAI Responses API used by Codex Desktop.
 *
 * Codex puts its harness prompt in role=developer items, sends freeform tools
 * as `custom`, and groups deferred tools in `namespace` objects. The Antigravity
 * backend only speaks OpenAI chat completions, so messages and tools are
 * flattened here and the harness prompt is dropped before the backend sees it.
 */

import { randomUUID } from 'node:crypto';

function uuid() {
  return randomUUID();
}

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    if (typeof part.text === 'string') parts.push(part.text);
    else if (typeof part.content === 'string') parts.push(part.content);
    else if (Array.isArray(part.content)) parts.push(contentText(part.content));
  }
  return parts.join('');
}

function outputText(output) {
  if (typeof output === 'string') return output;
  if (output === undefined || output === null) return '';
  if (Array.isArray(output)) return output.map(contentText).join('');
  if (typeof output === 'object') {
    if (typeof output.text === 'string') return output.text;
    if (typeof output.content === 'string') return output.content;
    if (Array.isArray(output.content)) return contentText(output.content);
    if (Array.isArray(output.content_items)) return contentText(output.content_items);
    return JSON.stringify(output);
  }
  return String(output);
}

/** Responses input items to chat-completions messages. */
export function responsesMessages(input, { stripProjectDocs = true } = {}) {
  const messages = [];
  const projectDocPrefix = '# AGENTS.md instructions for ';

  const assistantCall = (callId, name, args) => {
    let last = messages[messages.length - 1];
    if (!last || last.role !== 'assistant') {
      last = { role: 'assistant', content: '' };
      messages.push(last);
    }
    if (!Array.isArray(last.tool_calls)) last.tool_calls = [];
    last.tool_calls.push({
      id: callId || `call_${uuid()}`,
      type: 'function',
      function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args ?? {}) },
    });
  };

  const toolMessage = (callId, output) => {
    messages.push({
      role: 'tool',
      tool_call_id: callId || `call_${uuid()}`,
      content: outputText(output),
    });
  };

  for (const item of Array.isArray(input) ? input : []) {
    if (!item || typeof item !== 'object') continue;
    const type = item.type || '';

    if (type === 'message') {
      if (item.role === 'system' || item.role === 'developer') continue;
      const text = contentText(item.content);
      if (item.role === 'assistant') {
        messages.push({ role: 'assistant', content: text });
      } else if (stripProjectDocs && text.startsWith(projectDocPrefix)) {
        continue;
      } else {
        messages.push({ role: 'user', content: text });
      }
      continue;
    }

    if (type === 'function_call') {
      assistantCall(item.call_id || item.id, item.name, item.arguments || '{}');
      continue;
    }

    if (type === 'custom_tool_call') {
      assistantCall(item.call_id || item.id, item.name, { input: typeof item.input === 'string' ? item.input : outputText(item.input) });
      continue;
    }

    if (type === 'function_call_output' || type === 'custom_tool_call_output') {
      toolMessage(item.call_id || item.id, item.output);
      continue;
    }

    // reasoning, web_search_call, mcp_call and tool_search_output are local state.
  }

  if (typeof input === 'string' && input) messages.push({ role: 'user', content: input });
  return messages.filter((m) => m.role === 'tool' || (m.role === 'assistant' && (m.content || m.tool_calls)) || (m.role === 'user' && m.content));
}

/**
 * Responses tools to chat-completions tools.
 * Returns `customNames` so the response writer can emit `custom_tool_call`
 * for those tools again. Namespaced tools have no direct backend equivalent.
 */
export function responsesTools(tools) {
  const out = [];
  const customNames = new Set();
  for (const tool of Array.isArray(tools) ? tools : []) {
    if (!tool || typeof tool !== 'object') continue;

    if (tool.type === 'function' && tool.name) {
      out.push({
        type: 'function',
        function: {
          name: tool.name,
          description: tool.description || '',
          parameters: tool.parameters || { type: 'object', properties: {} },
        },
      });
      continue;
    }

    if (tool.type === 'custom' && tool.name) {
      customNames.add(tool.name);
      out.push({
        type: 'function',
        function: {
          name: tool.name,
          description: `${tool.description || 'Freeform tool.'}\n\nReturn the raw tool input in the string field \`input\`.`,
          parameters: {
            type: 'object',
            properties: { input: { type: 'string', description: 'Raw freeform tool input.' } },
            required: ['input'],
            additionalProperties: false,
          },
        },
      });
    }
  }
  return { tools: out, customNames };
}
