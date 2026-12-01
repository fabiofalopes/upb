// ── Universal Provider Router — Main Entry Point ──
// Dual-intake proxy: serves both Anthropic Messages API (Claude Code)
// and OpenAI Chat Completions API (OpenCode, Hermes), routing by model prefix.
//
// Intake endpoints:
//   POST /v1/messages          — Anthropic format (Claude Code)
//   POST /v1/chat/completions  — OpenAI format (OpenCode, Hermes)
//   POST /v1/responses         — OpenAI Responses format (Codex)
//   GET  /v1/models             — OpenAI format (model listing)
//   GET  /health                — Health check

import http from 'node:http';
import path from 'node:path';
import { Agent } from 'undici';
import { validateAuth } from './middleware/auth.js';
import { loadConfig } from './middleware/config.js';
import { loadRouterConfig, type ProviderDefinition, type RouterConfig } from './middleware/router-config.js';
import { translateRequest, translateResponse, translateError, estimateTokenCount } from './utils/translate.js';
import { AnthropicStreamTransformer, createKeepaliveStream } from './utils/stream.js';
import { responsesRequestToChat, chatToResponsesResponse, ChatToResponsesStream } from './utils/responses.js';
import { getAdapter, listAdapters } from './adapters/registry.js';
import { classifyFailure, shouldRetry, getRetryDelay, FailoverReason } from './utils/errors.js';
import { listGatewayModels, gatewayClassEntries, gatewayAutoEntry } from './utils/gateway.js';
import { logUsage, extractUsage, extractUsageFromSSE, computeCostUsd, aggregateUsage } from './utils/usage-logger.js';
import { CooldownRegistry, DEFAULT_COOLDOWN_SECONDS, ProviderQuarantinedError } from './utils/cooldown.js';
import { mergeProviderHeaders } from './utils/headers.js';
import { log } from './utils/log.js';
import { classifyRequest, sessionOf, SessionPins, classifierEnabled, AUTO_CLASS } from './utils/classifier.js';
import type { AnthropicRequest } from './types/anthropic.js';
import type { ProviderAdapter } from './adapters/types.js';
import type { ModelPricing } from './middleware/router-config.js';

// ── Configuration ──

const routerCfg = loadRouterConfig();
const PORT = routerCfg.defaults.port;
const MAX_RETRIES = routerCfg.defaults.retries;
const LOCAL_SECRET = process.env.LOCAL_SECRET || routerCfg.defaults.local_secret;

// Upstream transport: undici's default 300s headersTimeout kills long NON-streaming
// generations — llama.cpp sends no response headers until generation completes, and a
// 35K-token prefill on a slow lane takes ~520s (observed 2026-09-21: "fetch failed" → 502
// while the lane actually finished the work). Disable the transport-level timeouts and
// let the per-provider timeout (AbortSignal below) be the single bound.
const UPSTREAM_AGENT = new Agent({ headersTimeout: 0, bodyTimeout: 0, connectTimeout: 15_000 });

// ── Provider Cooldown ──

const cooldownOverrides: Record<string, number> = {};
for (const [name, def] of Object.entries(routerCfg.providers)) {
  if (typeof def.cooldown_seconds === 'number') cooldownOverrides[name] = def.cooldown_seconds;
}
const cooldown = new CooldownRegistry(DEFAULT_COOLDOWN_SECONDS, cooldownOverrides);

// ── L3 selection: auto-class classifier + session pins ──

const sessionPins = new SessionPins(routerCfg.classifier?.pin_ttl_seconds);

// ── Provider Resolution ──

interface ResolvedProvider {
  name: string;
  definition: ProviderDefinition;
  adapter: ProviderAdapter;
  model: string; // the actual model name to send to the provider
  classMembers?: ResolvedProvider[]; // live chain members, winner first (class routing)
}

// ── Capability classes ──
// A class is a stable name over an ordered chain of provider/model ids
// (routes.yaml `classes:`, owned by `upb resolve --emit`). A request for
// "class/<name>" resolves the chain at request time: the winner is the first
// member not currently quarantined, so a cooled provider is skipped by
// re-resolution — the class never hard-codes a target. Classes are stable,
// ids are not: harnesses pin the class, churn only rewrites the chain.

