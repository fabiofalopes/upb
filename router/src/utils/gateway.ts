// ── Gateway model discovery (Claude Code LLM gateway contract) ──
// GET /v1/models?limit=1000 must answer {data:[{id, display_name?, description?}]}
// served DIRECTLY at the configured base URL — the client treats any redirect
// as failure. OpenAI's extra fields are tolerated; display_name/description
// are what the picker shows ("From gateway" when description is absent).

export interface GatewayModelEntry {
  id: string;
  object: 'model';
  created: number;
  owned_by: string;
  display_name: string;
  description: string;
}

interface ProviderLike {
  enabled?: boolean;
  models?: Record<string, unknown>;
  model_map?: Record<string, string>;
}

// Lists the ids a client can actually send, one entry each, deduped:
//   provider-namespaced model ids (prefix-routed),
//   claude-* wire names (model_map-routed; advertised ONLY when a provider
//     actually maps them — an unmapped wire name would resolve to the active
//     provider and 404),
//   the BARE LANE ALIAS (model_map key === provider name) — the short id we
//     type: `upb run <mac-big>/glm53flash` instead of the full loaded id.
export function listGatewayModels(
  providers: Record<string, ProviderLike> = {},
  now: number = Math.floor(Date.now() / 1000),
): GatewayModelEntry[] {
  const models: GatewayModelEntry[] = [];
  const push = (id: string, provider: string, description: string) => {
    if (id && !models.some(m => m.id === id)) {
      const display = id.includes('/') ? id.slice(id.lastIndexOf('/') + 1) : id;
      models.push({ id, object: 'model', created: now, owned_by: provider, display_name: display, description });
    }
  };
  for (const [name, def] of Object.entries(providers)) {
    if (def.enabled === false) continue;
    for (const modelId of Object.keys(def.models || {})) {
      push(`${name}/${modelId}`, name, `upb provider '${name}'`);
    }
    for (const [key, target] of Object.entries(def.model_map || {})) {
      if (key.startsWith(`${name}/`) || key === name) push(key, name, `lane alias → ${target}`);
      else if (key.startsWith('claude-')) push(key, name, `claude wire name → ${target}`);
    }
  }
  return models;
}

// The auto-class entry: model "class/auto" asks the router's classifier to
// pick the class per request. Listed only when the classifier is enabled.
export function gatewayAutoEntry(now: number = Math.floor(Date.now() / 1000)): GatewayModelEntry {
  return {
    id: 'class/auto',
    object: 'model',
    created: now,
    owned_by: 'upb',
    display_name: 'auto',
    description: 'capability class picked per request by the heuristic classifier (pin per x-upb-session)',
  };
}

// Capability classes are router-level routes: a stable name over an ordered
// chain of provider/model ids. Listed so harnesses can discover and pin the
// class; the chain itself lives in routes.yaml (`upb resolve --emit` owns it).
export function gatewayClassEntries(
  classes: Record<string, string[]> = {},
  now: number = Math.floor(Date.now() / 1000),
): GatewayModelEntry[] {
  return Object.entries(classes).map(([name, chain]) => ({
    id: `class/${name}`,
    object: 'model' as const,
    created: now,
    owned_by: 'upb',
    display_name: name,
    description: `capability class → ${chain.join(' → ')}`,
  }));
}
