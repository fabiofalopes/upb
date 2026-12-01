// ── Failure taxonomy ──
// A lean server-side port of Hermes' agent/error_classifier.py: the typed
// FailoverReason vocabulary, its recovery-hint bundles, and a classifier for
// what an upstream proxy can observe (HTTP status + error type + body text).
// Hermes keeps the deep body-pattern engine client-side; this carries only
// the high-signal patterns. The rule that matters most: deterministic
// failures (auth, entitlement, retired models, format) must NEVER quarantine
// a provider — only transient classes earn a cooldown.

export enum FailoverReason {
  auth = 'auth',
  auth_permanent = 'auth_permanent',
  billing = 'billing',
  rate_limit = 'rate_limit',
  upstream_rate_limit = 'upstream_rate_limit',
  upstream_blocked = 'upstream_blocked',
  overloaded = 'overloaded',
  server_error = 'server_error',
  timeout = 'timeout',
  ssl_cert_verification = 'ssl_cert_verification',
  context_overflow = 'context_overflow',
  payload_too_large = 'payload_too_large',
  image_too_large = 'image_too_large',
  image_corrupt = 'image_corrupt',
  model_not_found = 'model_not_found',
  provider_policy_blocked = 'provider_policy_blocked',
  data_policy_denied = 'data_policy_denied',
  content_policy_blocked = 'content_policy_blocked',
  model_entitlement = 'model_entitlement',
  incomplete_response = 'incomplete_response',
  format_error = 'format_error',
  role_alternation = 'role_alternation',
  invalid_encrypted_content = 'invalid_encrypted_content',
  multimodal_tool_content_unsupported = 'multimodal_tool_content_unsupported',
  reasoning_mandatory = 'reasoning_mandatory',
  thinking_signature = 'thinking_signature',
  long_context_tier = 'long_context_tier',
  oauth_long_context_beta_forbidden = 'oauth_long_context_beta_forbidden',
  llama_cpp_grammar_pattern = 'llama_cpp_grammar_pattern',
  unknown = 'unknown',
}

// Transient transport verdicts: the provider is expected back.
export const TRANSIENT_REASONS: ReadonlySet<FailoverReason> = new Set([
  FailoverReason.timeout,
  FailoverReason.overloaded,
  FailoverReason.server_error,
]);

// A refusal of the request's content or data policy: no resend changes it.
export const POLICY_REFUSAL_REASONS: ReadonlySet<FailoverReason> = new Set([
  FailoverReason.content_policy_blocked,
  FailoverReason.data_policy_denied,
  FailoverReason.provider_policy_blocked,
]);

export interface Classification {
  reason: FailoverReason;
  retryable: boolean;              // a same-provider retry is worthwhile
  shouldCooldown: boolean;          // quarantining the provider on this class is correct
  shouldFallback: boolean;          // a different provider may succeed
  shouldRotateCredential: boolean;  // the credential, not the provider, is the suspect
  shouldCompress: boolean;          // fix the payload, not the route
  detail?: string;                 // e.g. a retired model's named replacement
}

type Action = Pick<
  Classification,
  'retryable' | 'shouldCooldown' | 'shouldFallback' | 'shouldRotateCredential' | 'shouldCompress'
>;

// Recovery-hint bundles, mirroring Hermes' _ROTATE_FALLBACK / _ABORT_FALLBACK.
const ROTATE_FALLBACK = { shouldRotateCredential: true, shouldFallback: true } as const;
const ABORT_FALLBACK = { retryable: false, shouldFallback: true } as const;

// The action matrix. Entries this proxy cannot produce (Hermes client-side
// vocabulary: image_*, role_alternation, thinking_signature, …) keep the
// bundle Hermes assigns them, so log lines correlate across the chain.
const ACTIONS: Record<FailoverReason, Action> = {
  auth: { retryable: false, shouldCooldown: false, ...ROTATE_FALLBACK, shouldCompress: false },
  auth_permanent: { retryable: false, shouldCooldown: false, shouldFallback: true, shouldRotateCredential: false, shouldCompress: false },
  billing: { retryable: false, shouldCooldown: false, ...ROTATE_FALLBACK, shouldCompress: false },
  rate_limit: { retryable: true, shouldCooldown: true, ...ROTATE_FALLBACK, shouldCompress: false },
  upstream_rate_limit: { retryable: true, shouldCooldown: true, shouldFallback: true, shouldRotateCredential: false, shouldCompress: false },
  upstream_blocked: { ...ABORT_FALLBACK, shouldCooldown: false, shouldRotateCredential: false, shouldCompress: false },
  overloaded: { retryable: true, shouldCooldown: true, shouldFallback: true, shouldRotateCredential: false, shouldCompress: false },
  server_error: { retryable: true, shouldCooldown: true, shouldFallback: true, shouldRotateCredential: false, shouldCompress: false },
  timeout: { retryable: true, shouldCooldown: true, shouldFallback: true, shouldRotateCredential: false, shouldCompress: false },
  ssl_cert_verification: { ...ABORT_FALLBACK, shouldCooldown: false, shouldRotateCredential: false, shouldCompress: false },
  context_overflow: { retryable: false, shouldCooldown: false, shouldFallback: false, shouldRotateCredential: false, shouldCompress: true },
  payload_too_large: { retryable: false, shouldCooldown: false, shouldFallback: false, shouldRotateCredential: false, shouldCompress: true },
  image_too_large: { ...ABORT_FALLBACK, shouldCooldown: false, shouldRotateCredential: false, shouldCompress: true },
  image_corrupt: { ...ABORT_FALLBACK, shouldCooldown: false, shouldRotateCredential: false, shouldCompress: false },
  model_not_found: { ...ABORT_FALLBACK, shouldCooldown: false, shouldRotateCredential: false, shouldCompress: false },
  provider_policy_blocked: { ...ABORT_FALLBACK, shouldCooldown: false, shouldRotateCredential: false, shouldCompress: false },
  data_policy_denied: { retryable: false, shouldCooldown: false, shouldFallback: false, shouldRotateCredential: false, shouldCompress: false },
  content_policy_blocked: { ...ABORT_FALLBACK, shouldCooldown: false, shouldRotateCredential: false, shouldCompress: false },
  model_entitlement: { retryable: false, shouldCooldown: false, ...ROTATE_FALLBACK, shouldCompress: false },
  incomplete_response: { ...ABORT_FALLBACK, shouldCooldown: false, shouldRotateCredential: false, shouldCompress: false },
  format_error: { ...ABORT_FALLBACK, shouldCooldown: false, shouldRotateCredential: false, shouldCompress: false },
  role_alternation: { ...ABORT_FALLBACK, shouldCooldown: false, shouldRotateCredential: false, shouldCompress: false },
  invalid_encrypted_content: { ...ABORT_FALLBACK, shouldCooldown: false, shouldRotateCredential: false, shouldCompress: false },
  multimodal_tool_content_unsupported: { ...ABORT_FALLBACK, shouldCooldown: false, shouldRotateCredential: false, shouldCompress: false },
  reasoning_mandatory: { retryable: false, shouldCooldown: false, shouldFallback: false, shouldRotateCredential: false, shouldCompress: false },
  thinking_signature: { ...ABORT_FALLBACK, shouldCooldown: false, shouldRotateCredential: false, shouldCompress: false },
  long_context_tier: { ...ABORT_FALLBACK, shouldCooldown: false, shouldRotateCredential: false, shouldCompress: false },
  oauth_long_context_beta_forbidden: { ...ABORT_FALLBACK, shouldCooldown: false, shouldRotateCredential: false, shouldCompress: false },
  llama_cpp_grammar_pattern: { ...ABORT_FALLBACK, shouldCooldown: false, shouldRotateCredential: false, shouldCompress: false },
  unknown: { retryable: true, shouldCooldown: true, shouldFallback: true, shouldRotateCredential: false, shouldCompress: false },
};