function resolveClassChain(className: string): ResolvedProvider {
  const ids = routerCfg.classes?.[className];
  if (!ids || !ids.length) {
    const known = Object.keys(routerCfg.classes || {});
    throw new Error(
      `unknown class '${className}'` +
      (known.length ? ` — known classes: ${known.join(', ')}` : ' — no classes block in routes.yaml'),
    );
  }
  let live: ResolvedProvider[] = [];
  let firstResolved: ResolvedProvider | null = null;
  let quarantined = 0;
  for (const id of ids) {
    if (id.startsWith('class/')) {
      throw new Error(`class '${className}' names another class ('${id}') — chains must name provider/model ids`);
    }
    let member: ResolvedProvider;
    try {
      member = resolveProvider(id);
    } catch {
      log(`[class] '${className}': member '${id}' does not resolve — skipped`);
      continue;
    }
    if (!firstResolved) firstResolved = member;
    if (cooldown.isQuarantined(member.name)) { quarantined++; continue; }
    live.push(member);
  }
  if (live.length) return { ...live[0], classMembers: live };
  if (quarantined && firstResolved) {
    // every resolvable member is in cooldown — the 503 shape clients expect
    throw new ProviderQuarantinedError(
      firstResolved.name, cooldown.remainingSeconds(firstResolved.name), className);
  }
  throw new Error(`class '${className}': no member resolves — check the classes block in routes.yaml`);
}

function resolveProvider(
  model: string,
): ResolvedProvider {
  // Capability class intake: "class/coding.fast" resolves the chain live
  if (model.startsWith('class/')) return resolveClassChain(model.slice('class/'.length));

  // Extract prefix from model name (e.g., "litellm/qwopus3.5" → prefix "litellm", model "qwopus3.5")
  const slashIdx = model.indexOf('/');
  const prefix = slashIdx > 0 ? model.slice(0, slashIdx) : '';
  const modelName = slashIdx > 0 ? model.slice(slashIdx + 1) : model;

  // Try exact prefix match
  if (prefix && routerCfg.providers[prefix]) {
    const def = routerCfg.providers[prefix];
    const adapter = getAdapterForProvider(prefix, def);
    // A model_map entry for the stripped name (or the namespaced key) lets a
    // friendly alias reach a provider whose upstream id differs — e.g. an mlx
    // server that requires a full model path. Same legacy prefix-stripping
    // rule as the model_map branch below.
    const mapped = def.model_map?.[modelName] ?? def.model_map?.[model];
    let upstreamModel = modelName;
    if (mapped) {
      const mappedSlashIdx = mapped.indexOf('/');
      const mappedPrefix = mappedSlashIdx > 0 ? mapped.slice(0, mappedSlashIdx) : '';
      const stripPrefix = mappedSlashIdx > 0 && Boolean(routerCfg.providers[mappedPrefix]);
      upstreamModel = stripPrefix ? mapped.slice(mappedSlashIdx + 1) : mapped;
    }
    return {
      name: prefix,
      definition: def,
      adapter,
      model: upstreamModel,
    };
  }

  // Try matching model_map (for claude-* wire names)
  for (const [provName, def] of Object.entries(routerCfg.providers)) {
    if (def.model_map && def.model_map[model]) {
      const adapter = getAdapterForProvider(provName, def);
      const mappedModel = def.model_map[model];
      // Strip a leading "prefix/" ONLY when the prefix is itself a configured
      // provider (legacy "zen/big-pickle"-style routing). Otherwise the mapped
      // value is the exact upstream model id — e.g. aggregator catalogs like
      // PrimeIntellect use "org/model" ids that must reach upstream verbatim.
      const mappedSlashIdx = mappedModel.indexOf('/');
      const mappedPrefix = mappedSlashIdx > 0 ? mappedModel.slice(0, mappedSlashIdx) : '';
      const stripPrefix = mappedSlashIdx > 0 && Boolean(routerCfg.providers[mappedPrefix]);
      return {
        name: provName,
        definition: def,
        adapter,
        model: stripPrefix ? mappedModel.slice(mappedSlashIdx + 1) : mappedModel,
      };
    }
  }

  // Fall back to active provider
  // NOTE: when the active provider was set via UPB_* env (single-provider mode),
  // the incoming "prefix/model" is an upstream org/model id (e.g. PrimeIntellect's
  // "deepseek/deepseek-v4-flash") — the prefix is NOT a provider. Send the FULL
  // model string, never the stripped remainder.
  const fallback = routerCfg.providers[routerCfg.active_provider];
  if (fallback) {
    const adapter = getAdapterForProvider(routerCfg.active_provider, fallback);
    return {
      name: routerCfg.active_provider,
      definition: fallback,
      adapter,
      model: model,
    };
  }

  // Last resort — first available provider
  const first = Object.entries(routerCfg.providers)[0];
  if (first) {
    const [n, d] = first;
    const adapter = getAdapterForProvider(n, d);
    return { name: n, definition: d, adapter, model: modelName || model };
  }

  throw new Error(`No providers configured and no env-var fallback available`);
}

function providerServesModel(def: ProviderDefinition, model: string): boolean {
  if (def.models && def.models[model]) return true;
  if (def.model_map && Object.values(def.model_map).includes(model)) return true;
  return false;
}

