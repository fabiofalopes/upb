// The Claude Code gateway model-discovery contract:
// GET /v1/models?limit=1000 → {data:[{id, display_name, description}]}.
import test from 'node:test';
import assert from 'node:assert/strict';
import { listGatewayModels } from '../dist/utils/gateway.js';

test('lists namespaced ids, claude wire names and bare lane aliases with display metadata', () => {
  const models = listGatewayModels({
    'mock-a': {
      models: { 'test-model': {} },
      model_map: { 'claude-opus-4-6': 'mock-a/big-opus', 'mock-a': 'glm53flash/GLM-5.3-Flash' },
    },
    'off': { enabled: false, models: { nope: {} } },
  }, 1234);

  assert.deepEqual(models.map(m => m.id).sort(),
    ['claude-opus-4-6', 'mock-a', 'mock-a/test-model'].sort());

  const wire = models.find(m => m.id === 'claude-opus-4-6');
  assert.equal(wire.display_name, 'claude-opus-4-6');
  assert.match(wire.description, /big-opus/);
  assert.equal(wire.owned_by, 'mock-a');
  assert.equal(wire.created, 1234);
  assert.equal(wire.object, 'model');

  const ns = models.find(m => m.id === 'mock-a/test-model');
  assert.equal(ns.display_name, 'test-model');
  assert.match(ns.description, /mock-a/);

  const lane = models.find(m => m.id === 'mock-a');
  assert.match(lane.description, /GLM-5\.3-Flash/);
});

test('dedupes ids advertised by more than one provider', () => {
  const models = listGatewayModels({
    a: { model_map: { 'claude-sonnet-5': 'a/x' } },
    b: { model_map: { 'claude-sonnet-5': 'b/y' } },
  });
  assert.equal(models.filter(m => m.id === 'claude-sonnet-5').length, 1);
  assert.equal(models.length, 1);
});

test('an empty provider set yields an empty (still valid) list', () => {
  assert.deepEqual(listGatewayModels({}), []);
  assert.deepEqual(listGatewayModels(undefined), []);
});
