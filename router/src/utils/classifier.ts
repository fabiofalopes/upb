// ── Request classifier + session pinning (L3 selection) ──
// A no-dependency weighted heuristic: score a request on a handful of
// dimensions (code presence, reasoning markers, length, images, tools) and
// map the winner to a capability class — the tier pool the router then
// resolves through the M2 chain machinery. Sub-millisecond, zero API calls.
//
// Reference: LiteLLM complexity_router's heuristic classifier (7 dimensions,
// keyword rules before the scorer) and its session_affinity TTL — ported as
// semantics, not code. Cause is recorded per decision, as the reference does.

import type { RouterConfig } from '../middleware/router-config.js';

export interface ClassifierConfig {
  enabled?: boolean;
  default_class?: string;
  image_class?: string;
  coding_class?: string;
  reasoning_class?: string;
  pin_ttl_seconds?: number;
}

export interface ClassDecision {
  className: string;
  cause: 'image' | 'code' | 'reasoning' | 'default';
  scores: Record<string, number>;
}

export const DEFAULTS: Required<Omit<ClassifierConfig, 'enabled'>> = {
  default_class: 'cheap.scratch',
  image_class: 'vision',
  coding_class: 'primary.coding',
  reasoning_class: 'primary.reasoning',
  pin_ttl_seconds: 1800,
};

// ── Dimension scoring ──
// Regexes are deliberately cheap: this runs on every auto-classified request.

const CODE_PATTERNS: RegExp[] = [
  /```/,                        // fenced code
  /\b(traceback|stack trace|exception|segfault|compile error)\b/i,
  /\b(def |function |class |import |const |return |SELECT .* FROM)\b/,
  /\.(py|ts|js|go|rs|yaml|json|sh)\b/,
];

const REASONING_PATTERNS: RegExp[] = [
  /\b(why|explain|analyze|prove|derive|step[- ]by[- ]step|trade[- ]?offs?|compare)\b/i,
  /\b(root cause|design decision|architecture|implications)\b/i,
];

const SIMPLE_PATTERNS: RegExp[] = [
  /^(hi|hey|hello|thanks|thank you|ok|okay|done|yes|no)\b/i,
];

interface RequestText {
  text: string;
  messageCount: number;
  hasImage: boolean;
  hasTools: boolean;
}

function extractRequestText(body: Record<string, unknown>): RequestText {
  let text = '';
  let messageCount = 0;
  let hasImage = false;
  const messages = (body.messages as Array<Record<string, unknown>>) || [];
  for (const m of messages) {
    messageCount++;
    const content = m.content;
    if (typeof content === 'string') {
      text += content + '\n';
    } else if (Array.isArray(content)) {
      for (const part of content) {
        const p = part as Record<string, unknown>;
        if (p.type === 'text' && typeof p.text === 'string') text += p.text + '\n';
        if (p.type === 'image_url' || p.type === 'image' || p.type === 'input_image') hasImage = true;
      }
    }
  }
  // Responses-intake requests carry items, not messages — the chat body the
  // router builds has messages by then, but classify defensively anyway.
  const input = body.input;
  if (!messages.length && Array.isArray(input)) {
    for (const item of input as Array<Record<string, unknown>>) {
      if (item.type === 'message' && Array.isArray(item.content)) {
        messageCount++;
        for (const part of item.content as Array<Record<string, unknown>>) {
          if (part.type === 'input_text' && typeof part.text === 'string') text += part.text + '\n';
          if (part.type === 'input_image') hasImage = true;
        }
      }
    }
  }
  const hasTools = Array.isArray(body.tools) && body.tools.length > 0;
  return { text, messageCount, hasImage, hasTools };
}

/**
 * Classify a request to a capability class. Hard rules first (an image needs
 * a vision-capable model — no score can change that), then the weighted
 * dimensions, then the default. The picked class must exist in the config's
 * classes block; otherwise the default class decides.
 */
export function classifyRequest(
  body: Record<string, unknown>,
  config: ClassifierConfig = {},
  classes: Record<string, string[]> = {},
): ClassDecision {
  const cfg = { ...DEFAULTS, ...config };
  const r = extractRequestText(body);

  const count = (patterns: RegExp[]) =>
    patterns.reduce((n, re) => n + (re.test(r.text) ? 1 : 0), 0);

  const scores = {
    tokens: r.text.length,
    code: count(CODE_PATTERNS) + (r.hasTools ? 2 : 0),
    reasoning: count(REASONING_PATTERNS),
    simple: count(SIMPLE_PATTERNS) + (r.messageCount <= 1 && r.text.length < 120 ? 1 : 0),
    images: r.hasImage ? 1 : 0,
    messages: r.messageCount,
  };

  // hard rule: an image is a vision request, whatever the text says
  if (r.hasImage && classes[cfg.image_class]) {
    return { className: cfg.image_class, cause: 'image', scores };
  }
  // code presence (or an agentic tool loop) is a coding request
  if (scores.code >= 2 && classes[cfg.coding_class]) {
    return { className: cfg.coding_class, cause: 'code', scores };
  }
  // deliberate long-form reasoning with no code
  if (scores.reasoning >= 2 && scores.tokens > 400 && classes[cfg.reasoning_class]) {
    return { className: cfg.reasoning_class, cause: 'reasoning', scores };
  }
  return { className: cfg.default_class, cause: 'default', scores };
}

// ── Session pinning ──
// Pin a session to its first-turn class+provider for cache warmth
// (session_affinity). The pin is advisory health-checked state: on the next
// request the class chain resolves live, and the pinned provider is honoured
// only if it is still a live member — a quarantined pin re-resolves.

interface Pin {
  className: string;
  provider: string;
  expiresAt: number;
}

export class SessionPins {
  private pins = new Map<string, Pin>();
  constructor(private ttlSeconds: number = DEFAULTS.pin_ttl_seconds) {}

  get(sessionId: string, now: number = Date.now()): Pin | null {
    const p = this.pins.get(sessionId);
    if (!p) return null;
    if (p.expiresAt <= now) {
      this.pins.delete(sessionId);
      return null;
    }
    return p;
  }

  set(sessionId: string, className: string, provider: string, now: number = Date.now()): void {
    this.pins.set(sessionId, { className, provider, expiresAt: now + this.ttlSeconds * 1000 });
  }

  size(): number {
    return this.pins.size;
  }
}

// Session id for a request: the client-supplied header. Launchers (upb run)
// and harnesses that want cache-stable routing set it once per session.
export function sessionOf(headers: Record<string, string | string[] | undefined>): string | null {
  const v = headers['x-upb-session'];
  const sid = Array.isArray(v) ? v[0] : v;
  return sid && sid.trim() ? sid.trim() : null;
}

// The auto-class intake name. `model: "class/auto"` asks the router to
// classify this request instead of naming a class.
export const AUTO_CLASS = 'class/auto';

export function classifierEnabled(cfg: RouterConfig): boolean {
  return cfg.classifier?.enabled === true;
}