function findAlternateProvider(model: string, exclude: string): ResolvedProvider | null {
  for (const [name, def] of Object.entries(routerCfg.providers)) {
    if (name === exclude) continue;
    if (def.enabled === false) continue;
    if (def.kind === 'anthropic-native') continue; // no translation proxy → cannot fail over
    if (cooldown.isQuarantined(name)) continue;
    if (!providerServesModel(def, model)) continue;
    return { name, definition: def, adapter: getAdapterForProvider(name, def), model };
  }
  return null;
}

// If the resolved provider is quarantined, fail over to an enabled kind: upb
// alternate serving the same model; otherwise throw for a fast, clear failure.
function enforceCooldown(resolved: ResolvedProvider): ResolvedProvider {
  if (!cooldown.isQuarantined(resolved.name)) return resolved;
  const alternate = findAlternateProvider(resolved.model, resolved.name);
  if (alternate) {
    log(`[cooldown] FAILOVER ${resolved.name} → ${alternate.name} for ${resolved.model} (${cooldown.remainingSeconds(resolved.name)}s quarantine remaining)`);
    return alternate;
  }
  throw new ProviderQuarantinedError(resolved.name, cooldown.remainingSeconds(resolved.name), resolved.model);
}

// Model resolution for a request. Everything funnels through here: plain ids
// and explicit class/<name> go straight to the resolver; "class/auto" asks
// the classifier to pick the class, honouring (and updating) the session pin
// so a session stays cache-warm on its first-turn pick.
function resolveIntakeModel(
  req: http.IncomingMessage,
  model: string,
  body: Record<string, unknown>,
): ResolvedProvider {
  if (model !== AUTO_CLASS || !classifierEnabled(routerCfg)) {
    return enforceCooldown(resolveProvider(model));
  }
  const sid = sessionOf(req.headers);
  const pin = sid ? sessionPins.get(sid) : null;
  let className: string;
  let cause: string;
  if (pin && routerCfg.classes?.[pin.className]) {
    className = pin.className;
    cause = 'pin';
  } else {
    const decision = classifyRequest(body, routerCfg.classifier, routerCfg.classes || {});
    if (!routerCfg.classes?.[decision.className]) {
      throw new Error(
        `classifier picked '${decision.className}' (${decision.cause}) but no such class exists in routes.yaml`);
    }
    className = decision.className;
    cause = decision.cause;
  }
  let resolved = enforceCooldown(resolveProvider(`class/${className}`));
  // honour the pinned provider while it is still a live chain member —
  // a quarantined pin re-resolves to the next member automatically
  if (pin && resolved.classMembers?.some(m => m.name === pin.provider)) {
    resolved = resolved.classMembers.find(m => m.name === pin.provider)!;
  }
  if (sid) sessionPins.set(sid, className, resolved.name);
  log(`[classifier] class/auto → class/${className} → ${resolved.name}/${resolved.model} (${cause})`);
  return resolved;
}

function getAdapterForProvider(name: string, def: ProviderDefinition): ProviderAdapter {
  // Built-in adapters
  const known: Record<string, Partial<ProviderAdapter>> = {
    litellm: { stripThinking: false, stripCacheControl: false },
    zen: { stripThinking: false, stripCacheControl: false, timeout: 300_000 },
    'opencode-go': { stripThinking: false, stripCacheControl: false, timeout: 300_000 },
    zai: { stripThinking: false, stripCacheControl: false, timeout: 300_000 },
    ollama: { stripThinking: true, stripCacheControl: true, timeout: 600_000 },
  };

  const base = known[name] || {};
  return {
    name,
    timeout: def.timeout || base.timeout || 300_000,
    stripThinking: def.strip_thinking ?? base.stripThinking ?? true,
    stripCacheControl: def.strip_cache_control ?? base.stripCacheControl ?? true,
    transformRequest: (body) => body,
    transformError: (e) => e,
    extraHeaders: def.extra_headers || {},
  };
}

function pricingFor(def: ProviderDefinition, model: string): ModelPricing | undefined {
  return def.models?.[model]?.pricing;
}

// ── Server ──

const server = http.createServer(async (req, res) => {
  try {
    await handleRequest(req, res);
  } catch (err) {
    console.error('[server] Unhandled error:', (err as Error).message);
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        type: 'error',
        error: { type: 'api_error', message: 'Internal server error' },
      }));
    }
  }
});

