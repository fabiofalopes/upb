// M2 — capability classes: a stable name over an ordered provider/model chain.
// The chain resolves at request time; a quarantined member is skipped by
// re-resolution, so failover across providers is the class's own semantics.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gatewayClassEntries } from '../dist/utils/gateway.js';

// ── Unit: gateway listing ──

test('classes are listed as class/<name> with the chain as description', () => {
  const entries = gatewayClassEntries({ 'coding.fast': ['a/m1', 'b/m2'] }, 42);
  assert.equal(entries.length, 1);
  const e = entries[0];
  assert.equal(e.id, 'class/coding.fast');
  assert.equal(e.object, 'model');
  assert.equal(e.display_name, 'coding.fast');
  assert.equal(e.description, 'capability class → a/m1 → b/m2');
  assert.equal(e.owned_by, 'upb');
  assert.equal(e.created, 42);
});

test('an absent classes block yields no entries', () => {
  assert.deepEqual(gatewayClassEntries(), []);
});

// ── E2E: class intake through the router against mock upstreams ──

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
}
function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

test('e2e: class/coding.fast serves, then fails over across providers', async (t) => {
  const hits = { 'mock-a': 0, 'mock-b': 0 };
  const captured = [];
  const mkMock = (name, content) => http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      hits[name]++;
      const body = JSON.parse(raw);
      captured.push(body);
      if (name === 'mock-a') {
        // the winner member is permanently rate-limited
        res.writeHead(429, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'slow down', type: 'rate_limit_error' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id: 'chatcmpl-1', object: 'chat.completion', model: body.model,
        choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
      }));
    });
  });
  const mockA = mkMock('mock-a', 'served-by-a');
  const mockB = mkMock('mock-b', 'served-by-b');
  await listen(mockA);
  await listen(mockB);
  t.after(() => Promise.all([close(mockA), close(mockB)]));

  const dir = mkdtempSync(join(tmpdir(), 'upb-classes-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  writeFileSync(join(dir, 'routes.yaml'), `version: 1
defaults:
  port: 0
  retries: 0
providers:
  mock-a:
    kind: upb
    enabled: true
    base_url: http://127.0.0.1:${mockA.address().port}/v1
    timeout: 5000
    models:
      test-model: {}
  mock-b:
    kind: upb
    enabled: true
    base_url: http://127.0.0.1:${mockB.address().port}/v1
    timeout: 5000
    models:
      test-model: {}
classes:
  coding.fast:
    - mock-a/test-model
    - mock-b/test-model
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

  const post = (model) => fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] }),
  });

  // Request 1: the class winner is the first chain member — mock-a, which
  // 429s. The client sees the 429 and mock-a is quarantined.
  const first = await post('class/coding.fast');
  assert.equal(first.status, 429);
  assert.equal(hits['mock-a'], 1);

  // Request 2: re-resolution skips the quarantined member → mock-b serves,
  // with the member's own upstream id in the body.
  const second = await post('class/coding.fast');
  assert.equal(second.status, 200);
  const body = await second.json();
  assert.equal(body.choices[0].message.content, 'served-by-b');
  assert.equal(captured[1].model, 'test-model');
  assert.equal(hits['mock-a'], 1, 'no further traffic to the quarantined member');
  assert.equal(hits['mock-b'], 1);

  // Discovery: the class is listed for harnesses to pin
  const models = await (await fetch(`${base}/v1/models?limit=1000`)).json();
  const cls = models.data.find(m => m.id === 'class/coding.fast');
  assert.ok(cls, 'class listed in /v1/models');
  assert.equal(cls.display_name, 'coding.fast');
  assert.match(cls.description, /mock-a\/test-model → mock-b\/test-model/);

  // Unknown class: a clear error naming the known classes
  const unknown = await post('class/nope');
  assert.equal(unknown.status, 502);
  const errBody = await unknown.json();
  assert.match(errBody.error.message, /unknown class 'nope' — known classes: coding\.fast/);
});
