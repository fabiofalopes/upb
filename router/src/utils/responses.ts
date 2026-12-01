// ── OpenAI Responses API intake (Codex's only wire protocol) ──
// Codex speaks the Responses API exclusively (wire_api = "responses":
// list-shaped `input`, `stream: true"). This module translates Responses
// requests ⇄ chat-completions so any OpenAI-dialect upstream can serve it —
// the bridge semantics of LiteLLM's open /v1/responses surface, per the
// Open Responses specification (openresponses.org).
//
// Streaming event contract (every event carries a monotonic sequence_number):
//   response.created → response.in_progress
//   → response.output_item.added {output_index, item}
//   → response.content_part.added / response.output_text.delta
//   → response.output_item.done … → response.completed {response}
// Function calls arrive as function_call items keyed by call_id, so Codex
// can replay function_call_output items on the next turn.

import { Transform, type TransformCallback } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { parseSSELines } from './stream.js';

type Json = Record<string, unknown>;

// ── Request: Responses → chat completions ──

export function responsesRequestToChat(body: Json): Json {
  const messages: Json[] = [];

  const instructions = typeof body.instructions === 'string' ? body.instructions : '';
  if (instructions) messages.push({ role: 'system', content: instructions });

  const input = body.input;
  if (typeof input === 'string') {
    messages.push({ role: 'user', content: input });
  } else if (Array.isArray(input)) {
    for (const raw of input) {
      if (!raw || typeof raw !== 'object') continue;
      const item = raw as Json;
      switch (item.type) {
        case 'message': {
          const role = item.role === 'assistant' ? 'assistant'
            : item.role === 'user' ? 'user'
            : 'system'; // system / developer
          const content = Array.isArray(item.content)
            ? (item.content as Json[])
              .map(p => (p && typeof (p as Json).text === 'string') ? (p as Json).text : '')
              .join('')
            : String(item.content ?? '');
          if (content || role !== 'assistant') messages.push({ role, content });
          break;
        }
        case 'function_call':
          messages.push({
            role: 'assistant',
            tool_calls: [{
              id: String(item.call_id ?? item.id ?? `call_${randomUUID().replace(/-/g, '').slice(0, 24)}`),
              type: 'function',
              function: { name: String(item.name ?? ''), arguments: String(item.arguments ?? '{}') },
            }],
          });
          break;
        case 'function_call_output':
          messages.push({
            role: 'tool',
            tool_call_id: String(item.call_id ?? ''),
            content: typeof item.output === 'string' ? item.output : JSON.stringify(item.output ?? ''),
          });
          break;
        default:
          break; // reasoning items and other Responses-only shapes: not portable to chat
      }
    }
  }

  const chat: Json = { messages, model: body.model };
  if (body.stream === true) chat.stream = true;
  if (typeof body.temperature === 'number') chat.temperature = body.temperature;
  if (body.max_output_tokens !== undefined) chat.max_tokens = body.max_output_tokens;
  if (body.parallel_tool_calls !== undefined) chat.parallel_tool_calls = body.parallel_tool_calls;

  if (Array.isArray(body.tools)) {
    const tools = (body.tools as Json[])
      .filter(t => t && typeof t === 'object' && t.type === 'function')
      .map(t => ({
        type: 'function',
        function: {
          name: String(t.name ?? ''),
          ...(t.description !== undefined ? { description: t.description } : {}),
          ...(t.parameters !== undefined ? { parameters: t.parameters } : {}),
        },
      }));
    if (tools.length) chat.tools = tools;
  }

  if (body.tool_choice !== undefined) {
    const tc = body.tool_choice;
    if (tc && typeof tc === 'object' && (tc as Json).type === 'function' && typeof (tc as Json).name === 'string') {
      chat.tool_choice = { type: 'function', function: { name: (tc as Json).name } };
    } else {
      chat.tool_choice = body.tool_choice; // 'auto' | 'none' | 'required'
    }
  }

  // store, include, reasoning, text, previous_response_id, prompt_cache_key:
  // Responses-only knobs with no chat equivalent — dropped by design.
  return chat;
}

// ── Response: chat completions → Responses ──

function shortId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
}

function usageFromChat(chat: Json): Json {
  const usage = (chat.usage ?? {}) as Json;
  return {
    input_tokens: Number(usage.prompt_tokens ?? 0),
    output_tokens: Number(usage.completion_tokens ?? 0),
    total_tokens: Number(usage.total_tokens ?? 0),
  };
}