async function handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  // ── CORS preflight ──
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-api-key, anthropic-version, anthropic-beta',
    });
    res.end();
    return;
  }

  // ── Health endpoint ──
  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
    });
    res.end(JSON.stringify({
      status: 'ok',
      service: 'universal-provider-router',
      version: routerCfg.version,
      providers: Object.keys(routerCfg.providers),
      active_provider: routerCfg.active_provider,
      cooldowns: cooldown.snapshot(),
      uptime: process.uptime(),
    }));
    return;
  }

  // ── GET /v1/models — gateway model discovery (Claude Code contract) ──
  // Answers directly (never a redirect — the client treats redirects as
  // failure) with {data:[{id, display_name, description}]}; the optional
  // `limit` query param (Claude Code sends limit=1000) caps the list.
  if (req.method === 'GET' && (req.url === '/v1/models' || req.url?.startsWith('/v1/models?'))) {
    let limit = 0;
    const q = req.url.indexOf('?');
    if (q !== -1) {
      limit = Number(new URLSearchParams(req.url.slice(q + 1)).get('limit')) || 0;
    }
    let models = [...listGatewayModels(routerCfg.providers), ...gatewayClassEntries(routerCfg.classes)];
    if (classifierEnabled(routerCfg)) models.push(gatewayAutoEntry());
    if (limit > 0) models = models.slice(0, limit);

    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
    });
    res.end(JSON.stringify({ object: 'list', data: models }));
    return;
  }

  // ── GET /usage — Token usage summary ──
  if (req.method === 'GET' && (req.url === '/usage' || req.url?.startsWith('/usage?'))) {
    return handleUsageSummary(res);
  }

  // ── POST /v1/chat/completions — OpenAI format (OpenCode, Hermes, pi-agent) ──
  if (req.method === 'POST' && (req.url === '/v1/chat/completions' || req.url?.startsWith('/v1/chat/completions?'))) {
    return handleOpenAIRequest(req, res);
  }

  // ── POST /v1/messages — Anthropic Messages API (Claude Code) ──
  if (req.method === 'POST' && (req.url === '/v1/messages' || req.url?.startsWith('/v1/messages?'))) {
    return handleAnthropicRequest(req, res);
  }

  // ── POST /v1/responses — OpenAI Responses API (Codex) ──
  if (req.method === 'POST' && (req.url === '/v1/responses' || req.url?.startsWith('/v1/responses?'))) {
    return handleResponsesRequest(req, res);
  }

  // ── POST /v1/messages/count_tokens — Token count stub ──
  if (req.method === 'POST' && req.url === '/v1/messages/count_tokens') {
    return handleCountTokens(req, res);
  }

  // ── 404 ──
  res.writeHead(404, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
  });
  res.end(JSON.stringify({ type: 'error', error: { type: 'not_found', message: `Not found: ${req.method} ${req.url}` } }));
}

// ── OpenAI Intake Handler (for OpenCode, Hermes) ──

async function handleOpenAIRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  // Parse body
  let body: Record<string, unknown>;
  try {
    const raw = await readBody(req);
    body = JSON.parse(raw);
  } catch (err) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: `Invalid JSON: ${(err as Error).message}`, type: 'invalid_request_error' } }));
    return;
  }

  const model = (body.model as string) || 'unknown';
  const isStream = body.stream === true;

  // Normalize reasoning_effort for local lanes whose chat templates accept only
  // xhigh/medium/low (e.g. RVN Qwen3.8: "high" raises a Jinja exception → 500 → cooldown).
  if (body.reasoning_effort === 'high') body.reasoning_effort = 'xhigh';

  // Resolve provider
  let resolved: ResolvedProvider;
  try {
    resolved = resolveIntakeModel(req, model, body);
  } catch (err) {
    const quarantined = err instanceof ProviderQuarantinedError;
    res.writeHead(quarantined ? 503 : 502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: (err as Error).message, type: quarantined ? 'overloaded_error' : 'api_error' } }));
    return;
  }

  log(`[openai] ${isStream ? 'STREAM' : 'SYNC'} ${model} → ${resolved.name}/${resolved.model} | adapter: ${resolved.adapter.name}`);

  // Build provider URL and headers
  const baseUrl = resolved.definition.base_url.replace(/\/$/, '');
  const providerUrl = `${baseUrl}/chat/completions`;
  const outboundHeaders: Record<string, string> = {
    'Content-Type': 'application/json',
    ...resolved.adapter.extraHeaders,
  };
  if (resolved.definition.api_key) {
    const key = resolved.definition.api_key.replace(/^\$\{(.+?):-?(.*?)\}$/, (_m: string, _env: string, fallback: string) => {
      return process.env[_env] || fallback;
    });
    if (key) {
      outboundHeaders['Authorization'] = `Bearer ${key}`;
    }
  }

  // Build outbound request body
  const outboundBody = {
    ...body,
    model: resolved.model,
    ...(isStream ? { stream_options: { include_usage: true } } : {}),
  };

  // Forward with retry
  await forwardToProvider(providerUrl, outboundHeaders, outboundBody, isStream, res, resolved, model);
}

