import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyFailure, shouldRetry, FailoverReason, TRANSIENT_REASONS, POLICY_REFUSAL_REASONS,
} from '../dist/utils/errors.js';

test('deterministic failures never cool down a provider', () => {
  const auth = classifyFailure(401, 'invalid_request_error', '{"error":{"message":"Invalid API key provided"}}');
  assert.equal(auth.reason, FailoverReason.auth);
  assert.equal(auth.retryable, false);
  assert.equal(auth.shouldCooldown, false);
  assert.equal(auth.shouldFallback, true);
  assert.equal(auth.shouldRotateCredential, true);

  // The churn signal: the retired model names its replacement — never discard it
  const retired = classifyFailure(404, 'not_found_error',
    '{"error":{"message":"deepseek-v4-flash was retired on September 25, 2026. Try gemma4:31b-cloud"}}');
  assert.equal(retired.reason, FailoverReason.model_not_found);
  assert.equal(retired.shouldCooldown, false);
  assert.equal(retired.retryable, false);
  assert.match(retired.detail, /gemma4:31b-cloud/);

  const entitled = classifyFailure(403, 'permission_error',
    '{"error":{"message":"gpt-5.4 is not included in your free usage. Upgrade for higher limits."}}');
  assert.equal(entitled.reason, FailoverReason.model_entitlement);
  assert.equal(entitled.shouldCooldown, false);
  assert.equal(entitled.shouldRotateCredential, true);

  const format = classifyFailure(400, 'invalid_request_error', '{"error":{"message":"Input must be a list"}}');
  assert.equal(format.reason, FailoverReason.format_error);
  assert.equal(format.shouldCooldown, false);
  assert.equal(format.retryable, false);
});

test('transient failures retry and cool down', () => {
  const rate = classifyFailure(429, 'rate_limit_error', '{"error":{"message":"quota exceeded"}}');
  assert.equal(rate.reason, FailoverReason.rate_limit);
  assert.equal(rate.retryable, true);
  assert.equal(rate.shouldCooldown, true);

  const upstreamRate = classifyFailure(429, 'upstream_error', 'upstream 429');
  assert.equal(upstreamRate.reason, FailoverReason.upstream_rate_limit);
  assert.equal(upstreamRate.shouldCooldown, true);

  assert.equal(classifyFailure(503, 'api_error', '').reason, FailoverReason.overloaded);
  assert.equal(classifyFailure(529, 'api_error', '').reason, FailoverReason.overloaded);
  assert.equal(classifyFailure(500, 'api_error', '').reason, FailoverReason.server_error);
  assert.equal(classifyFailure(502, 'api_error', '').reason, FailoverReason.server_error);
  assert.equal(classifyFailure(408, 'timeout', '').reason, FailoverReason.timeout);

  const transport = classifyFailure(0, 'fetch_error', '');
  assert.equal(transport.reason, FailoverReason.unknown);
  assert.equal(transport.retryable, true);
  assert.equal(transport.shouldCooldown, true);

  for (const r of [FailoverReason.timeout, FailoverReason.overloaded, FailoverReason.server_error]) {
    assert.ok(TRANSIENT_REASONS.has(r), `${r} should be transient`);
  }
});

test('billing, context overflow and policy refusals have their own classes', () => {
  const billing = classifyFailure(402, 'payment_required', 'insufficient credits');
  assert.equal(billing.reason, FailoverReason.billing);
  assert.equal(billing.shouldCooldown, false);
  assert.equal(billing.shouldRotateCredential, true);

  const overflow = classifyFailure(400, 'invalid_request_error',
    '{"error":{"message":"prompt is too long: 200000 tokens > maximum context length 131072"}}');
  assert.equal(overflow.reason, FailoverReason.context_overflow);
  assert.equal(overflow.shouldCompress, true);
  assert.equal(overflow.shouldFallback, false);
  assert.equal(overflow.shouldCooldown, false);

  assert.ok(POLICY_REFUSAL_REASONS.has(FailoverReason.content_policy_blocked));
  assert.ok(POLICY_REFUSAL_REASONS.has(FailoverReason.data_policy_denied));
});

test('shouldRetry honours retryability and the attempt budget', () => {
  const rate = classifyFailure(429, 'rate_limit_error', '');
  assert.equal(shouldRetry(rate, 0, 3), true);
  assert.equal(shouldRetry(rate, 3, 3), false);
  const auth = classifyFailure(401, 'invalid_request_error', 'invalid api key');
  assert.equal(shouldRetry(auth, 0, 3), false);
});
