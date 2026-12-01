// M3 — heuristic classifier + session pinning. The classifier maps a request
// to a capability class (the M2 tier pool); the pin keeps a session on its
// first-turn pick for cache warmth, re-resolving when the pinned provider
// falls into quarantine.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  classifyRequest, SessionPins, sessionOf, classifierEnabled, AUTO_CLASS,
} from '../dist/utils/classifier.js';
import { gatewayAutoEntry } from '../dist/utils/gateway.js';

const CLASSES = {
  'primary.coding': ['a/m'],
  'primary.reasoning': ['a/m'],
  'cheap.scratch': ['b/m'],
  vision: ['c/m'],
};

// ── Unit: the heuristic against labeled prompts ──

test('a code-and-tools request is a coding request', () => {
  const d = classifyRequest({
    tools: [{ type: 'function', function: { name: 'bash' } }],
    messages: [{ role: 'user', content: '```python\ndef f():\n    return 1\n```' }],
  }, {}, CLASSES);
  assert.equal(d.className, 'primary.coding');
  assert.equal(d.cause, 'code');
});

test('an image is a vision request, whatever the text says', () => {
  const d = classifyRequest({
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: 'what is this' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,x' } },
      ],
    }],
  }, {}, CLASSES);
  assert.equal(d.className, 'vision');
  assert.equal(d.cause, 'image');
});

test('a long deliberate reasoning prompt routes to reasoning', () => {
  const d = classifyRequest({
    messages: [{
      role: 'user',
      content: 'Why does the cache invalidation problem appear in RouteLLM? '
        + 'Explain the trade-offs step by step and analyze the root cause. '.repeat(8),
    }],
  }, {}, CLASSES);
  assert.equal(d.className, 'primary.reasoning');
  assert.equal(d.cause, 'reasoning');
});

test('short small talk defaults to the cheap class', () => {
  const d = classifyRequest({
    messages: [{ role: 'user', content: 'hi, thanks!' }],
  }, {}, CLASSES);
  assert.equal(d.className, 'cheap.scratch');
  assert.equal(d.cause, 'default');
});

test('a rule whose class is absent falls through, never invents a target', () => {
  const d = classifyRequest({
    tools: [{ type: 'function' }],
    messages: [{ role: 'user', content: '```js\nconst a = 1;\n```' }],
  }, {}, { 'cheap.scratch': ['b/m'] });  // no coding class configured
  assert.equal(d.className, 'cheap.scratch');
});

test('responses-intake items classify the same way', () => {
  const d = classifyRequest({
    input: [{ type: 'message', role: 'user', content: [
      { type: 'input_text', text: 'why does this segfault' },
      { type: 'input_image', image_url: 'data:image/png;base64,x' },
    ] }],
  }, {}, CLASSES);
  assert.equal(d.cause, 'image');
  assert.equal(d.className, 'vision');
});

// ── Unit: session pins ──

test('pins live for the TTL and expire after it', () => {
  const pins = new SessionPins(60);
  pins.set('s1', 'primary.coding', 'a', 1000);
  assert.deepEqual(pins.get('s1', 1000 + 30_000), { className: 'primary.coding', provider: 'a', expiresAt: 1000 + 60_000 });
  assert.equal(pins.get('s1', 1000 + 61_000), null, 'expired');
  assert.equal(pins.get('s1', 1000 + 30_000), null, 'a read after expiry drops it for good');
  assert.equal(pins.get('unknown'), null);
});

test('sessionOf reads the x-upb-session header', () => {
  assert.equal(sessionOf({ 'x-upb-session': 'abc' }), 'abc');
  assert.equal(sessionOf({ 'x-upb-session': '  padded  ' }), 'padded');
  assert.equal(sessionOf({ 'x-upb-session': ['first', 'second'] }), 'first', 'duplicate headers: first wins');
  assert.equal(sessionOf({}), null);
  assert.equal(sessionOf({ 'x-upb-session': '' }), null);
});

test('classifier surface constants', () => {
  assert.equal(AUTO_CLASS, 'class/auto');
  assert.equal(classifierEnabled({ classifier: { enabled: true } }), true);
  assert.equal(classifierEnabled({ classifier: {} }), false);
  assert.equal(classifierEnabled({}), false);
  assert.equal(gatewayAutoEntry(7).id, 'class/auto');
  assert.equal(gatewayAutoEntry(7).display_name, 'auto');
});