// ── Responses Intake Handler (for Codex) ──
// Codex only speaks the Responses API (list-shaped input, stream: true).
// Like the OpenAI intake, the client's own Authorization header is not the
// local secret — the upstream credential comes from the resolved provider.

async function handleResponsesRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  let responsesBody: Record<string, unknown>;
  try {
    const raw = await readBody(req);
    responsesBody = JSON.parse(raw);
  } catch (err) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: `Invalid JSON: ${(err as Error).message}`, type: 'invalid_request_error' } }));
    return;
  }

  const model = (responsesBody.model as string) || 'unknown';
  const isStream = responsesBody.stream === true;
  const chatBody = responsesRequestToChat(responsesBody);

  // Resolve provider
  let resolved: ResolvedProvider;
  try {
    resolved = resolveIntakeModel(req, model, chatBody);
  } catch (err) {
    const quarantined = err instanceof ProviderQuarantinedError;
    res.writeHead(quarantined ? 503 : 502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: (err as Error).message, type: quarantined ? 'overloaded_error' : 'api_error' } }));
    return;
  }

  log(`[responses] ${isStream ? 'STREAM' : 'SYNC'} ${model} → ${resolved.name}/${resolved.model} | adapter: ${resolved.adapter.name}`);

  const baseUrl = resolved.definition.base_url.replace(/\/$/, '');
  const providerUrl = `${baseUrl}/chat/completions`;
  const outboundHeaders: Record<string, string> = {
    'Content-Type': 'application/json',
    ...resolved.adapter.extraHeaders,
  };
  if (resolved.definition.api_key) {
    const key = resolved.definition.api_key.replace(/^\$\{(.+?):-?(.*?)\}$/, (_m: string, _env: string, fallback: string) => {
      return process.env[_env] || fallback;
    });
    if (key) {
      outboundHeaders['Authorization'] = `Bearer ${key}`;
    }
  }

  const outboundBody = {
    ...chatBody,
    model: resolved.model,
    ...(isStream ? { stream_options: { include_usage: true } } : {}),
  };

  // Forward with retry; responses are translated back to the Responses format
  await forwardToProvider(providerUrl, outboundHeaders, outboundBody, isStream, res, resolved, model, false, 'responses');
}

// ── Anthropic Intake Handler (for Claude Code) ──

