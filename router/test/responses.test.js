// M8 — OpenAI Responses intake (Codex). Unit tests for the pure translations
// and stream transformer, plus a mock-upstream e2e through /v1/responses.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  responsesRequestToChat, chatToResponsesResponse, ChatToResponsesStream,
} from '../dist/utils/responses.js';

// ── Unit: request translation ──

test('responses request → chat body: instructions, input items, tools, knobs', () => {
  const chat = responsesRequestToChat({
    model: 'm',
    instructions: 'Be terse.',
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
      { type: 'function_call', name: 'get_weather', arguments: '{"city":"Lisbon"}', call_id: 'call_1' },
      { type: 'function_call_output', call_id: 'call_1', output: '{"temp":21}' },
    ],
    tools: [{ type: 'function', name: 'get_weather', description: 'weather', parameters: { type: 'object' } }],
    tool_choice: { type: 'function', name: 'get_weather' },
    max_output_tokens: 512,
    stream: true,
    store: false,
    reasoning: { effort: 'high' },
  });

  const messages = chat.messages;
  assert.deepEqual(messages[0], { role: 'system', content: 'Be terse.' });
  assert.deepEqual(messages[1], { role: 'user', content: 'hi' });
  assert.equal(messages[2].role, 'assistant');
  assert.equal(messages[2].tool_calls[0].id, 'call_1');
  assert.equal(messages[2].tool_calls[0].function.name, 'get_weather');
  assert.deepEqual(messages[3], { role: 'tool', tool_call_id: 'call_1', content: '{"temp":21}' });

  assert.equal(chat.tools[0].function.name, 'get_weather');
  assert.equal(chat.tool_choice.function.name, 'get_weather');
  assert.equal(chat.max_tokens, 512);
  assert.equal(chat.stream, true);
  assert.ok(!('store' in chat), 'store must be dropped');
  assert.ok(!('reasoning' in chat), 'reasoning must be dropped');
});

test('string input maps to a single user message', () => {
  const chat = responsesRequestToChat({ model: 'm', input: 'hello' });
  assert.deepEqual(chat.messages, [{ role: 'user', content: 'hello' }]);
});

// ── Unit: response translation ──

test('chat completion → responses object: message + function_call + usage', () => {
  const out = chatToResponsesResponse({
    choices: [{
      message: {
        role: 'assistant',
        content: 'Checking.',
        tool_calls: [{ id: 'call_9', function: { name: 'get_weather', arguments: '{"city":"Porto"}' } }],
      },
      finish_reason: 'tool_calls',
    }],
    usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
  }, 'test-model');

  assert.equal(out.object, 'response');
  assert.equal(out.status, 'completed');
  assert.equal(out.model, 'test-model');
  assert.equal(out.output.length, 2);
  assert.equal(out.output[0].type, 'message');
  assert.equal(out.output[0].content[0].type, 'output_text');
  assert.equal(out.output[0].content[0].text, 'Checking.');
  assert.equal(out.output[1].type, 'function_call');
  assert.equal(out.output[1].call_id, 'call_9');
  assert.equal(out.output[1].name, 'get_weather');
  assert.deepEqual(out.usage, { input_tokens: 5, output_tokens: 2, total_tokens: 7 });
});

// ── Unit: stream transformer event contract ──

function parseSSE(text) {
  return text.split('\n\n').filter(Boolean).map(block => {
    const ev = { event: null, data: null };
    for (const line of block.split('\n')) {
      if (line.startsWith('event: ')) ev.event = line.slice(7);
      else if (line.startsWith('data: ')) ev.data = JSON.parse(line.slice(6));
    }
    return ev;
  });
}

function chunk(content, extra = {}) {
  return 'data: ' + JSON.stringify({
    id: 'c1', object: 'chat.completion.chunk', model: 'm',
    choices: [{ index: 0, delta: { ...extra, ...(content !== null ? { content } : {}) }, finish_reason: null }],
  }) + '\n\n';
}

test('chat SSE → responses SSE: the full event lifecycle', async () => {
  const payload =
    chunk(null, { role: 'assistant' }) +
    chunk('Hello ') +
    chunk('world') +
    'data: ' + JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', model: 'm', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"lo' } }] }, finish_reason: null }] }) + '\n\n' +
    'data: ' + JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', model: 'm', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: 'cation":"Lisbon"}' } }] }, finish_reason: 'tool_calls' }] }) + '\n\n' +
    'data: ' + JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', model: 'm', choices: [], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } }) + '\n\n' +
    'data: [DONE]\n\n';

  const text = await new Promise((resolve) => {
    const t = new ChatToResponsesStream('m');
    const out = [];
    t.on('data', d => out.push(d.toString('utf-8')));
    t.on('end', () => resolve(out.join('')));
    // Split mid-JSON AND mid-multi-byte to prove the decode discipline
    const bytes = Buffer.from(payload, 'utf-8');
    const cut = bytes.indexOf(Buffer.from('ção')) + 2; // inside the multi-byte 'ç'... 'ção' appears in "Lisbon"}' args
    t.write(bytes.subarray(0, cut));
    t.write(bytes.subarray(cut));
    t.end();
  });

  const events = parseSSE(text);
  const names = events.map(e => e.event);
  assert.equal(names[0], 'response.created');
  assert.equal(names[1], 'response.in_progress');
  assert.ok(names.includes('response.output_item.added'));
  const textDeltas = events.filter(e => e.event === 'response.output_text.delta').map(e => e.data.delta);
  assert.deepEqual(textDeltas, ['Hello ', 'world']);
  assert.ok(!text.includes('\uFFFD'), 'multi-byte split must not leak U+FFFD');

  const fcAdded = events.find(e => e.event === 'response.output_item.added' && e.data.item.type === 'function_call');
  assert.equal(fcAdded.data.item.call_id, 'call_1');
  const argDeltas = events.filter(e => e.event === 'response.function_call_arguments.delta').map(e => e.data.delta);
  assert.deepEqual(argDeltas, ['{"lo', 'cation":"Lisbon"}']);
  assert.equal(argDeltas[0] && events.filter(e => e.event === 'response.function_call_arguments.delta')[0].data.item_id, fcAdded.data.item.id);

  const completed = events[events.length - 1];
  assert.equal(completed.event, 'response.completed');
  assert.equal(completed.data.response.status, 'completed');
  assert.deepEqual(completed.data.response.usage, { input_tokens: 5, output_tokens: 2, total_tokens: 7 });
  assert.equal(completed.data.response.output.length, 2);
  assert.equal(completed.data.response.output[1].arguments, '{"location":"Lisbon"}');
  // sequence numbers are monotonic from 0
  const seqs = events.map(e => e.data.sequence_number);
  assert.deepEqual(seqs, seqs.map((_, i) => i));
});