// High-signal body patterns only — the deep engine stays client-side.
const RETIRED_MARKER = /was retired on/i;
const RETIRED_REPLACEMENT = /\b(?:try|use)\s+([^\s"',.]+)/i;
const ENTITLEMENT_RE = /not included in your|upgrade (?:for|to)|available in (?:pro|team|enterprise|higher tier)/i;
const AUTH_RE = /invalid api key|unauthori[sz]ed|authentication|api key (?:is )?(?:incorrect|invalid|expired)/i;
const MODEL_MISSING_RE = /invalid model|does not exist|unknown model|not a valid model/i;
const CONTEXT_OVERFLOW_RE = /prompt is too long|maximum context length|context (?:length|window).{0,40}(?:exceed|too long|maximum)/i;
const CONTENT_POLICY_RE = /content policy|policy_violation|safety system/i;

export function classifyFailure(statusCode: number, errorType: string, bodyText = ''): Classification {
  const t = (errorType || '').toLowerCase();
  const lower = bodyText.toLowerCase();

  // The churn signal: a retired model names its own replacement — keep it.
  if (RETIRED_MARKER.test(bodyText)) {
    const repl = bodyText.match(RETIRED_REPLACEMENT);
    return {
      reason: FailoverReason.model_not_found,
      ...ACTIONS[FailoverReason.model_not_found],
      detail: `model retired upstream${repl ? `; provider suggests: ${repl[1]}` : ''}`,
    };
  }

  let reason: FailoverReason;
  if (statusCode === 0 || t.includes('fetch_error') || t.includes('network')) {
    reason = FailoverReason.unknown;                        // transport: retry, cool on exhaustion
  } else if (t.includes('timeout') || statusCode === 408) {
    reason = FailoverReason.timeout;
  } else if (statusCode === 429) {
    reason = t.includes('upstream') ? FailoverReason.upstream_rate_limit : FailoverReason.rate_limit;
  } else if (statusCode === 402) {
    reason = FailoverReason.billing;
  } else if (statusCode === 401 || AUTH_RE.test(lower)) {
    reason = FailoverReason.auth;
  } else if (statusCode === 403) {
    reason = ENTITLEMENT_RE.test(lower) ? FailoverReason.model_entitlement : FailoverReason.upstream_blocked;
  } else if (statusCode === 404 || MODEL_MISSING_RE.test(lower)) {
    reason = FailoverReason.model_not_found;
  } else if (statusCode === 413) {
    reason = FailoverReason.payload_too_large;
  } else if (statusCode === 400) {
    if (CONTEXT_OVERFLOW_RE.test(lower)) reason = FailoverReason.context_overflow;
    else if (CONTENT_POLICY_RE.test(lower)) reason = FailoverReason.content_policy_blocked;
    else reason = FailoverReason.format_error;
  } else if (statusCode === 503 || statusCode === 529) {
    reason = FailoverReason.overloaded;
  } else if (statusCode >= 500) {
    reason = FailoverReason.server_error;
  } else if (statusCode >= 400) {
    reason = FailoverReason.format_error;
  } else {
    reason = FailoverReason.unknown;
  }

  return { reason, ...ACTIONS[reason] };
}

export function shouldRetry(classification: Classification, attempt: number, maxRetries: number): boolean {
  if (!classification.retryable) return false;
  if (attempt >= maxRetries) return false;
  return true;
}

export function getRetryDelay(attempt: number): number {
  // Exponential backoff with jitter
  const base = Math.min(1000 * Math.pow(2, attempt), 30_000);
  return base + Math.random() * 1000;
}