async function handleAnthropicRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  // Auth check
  const authResult = validateAuth(req.headers as Record<string, string | string[] | undefined>, LOCAL_SECRET);
  if (!authResult.authenticated) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ type: 'error', error: authResult.error! }));
    return;
  }

  // Parse body
  let body: AnthropicRequest;
  try {
    const raw = await readBody(req);
    body = JSON.parse(raw) as AnthropicRequest;
  } catch (err) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      type: 'error',
      error: { type: 'invalid_request_error', message: `Invalid JSON body: ${(err as Error).message}` },
    }));
    return;
  }

  // Resolve provider from model name
  let resolved: ResolvedProvider;
  try {
    resolved = resolveIntakeModel(req, body.model, body);
  } catch (err) {
    const quarantined = err instanceof ProviderQuarantinedError;
    res.writeHead(quarantined ? 503 : 502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      type: 'error',
      error: { type: quarantined ? 'overloaded_error' : 'api_error', message: (err as Error).message },
    }));
    return;
  }

  log(`[anthropic] ${body.stream ? 'STREAM' : 'SYNC'} ${body.model} → ${resolved.name}/${resolved.model} | messages: ${body.messages.length} | tools: ${body.tools?.length || 0}`);

  // Build adapter-like config for the translate layer
  const adapterConfig = {
    adapter: resolved.name,
    baseUrl: resolved.definition.base_url,
    apiKey: resolved.definition.api_key || '',
    modelMap: { [body.model]: resolved.model },
  };

  // Translate: Anthropic → OpenAI
  let openaiRequest = translateRequest(body, adapterConfig, resolved.adapter);

  // Adapter-level transform
  openaiRequest = resolved.adapter.transformRequest(openaiRequest as Record<string, unknown>) as typeof openaiRequest;

  // Request usage in streaming responses
  if (body.stream) {
    (openaiRequest as Record<string, unknown>).stream_options = { include_usage: true };
  }

  // Build provider URL and headers
  const baseUrl = resolved.definition.base_url.replace(/\/$/, '');
  const providerUrl = `${baseUrl}/chat/completions`;
  const outboundHeaders: Record<string, string> = {
    'Content-Type': 'application/json',
    ...resolved.adapter.extraHeaders,
  };
  const resolvedKey = resolveEnvVar(resolved.definition.api_key);
  if (resolvedKey) {
    outboundHeaders['Authorization'] = `Bearer ${resolvedKey}`;
  }
  if (resolved.definition.headers) {
    mergeProviderHeaders(outboundHeaders, resolved.definition.headers);
  }

  // Forward with retry
  if (body.stream) {
    // Streaming: set up SSE pipeline
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
      'Access-Control-Allow-Origin': '*',
    });

    const transformer = new AnthropicStreamTransformer(body.model);
    const keepaliveStream = createKeepaliveStream(transformer);

    try {
      const providerRes = await fetch(providerUrl, {
        method: 'POST',
        headers: outboundHeaders,
        body: JSON.stringify(openaiRequest),
        signal: AbortSignal.timeout(resolved.adapter.timeout),
        dispatcher: UPSTREAM_AGENT,
      } as RequestInit);

      if (!providerRes.ok) {
        if (providerRes.status === 429) {
          cooldown.mark(resolved.name);
          console.warn(`[cooldown] ${resolved.name} marked for ${cooldown.remainingSeconds(resolved.name)}s (429 rate limit)`);
        }
        const errorBody = await providerRes.text().catch(() => '');
        res.write(`event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'api_error', message: `Provider ${providerRes.status}: ${errorBody.slice(0, 200)}` } })}\n\n`);
        res.end();
        return;
      }

      if (providerRes.body) {
        const reader = providerRes.body.getReader();
        let streamUsageLogged = false;
        const streamPricing = pricingFor(resolved.definition, resolved.model);
        const pump = async (): Promise<void> => {
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) {
                transformer.end();
                break;
              }
              if (!streamUsageLogged) {
                const usage = extractUsageFromSSE(Buffer.from(value).toString('utf-8'));
                if (usage) {
                  streamUsageLogged = true;
                  logUsage({
                    ts: new Date().toISOString(),
                    provider: resolved.name,
                    model: resolved.model,
                    wire_model: body.model,
                    ...usage,
                    cost_usd: computeCostUsd(streamPricing, usage),
                    stream: true,
                  });
                }
              }
              transformer.write(Buffer.from(value));
            }
          } catch (err) {
            console.error('[stream] Provider stream error:', (err as Error).message);
            transformer.destroy(err as Error);
          }
        };
        keepaliveStream.pipe(res);
        pump().catch(err => {
          console.error('[stream] Pump error:', (err as Error).message);
          keepaliveStream.push(null);
        });
      } else {
        res.end();
      }
    } catch (fetchErr) {
      console.error('[anthropic-stream] Fetch error:', (fetchErr as Error).message);
      res.write(`event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'api_error', message: (fetchErr as Error).message } })}\n\n`);
      res.end();
    }
  } else {
    // Non-streaming
    await forwardToProvider(providerUrl, outboundHeaders, openaiRequest, false, res, resolved, body.model, true);
  }
}

// ── Count Tokens ──

async function handleCountTokens(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const authResult = validateAuth(req.headers as Record<string, string | string[] | undefined>, LOCAL_SECRET);
  if (!authResult.authenticated) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ type: 'error', error: authResult.error! }));
    return;
  }

  let body: Record<string, unknown>;
  try {
    const raw = await readBody(req);
    body = JSON.parse(raw);
  } catch (err) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      type: 'error',
      error: { type: 'invalid_request_error', message: `Invalid JSON body: ${(err as Error).message}` },
    }));
    return;
  }

  const countResult = estimateTokenCount(body as Parameters<typeof estimateTokenCount>[0]);
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(countResult));
}

// ── Generic Provider Forwarder ──