function messageOutputItem(text: string, status: string): Json {
  return {
    type: 'message',
    id: shortId('msg'),
    role: 'assistant',
    status,
    content: [{ type: 'output_text', text, annotations: [] }],
  };
}

export function chatToResponsesResponse(chat: Json, model: string): Json {
  const message = ((chat.choices as Json[] | undefined)?.[0] as Json | undefined)?.message as Json | undefined;
  const output: Json[] = [];
  if (message) {
    const text = typeof message.content === 'string' ? message.content : '';
    if (text || !Array.isArray(message.tool_calls)) {
      const item = messageOutputItem(text, 'completed');
      output.push(item);
    }
    for (const tc of (Array.isArray(message.tool_calls) ? message.tool_calls : []) as Json[]) {
      const fn = (tc as Json).function as Json | undefined;
      output.push({
        type: 'function_call',
        id: shortId('fc'),
        call_id: String((tc as Json).id ?? ''),
        name: String(fn?.name ?? ''),
        arguments: String(fn?.arguments ?? '{}'),
        status: 'completed',
      });
    }
  }
  return {
    id: shortId('resp'),
    object: 'response',
    created_at: Math.floor(Date.now() / 1000),
    status: 'completed',
    model,
    output,
    usage: usageFromChat(chat),
    error: null,
  };
}

// ── Stream: chat SSE → Responses SSE ──

interface ToolCallState {
  itemId: string;
  callId: string;
  name: string;
  args: string;
  outputIndex: number;
}

export class ChatToResponsesStream extends Transform {
  private model: string;
  private responseId = shortId('resp');
  private createdAt = Math.floor(Date.now() / 1000);
  private seq = 0;
  private pendingData = '';
  // Streaming UTF-8 decode: a chunk may end mid multi-byte character and
  // Buffer.toString('utf-8') would emit U+FFFD there.
  private utf8 = new TextDecoder('utf-8');
  private created = false;
  private finished = false;
  private nextOutputIndex = 0;
  private messageItemId: string | null = null;
  private messageOutputIndex = 0;
  private text = '';
  private tools = new Map<number, ToolCallState>();
  private usage: Json = { input_tokens: 0, output_tokens: 0, total_tokens: 0 };

  constructor(model: string) {
    super({ objectMode: false });
    this.model = model;
  }

  private event(name: string, data: Json): void {
    this.push(`event: ${name}\ndata: ${JSON.stringify({ type: name, sequence_number: this.seq++, ...data })}\n\n`);
  }

  private responseShell(status: string): Json {
    return {
      id: this.responseId,
      object: 'response',
      created_at: this.createdAt,
      status,
      model: this.model,
      output: [],
      usage: null,
      error: null,
    };
  }

  private ensureCreated(): void {
    if (this.created) return;
    this.created = true;
    this.event('response.created', { response: this.responseShell('in_progress') });
    this.event('response.in_progress', { response: this.responseShell('in_progress') });
  }

  private handleMessageTextDelta(text: string): void {
    if (this.messageItemId === null) {
      this.messageItemId = shortId('msg');
      this.messageOutputIndex = this.nextOutputIndex++;
      this.event('response.output_item.added', {
        output_index: this.messageOutputIndex,
        item: { type: 'message', id: this.messageItemId, role: 'assistant', status: 'in_progress', content: [] },
      });
      this.event('response.content_part.added', {
        item_id: this.messageItemId,
        output_index: this.messageOutputIndex,
        content_index: 0,
        part: { type: 'output_text', text: '', annotations: [] },
      });
    }
    this.text += text;
    this.event('response.output_text.delta', {
      item_id: this.messageItemId,
      output_index: this.messageOutputIndex,
      content_index: 0,
      delta: text,
    });
  }

