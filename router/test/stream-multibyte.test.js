// Regression: multi-byte UTF-8 split across SSE chunk boundaries.
// Buffer.toString('utf-8') per chunk emits U+FFFD when a chunk ends mid
// character — the claude-code-router #1672 bug class.
import test from 'node:test';
import assert from 'node:assert/strict';
import { AnthropicStreamTransformer } from '../dist/utils/stream.js';

const CONTENT = 'çáà — 你好 — 🚀 end';

function ssePayload(content) {
  return 'data: ' + JSON.stringify({
    id: 'c1', object: 'chat.completion.chunk', model: 'test-model',
    choices: [{ index: 0, delta: { content }, finish_reason: null }],
  }) + '\n\n' + 'data: [DONE]\n\n';
}

function run(chunks) {
  return new Promise((resolve) => {
    const t = new AnthropicStreamTransformer('test-model');
    const out = [];
    t.on('data', (d) => out.push(d.toString('utf-8')));
    t.on('end', () => resolve(out.join('')));
    for (const c of chunks) t.write(c);
    t.end();
  });
}

test('a multi-byte character split across chunks reassembles intact', async () => {
  const bytes = Buffer.from(ssePayload(CONTENT), 'utf-8');
  // Split at EVERY byte boundary: a U+FFFD at any cut is the regression.
  for (let cut = 1; cut < bytes.length - 1; cut++) {
    const text = await run([bytes.subarray(0, cut), bytes.subarray(cut)]);
    assert.ok(!text.includes('\uFFFD'), `U+FFFD leaked at cut ${cut}`);
    assert.ok(text.includes(CONTENT), `content corrupted at cut ${cut}`);
  }
});

test('a four-byte emoji split across three chunks survives', async () => {
  const full = Buffer.from(ssePayload('x🚀y'), 'utf-8');
  const emojiAt = full.indexOf(Buffer.from('🚀', 'utf-8'));
  assert.ok(emojiAt > 0, 'emoji should be in the payload');
  const cut1 = emojiAt + 1;
  const cut2 = emojiAt + 3;
  const text = await run([full.subarray(0, cut1), full.subarray(cut1, cut2), full.subarray(cut2)]);
  assert.ok(!text.includes('\uFFFD'), 'U+FFFD leaked on the 3-way split');
  assert.ok(text.includes('x🚀y'), 'emoji corrupted on the 3-way split');
});