async function forwardToProvider(
  providerUrl: string,
  headers: Record<string, string>,
  body: Record<string, unknown>,
  isStream: boolean,
  res: http.ServerResponse,
  resolved: ResolvedProvider,
  originalModel: string,
  translateResponse_toAnthropic = false,
  responseDialect: 'openai' | 'anthropic' | 'responses' = 'openai',
): Promise<void> {
  // Intake response dialect: 'anthropic' writes Messages format back,
  // 'responses' writes the OpenAI Responses format (Codex), 'openai' passes
  // chat-completions through. Legacy callers set translateResponse_toAnthropic.
  const dialect = translateResponse_toAnthropic && responseDialect === 'openai'
    ? 'anthropic'
    : responseDialect;
  const adapter = resolved.adapter;
  const routeModel = typeof body.model === 'string' ? body.model : undefined;
  const pricing = routeModel ? pricingFor(resolved.definition, routeModel) : undefined;
  let lastError: { statusCode: number; text: string } | null = null;

  // Provider custom headers land after auth injection and cannot clobber it
  if (resolved.definition.headers) {
    mergeProviderHeaders(headers, resolved.definition.headers);
  }

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      if (attempt > 0) {
        const delay = getRetryDelay(attempt - 1);
        log(`[proxy] Retry attempt ${attempt}/${MAX_RETRIES} after ${delay}ms`);
        await new Promise(resolve => setTimeout(resolve, delay));
      }

      const providerRes = await fetch(providerUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(adapter.timeout),
        dispatcher: UPSTREAM_AGENT,
      } as RequestInit);

      if (!providerRes.ok) {
        let errorText = '';
        try { errorText = await providerRes.text(); } catch { errorText = ''; }

        let providerError: Record<string, unknown>;
        try { providerError = JSON.parse(errorText); } catch { providerError = { error: { message: `Provider returned ${providerRes.status}`, type: 'api_error' } }; }

        providerError = adapter.transformError(providerError);

        const errorType = (providerError.error as Record<string, unknown>)?.type as string || 'unknown';
        const failure = classifyFailure(providerRes.status, errorType, errorText);
        console.error(`[proxy] Provider error: ${providerRes.status} ${errorType} [${failure.reason}]`);
        if (failure.detail) console.warn(`[churn] ${failure.detail}`);

        if (failure.reason === FailoverReason.rate_limit || failure.reason === FailoverReason.upstream_rate_limit) {
          cooldown.mark(resolved.name);
          console.warn(`[cooldown] ${resolved.name} marked for ${cooldown.remainingSeconds(resolved.name)}s (rate limit)`);
        }

        if (shouldRetry(failure, attempt, MAX_RETRIES)) {
          lastError = { statusCode: providerRes.status, text: errorText };
          continue;
        }

        if (failure.shouldCooldown) {
          cooldown.mark(resolved.name);
          console.warn(`[cooldown] ${resolved.name} marked for ${cooldown.remainingSeconds(resolved.name)}s (retries exhausted: ${failure.reason})`);
        }

        if (translateResponse_toAnthropic) {
          const anthropicErr = translateError(providerError as { error: { message: string; type: string } });
          res.writeHead(providerRes.status >= 500 ? 502 : providerRes.status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(anthropicErr));
        } else {
          res.writeHead(providerRes.status >= 500 ? 502 : providerRes.status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(providerError));
        }
        return;
      }

      // Success
      if (isStream) {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          'Connection': 'keep-alive',
          'X-Accel-Buffering': 'no',
          'Access-Control-Allow-Origin': '*',
        });

        if (dialect === 'anthropic' || dialect === 'responses') {
          // OpenAI SSE → intake-dialect SSE translation needed
          const transformer = dialect === 'responses'
            ? new ChatToResponsesStream(originalModel)
            : new AnthropicStreamTransformer(originalModel);
          const keepaliveStream = createKeepaliveStream(transformer);

          if (providerRes.body) {
            const reader = providerRes.body.getReader();
            let streamUsageLogged = false;
            const pump = async () => {
              try {
                while (true) {
                  const { done, value } = await reader.read();
                  if (done) { transformer.end(); break; }
                  if (!streamUsageLogged) {
                    const usage = extractUsageFromSSE(Buffer.from(value).toString('utf-8'));
                    if (usage) {
                      streamUsageLogged = true;
                      logUsage({
                        ts: new Date().toISOString(),
                        provider: adapter.name,
                        model: (body as Record<string, unknown>).model as string || 'unknown',
                        wire_model: originalModel,
                        ...usage,
                        cost_usd: computeCostUsd(pricing, usage),
                        stream: true,
                      });
                    }
                  }
                  transformer.write(Buffer.from(value));
                }
              } catch (err) {
                transformer.destroy(err as Error);
              }
            };
            keepaliveStream.pipe(res);
            pump().catch(err => {
              keepaliveStream.push(null);
            });
          } else {
            res.end();
          }
        } else {
          // Passthrough: provider SSE → client directly
          if (providerRes.body) {
            const reader = providerRes.body.getReader();
            let streamUsageLogged = false;
            const pump = async () => {
              try {
                while (true) {
                  const { done, value } = await reader.read();
                  if (done) { res.end(); break; }
                  // Extract usage from SSE chunks
                  if (!streamUsageLogged) {
                    const usage = extractUsageFromSSE(Buffer.from(value).toString('utf-8'));
                    if (usage) {
                      streamUsageLogged = true;
                      logUsage({
                        ts: new Date().toISOString(),
                        provider: adapter.name,
                        model: (body as Record<string, unknown>).model as string || 'unknown',
                        wire_model: originalModel,
                        ...usage,
                        cost_usd: computeCostUsd(pricing, usage),
                        stream: true,
                      });
                    }
                  }
                  res.write(value);
                }
              } catch (err) {
                console.error('[openai-stream] Pipe error:', (err as Error).message);
                res.end();
              }
            };
            pump();
          } else {
            res.end();
          }
        }
      } else {
        // Non-streaming
        const providerJson = await providerRes.json();
        // Log usage
        const usage = extractUsage(providerJson as Record<string, unknown>);
        if (usage) {
          logUsage({
            ts: new Date().toISOString(),
            provider: adapter.name,
            model: (body as Record<string, unknown>).model as string || 'unknown',
            wire_model: originalModel,
            ...usage,
            cost_usd: computeCostUsd(pricing, usage),
            stream: false,
          });
        }
        if (dialect === 'anthropic') {
          const anthropicResponse = translateResponse(providerJson, originalModel);
          res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
          res.end(JSON.stringify(anthropicResponse));
        } else if (dialect === 'responses') {
          const responsesResponse = chatToResponsesResponse(providerJson as Record<string, unknown>, originalModel);
          res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
          res.end(JSON.stringify(responsesResponse));
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
          res.end(JSON.stringify(providerJson));
        }
      }

      return; // success

    } catch (err) {
      const isTimeout = (err as Error).name === 'TimeoutError';
      const failure = isTimeout ? classifyFailure(408, 'timeout') : classifyFailure(0, 'fetch_error');
      console.error(`[proxy] Request failed (attempt ${attempt + 1}): ${(err as Error).message} [${failure.reason}]`);

      if (shouldRetry(failure, attempt, MAX_RETRIES)) {
        continue;
      }

      if (failure.shouldCooldown) {
        cooldown.mark(resolved.name);
        console.warn(`[cooldown] ${resolved.name} marked for ${cooldown.remainingSeconds(resolved.name)}s (transport exhausted: ${failure.reason})`);
      }

      const errorPayload = {
        type: 'error',
        error: {
          type: isTimeout ? 'timeout_error' : 'api_error',
          message: `Request failed after ${attempt + 1} attempt(s): ${(err as Error).message}`,
        },
      };

      if (translateResponse_toAnthropic) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(errorPayload));
      } else {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: errorPayload.error }));
      }
      return;
    }
  }

  // All retries exhausted
  const msg = `All retries exhausted. Last error: ${lastError?.text || 'unknown'}`;
  if (translateResponse_toAnthropic) {
    res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: msg } }));
  } else {
    res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: msg, type: 'api_error' } }));
  }
}