// ── E2E: class/auto through the router, pin honoured and re-resolved ──

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
}
function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

test('e2e: class/auto classifies, pins per session, re-resolves on failure', async (t) => {
  const hits = { 'mock-a': 0, 'mock-b': 0, 'mock-c': 0 };
  const servedBy = [];
  const mkMock = (name) => http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      hits[name]++;
      if (name === 'mock-a' && hits['mock-a'] > 2) {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'slow down', type: 'rate_limit_error' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id: 'chatcmpl-1', object: 'chat.completion', model: 'test-model',
        choices: [{ index: 0, message: { role: 'assistant', content: `served-by-${name}` }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
      }));
    });
  });
  const mocks = { 'mock-a': mkMock('mock-a'), 'mock-b': mkMock('mock-b'), 'mock-c': mkMock('mock-c') };
  for (const m of Object.values(mocks)) await listen(m);
  t.after(() => Promise.all(Object.values(mocks).map(close)));

  const dir = mkdtempSync(join(tmpdir(), 'upb-classifier-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  writeFileSync(join(dir, 'routes.yaml'), `version: 1
defaults:
  port: 0
  retries: 0
providers:
  mock-a: {kind: upb, enabled: true, base_url: 'http://127.0.0.1:${mocks['mock-a'].address().port}/v1', timeout: 5000, models: {test-model: {}}}
  mock-b: {kind: upb, enabled: true, base_url: 'http://127.0.0.1:${mocks['mock-b'].address().port}/v1', timeout: 5000, models: {test-model: {}}}
  mock-c: {kind: upb, enabled: true, base_url: 'http://127.0.0.1:${mocks['mock-c'].address().port}/v1', timeout: 5000, models: {test-model: {}}}
classes:
  coding.fast: [mock-a/test-model, mock-c/test-model]
  cheap.scratch: [mock-b/test-model]
classifier:
  enabled: true
  coding_class: coding.fast
  default_class: cheap.scratch
  pin_ttl_seconds: 60
active_provider: mock-a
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

  const routerPort = await new Promise((resolve, reject) => {
    if (server.listening) return resolve(server.address().port);
    server.once('listening', () => resolve(server.address().port));
    setTimeout(() => reject(new Error('router never listened')), 5000).unref();
  });
  const base = `http://127.0.0.1:${routerPort}`;

  const post = (messages, session) => fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(session ? { 'x-upb-session': session } : {}),
    },
    body: JSON.stringify({ model: 'class/auto', messages }),
  });

  const codePrompt = [
    { role: 'user', content: '```python\ndef f():\n    return 1\n```' },
  ];
  const smallTalk = [{ role: 'user', content: 'hi, thanks!' }];

  // 1. first turn of session s1: a code request → the coding chain winner
  const r1 = await post(codePrompt, 's1');
  servedBy.push((await r1.json()).choices[0].message.content);
  assert.equal(servedBy[0], 'served-by-mock-a');

  // 2. same session, small talk now: the PIN holds the coding class
  const r2 = await post(smallTalk, 's1');
  servedBy.push((await r2.json()).choices[0].message.content);
  assert.equal(servedBy[1], 'served-by-mock-a', 'pin keeps the first-turn pick');

  // 3. a different session classifies fresh: small talk → the cheap class
  const r3 = await post(smallTalk, 's2');
  servedBy.push((await r3.json()).choices[0].message.content);
  assert.equal(servedBy[2], 'served-by-mock-b');

  // 4. the pinned provider goes rate-limited → the client sees the 429
  //    and mock-a lands in quarantine
  const r4 = await post(smallTalk, 's1');
  assert.equal(r4.status, 429);
  assert.equal(hits['mock-a'], 3);

  // 5. the pin re-resolves: same session, coding class, next chain member
  const r5 = await post(smallTalk, 's1');
  servedBy.push((await r5.json()).choices[0].message.content);
  assert.equal(servedBy[3], 'served-by-mock-c', 'quarantined pin re-resolved to the next member');
  assert.equal(hits['mock-a'], 3, 'no further traffic to the quarantined provider');

  // 6. discovery: class/auto is listed when the classifier is enabled
  const models = await (await fetch(`${base}/v1/models?limit=1000`)).json();
  assert.ok(models.data.some(m => m.id === 'class/auto'));
});