// ── E2E: /v1/responses through the router against a mock chat upstream ──

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
}
function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

test('e2e: /v1/responses non-stream and stream, translated to chat upstream', async (t) => {
  const captured = [];
  const mock = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      const body = JSON.parse(raw);
      captured.push(body);
      if (body.stream === true) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('data: ' + JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', model: 'test-model', choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] }) + '\n\n');
        res.write('data: ' + JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', model: 'test-model', choices: [{ index: 0, delta: { content: 'Hello ' }, finish_reason: null }] }) + '\n\n');
        res.write('data: ' + JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', model: 'test-model', choices: [{ index: 0, delta: { content: 'world' }, finish_reason: 'stop' }] }) + '\n\n');
        res.write('data: ' + JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', model: 'test-model', choices: [], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } }) + '\n\n');
        res.end('data: [DONE]\n\n');
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          id: 'chatcmpl-1', object: 'chat.completion', model: 'test-model',
          choices: [{ index: 0, message: { role: 'assistant', content: 'served-by-mock' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
        }));
      }
    });
  });
  await listen(mock);
  t.after(() => close(mock));

  const dir = mkdtempSync(join(tmpdir(), 'upb-responses-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  writeFileSync(join(dir, 'routes.yaml'), `version: 1
defaults:
  port: 0
  retries: 0
providers:
  mock:
    kind: upb
    enabled: true
    base_url: http://127.0.0.1:${mock.address().port}/v1
    timeout: 5000
    models:
      test-model: {}
active_provider: mock
`);

  const ENV_KEYS = ['UPB_CONFIG', 'UPB_PROVIDER', 'UPB_BASE_URL', 'USAGE_LOG'];
  const saved = {};
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  t.after(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });
  process.env.UPB_CONFIG = join(dir, 'routes.yaml');
  process.env.USAGE_LOG = join(dir, 'usage.jsonl');
  delete process.env.UPB_PROVIDER;
  delete process.env.UPB_BASE_URL;

  const { server } = await import('../dist/index.js');
  t.after(() => new Promise((resolve) => server.close(resolve)));

  // port 0 → the OS assigned a free one; read it back from the bound server (no probe race)
  const routerPort = await new Promise((resolve, reject) => {
    if (server.listening) return resolve(server.address().port);
    server.once('listening', () => resolve(server.address().port));
    setTimeout(() => reject(new Error('router never listened')), 5000).unref();
  });

  const base = `http://127.0.0.1:${routerPort}`;

  const responsesRequest = {
    model: 'mock/test-model',
    instructions: 'sys prompt',
    input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }],
  };

  // Non-stream: chat JSON translated back to a Responses object
  const sync = await fetch(`${base}/v1/responses`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...responsesRequest, stream: false }),
  });
  assert.equal(sync.status, 200);
  const syncBody = await sync.json();
  assert.equal(syncBody.object, 'response');
  assert.equal(syncBody.status, 'completed');
  assert.equal(syncBody.output[0].content[0].text, 'served-by-mock');
  assert.equal(syncBody.usage.input_tokens, 5);

  // The upstream saw a translated CHAT body
  const upstreamBody = captured[0];
  assert.equal(upstreamBody.model, 'test-model');
  assert.deepEqual(upstreamBody.messages[0], { role: 'system', content: 'sys prompt' });
  assert.deepEqual(upstreamBody.messages[1], { role: 'user', content: 'hi' });
  assert.ok(!upstreamBody.instructions);

  // Stream: chat SSE translated back to Responses SSE
  const streamRes = await fetch(`${base}/v1/responses`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...responsesRequest, stream: true }),
  });
  assert.equal(streamRes.status, 200);
  assert.match(streamRes.headers.get('content-type') || '', /text\/event-stream/);
  const streamText = await streamRes.text();
  const events = parseSSE(streamText);
  const names = events.map(e => e.event);
  assert.equal(names[0], 'response.created');
  assert.deepEqual(
    events.filter(e => e.event === 'response.output_text.delta').map(e => e.data.delta),
    ['Hello ', 'world'],
  );
  const completed = events[events.length - 1];
  assert.equal(completed.event, 'response.completed');
  assert.equal(completed.data.response.output[0].content[0].text, 'Hello world');
  assert.equal(completed.data.response.usage.total_tokens, 7);

  // The streaming upstream call also carried the translated chat body
  assert.equal(captured[1].model, 'test-model');
  assert.deepEqual(captured[1].messages[1], { role: 'user', content: 'hi' });
});