// ── Usage Summary Handler ──

async function handleUsageSummary(res: http.ServerResponse): Promise<void> {
  const { readFileSync, existsSync } = await import('node:fs');
  const USAGE_LOG = process.env.USAGE_LOG || path.join(process.cwd(), 'usage.jsonl');

  const lines = existsSync(USAGE_LOG)
    ? readFileSync(USAGE_LOG, 'utf-8').trim().split('\n').filter(Boolean)
    : [];

  const summary = aggregateUsage(lines);

  res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
  res.end(JSON.stringify(summary, null, 2));
}

// ── Helpers ──

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
    req.on('error', reject);
  });
}

function resolveEnvVar(val: string | undefined): string | undefined {
  if (!val) return undefined;
  // Handle ${VAR_NAME:-default} syntax
  return val.replace(/\$\{(.+?)(?::-(.*?))?\}/g, (_m: string, env: string, fallback: string) => {
    return process.env[env] || fallback || '';
  });
}

// ── Start server ──

server.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`[router] Port ${PORT} is already in use. Stop the other listener or point defaults.port elsewhere.`);
  } else {
    console.error(`[router] Failed to bind port ${PORT}: ${err.message}`);
  }
  process.exit(1);
});

server.listen(PORT, () => {
  const boundPort = (server.address() as { port: number }).port;
  log(`\n╔══════════════════════════════════════════════╗`);
  log(`║   Universal Provider Router                  ║`);
  log(`║   Port: ${boundPort}                              ║`);
  log(`║   Providers: ${Object.keys(routerCfg.providers).length} configured           ║`);
  for (const [name, def] of Object.entries(routerCfg.providers)) {
    const icon = (def as ProviderDefinition).icon || '•';
    log(`║     ${icon} ${name.padEnd(14)} → ${def.base_url}`);
  }
  log(`║   Active: ${routerCfg.active_provider}                      ║`);
  log(`╚══════════════════════════════════════════════╝\n`);
  log(`[router] Endpoints:`);
  log(`  GET  /health`);
  log(`  GET  /v1/models`);
  log(`  POST /v1/chat/completions  ← OpenCode, Hermes, pi-agent`);
  log(`  POST /v1/messages          ← Claude Code`);
  log(`  POST /v1/messages/count_tokens`);
  log(`  POST /v1/responses         ← Codex (OpenAI Responses API)`);
});

function shutdown(signal: string) {
  log(`\n[router] Received ${signal}, shutting down...`);
  server.close(() => {
    log('[router] Server closed');
    process.exit(0);
  });
  setTimeout(() => {
    console.error('[router] Forced shutdown');
    process.exit(1);
  }, 5000);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

export { server };