  private handleToolCallDelta(tc: Json): void {
    const index = Number(tc.index ?? 0);
    let state = this.tools.get(index);
    if (!state) {
      state = {
        itemId: shortId('fc'),
        callId: String(tc.id ?? shortId('call')),
        name: '',
        args: '',
        outputIndex: this.nextOutputIndex++,
      };
      this.tools.set(index, state);
      this.event('response.output_item.added', {
        output_index: state.outputIndex,
        item: { type: 'function_call', id: state.itemId, call_id: state.callId, name: '', arguments: '', status: 'in_progress' },
      });
    }
    const fn = tc.function as Json | undefined;
    if (fn && typeof fn.name === 'string' && fn.name) state.name = fn.name;
    if (fn && typeof fn.arguments === 'string' && fn.arguments) {
      state.args += fn.arguments;
      this.event('response.function_call_arguments.delta', {
        item_id: state.itemId,
        output_index: state.outputIndex,
        delta: fn.arguments,
      });
    }
  }

  private finalItems(): Json[] {
    const items: Json[] = [];
    if (this.messageItemId !== null) {
      items.push({
        type: 'message',
        id: this.messageItemId,
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: this.text, annotations: [] }],
      });
    }
    for (const state of this.tools.values()) {
      items.push({
        type: 'function_call',
        id: state.itemId,
        call_id: state.callId,
        name: state.name,
        arguments: state.args || '{}',
        status: 'completed',
      });
    }
    return items;
  }

  private emitCompleted(): void {
    if (this.finished) return;
    this.finished = true;
    this.ensureCreated();

    if (this.messageItemId !== null) {
      this.event('response.output_text.done', {
        item_id: this.messageItemId,
        output_index: this.messageOutputIndex,
        content_index: 0,
        text: this.text,
      });
      this.event('response.content_part.done', {
        item_id: this.messageItemId,
        output_index: this.messageOutputIndex,
        content_index: 0,
        part: { type: 'output_text', text: this.text, annotations: [] },
      });
      this.event('response.output_item.done', {
        output_index: this.messageOutputIndex,
        item: {
          type: 'message',
          id: this.messageItemId,
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: this.text, annotations: [] }],
        },
      });
    }
    for (const state of this.tools.values()) {
      this.event('response.function_call_arguments.done', {
        item_id: state.itemId,
        output_index: state.outputIndex,
        arguments: state.args || '{}',
      });
      this.event('response.output_item.done', {
        output_index: state.outputIndex,
        item: {
          type: 'function_call',
          id: state.itemId,
          call_id: state.callId,
          name: state.name,
          arguments: state.args || '{}',
          status: 'completed',
        },
      });
    }

    this.event('response.completed', {
      response: {
        id: this.responseId,
        object: 'response',
        created_at: this.createdAt,
        status: 'completed',
        model: this.model,
        output: this.finalItems(),
        usage: this.usage,
        error: null,
      },
    });
  }

  private processProviderEvent(data: string): void {
    if (data === '[DONE]') {
      this.emitCompleted();
      return;
    }
    let parsed: Json;
    try {
      parsed = JSON.parse(data) as Json;
    } catch {
      console.error('[responses-stream] Failed to parse SSE data:', data.slice(0, 200));
      return;
    }

    if (parsed.usage) this.usage = usageFromChat(parsed);

    const choice = (parsed.choices as Json[] | undefined)?.[0] as Json | undefined;
    if (!choice) return;
    const delta = choice.delta as Json | undefined;
    if (!delta) return;

    const text = typeof delta.content === 'string' ? delta.content : '';
    const hasTools = Array.isArray(delta.tool_calls) && (delta.tool_calls as Json[]).length > 0;
    if (!text && !hasTools) return; // role declaration or reasoning-only chunk

    this.ensureCreated();
    if (text) this.handleMessageTextDelta(text);
    if (hasTools) {
      for (const tc of delta.tool_calls as Json[]) this.handleToolCallDelta(tc);
    }
  }

  _transform(chunk: Buffer, _encoding: string, callback: TransformCallback): void {
    this.pendingData += this.utf8.decode(chunk, { stream: true });
    const events = parseSSELines(this.pendingData);
    const lastDoubleNewline = this.pendingData.lastIndexOf('\n\n');
    if (lastDoubleNewline !== -1) {
      this.pendingData = this.pendingData.slice(lastDoubleNewline + 2);
    }
    for (const event of events) {
      this.processProviderEvent(event);
    }
    callback();
  }

  _flush(callback: TransformCallback): void {
    this.pendingData += this.utf8.decode();
    if (this.pendingData.trim()) {
      const events = parseSSELines(this.pendingData + '\n\n');
      for (const event of events) this.processProviderEvent(event);
    }
    this.emitCompleted();
    callback();
  }
}
