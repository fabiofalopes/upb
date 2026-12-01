# BLUEPRINT-2027 — UPB as the complete personal model command center

**Written 2026-12-01.** Distills `docs/research/ROUTER-OF-ROUTERS.md` (2026-10-23),
the 2026 routing-research wave, and the Mistral-education wiring session into one
build plan: what UPB is, what it already has, what gets copied from whom, and the
order it lands in. Decision gates stay in `ROADMAP.md`.

## Thesis

2027 is the year of agents: many harnesses (Hermes, OpenCode, Claude Code,
Codex, ZCode, swarms) × many providers (API keys, subscription plans, local
lanes). UPB is the single local spine between them: install once, point every
harness at one endpoint, and providers become config lines. It knows what the
plans entitle, survives catalog churn, routes by capability class, and shows
cost — as a raw, small, tested codebase. **No platforms, no DBs, no UI
servers: routes.yaml + CLI + one static HTML.**

The spine is **server-first**: one Linux host — orcrist, deployed through the
tailnet-infra loop — is the entry point every machine points at; a Mac is just
another client. One user, many harnesses: identity is per-harness (M9), never
multi-tenant. Launcher quality is the bar: `upb run` / `upb env` set the
pointers and exec — invisible, granted, like LM Studio's or Ollama's one-click
surface. Container-isolated harness runs are an optional lane, not the default.

## Architecture (L1–L4 + ops)

```
 harnesses ── /v1/chat/completions + /v1/messages ──▶  L1 transport
                              (translate · stream · auth · cooldowns)
                    ┌── L3 selection   classifier → tier pool → session pin
                    ├── L2 registry     class → canonical model → binding
                    └── L4 policy       billing_model · action matrix · budgets

 ops: health gate (entitlement probes) · registry drift · usage.jsonl → static dashboard
```

| Layer | Exists today | To build | Copy from |
|---|---|---|---|
| L1 transport | dual-intake translation, streaming, cooldown/quarantine | gateway `/v1/models` contract; SSE/translate scar tissue | claude-code-router (MIT, 26k★, very active) |
| L2 registry | `upb registry build/drift/slots/resolve` + snapshots | capability classes + class→binding resolver wired into `model_map`; entitlement state per binding | models.dev `catalog.json`; Codex `models.json` shape |
| L3 selection | — (static priority) | heuristic classifier → tier pool; session pinning | SimpleClawRouter; LiteLLM heuristic + `session_affinity` |
| L4 policy | priority, cooldown, pricing | typed failure taxonomy + action matrix; `billing_model: subscription\|metered\|free`; per-harness budget caps | Hermes `error_classifier.py`; LiteLLM `allowed_fails_policy`; RouteLLM thresholds (learned, later) |
| Ops | health gate + weekly cron, usage.jsonl, `upb verify` | rate-limit-header capture → cooldown resets; credential rotation; `upb dashboard` (static HTML); eval-before-route | gpt-load (tbphp); Gemini CLI `ModelAvailabilityService` |

## Module list — each is one module plus one test

- **M0 — failure taxonomy.** Port Hermes `FailoverReason` (~30 typed reasons
  with recovery-hint bundles) into `router/src/utils/errors.ts`, replacing the
  3-value `ErrorCategory`. Test: status→class→action fixtures.
- **M1 — gateway model discovery.** `GET /v1/models?limit=1000` →
  `{data:[{id,display_name,description}]}`, any redirect treated as failure
  (the Claude Code gateway contract). Test: envelope shape, no-redirect rule.
- **M2 — class layer (L2 completion).** `classes:` + `bindings:` in
  `registry.yaml`; the resolver feeds `model_map`. Test: class→provider against
  a fixture catalog; a rename fixture proves churn survives (same class, new id).
- **M3 — classifier + session pin (L3).** No-dependency weighted heuristic
  (~100 lines) → tier pool → model; pin per session id with TTL. Test: labeled
  prompt fixtures; pin re-resolution on failure.
- **M4 — translation scars (Lane C).** Mine claude-code-router for known
  breakages (SSE multi-byte chunk splits, tool-call reassembly, count_tokens)
  and land each as a regression fixture in `translate.ts`/`stream.ts`.
- **M5 — credential rotation + rate-limit resets.** Per-provider key pools
  (ollama #1/#2 today); parse ratelimit/reset headers into the cooldown
  registry with real reset times. Test: rotation on 401/402; reset honored.
- **M6 — usage + dashboard.** Extend `usage.jsonl` with a ratelimit snapshot
  and the client token; `upb dashboard` emits one static HTML (cost by
  provider/model/harness/day). No server.
- **M7 — eval-before-route.** A binding enters rotation only with a tiny
  probe-suite score (extends `upb verify` + the health gate). Routeability
  audit first — see research.
- **M8 — Responses intake (Codex).** Codex only speaks the Responses API
  (`wire_api = "responses"` is its sole supported value) — a third intake
  dialect after chat-completions and Anthropic messages. Translate to the
  upstream's dialect like the other two. Test: Codex e2e through upb.
- **M9 — identity: per-harness tokens + budgets + spend.** Mint a token per
  harness/client in `routes.yaml` (Claude Code, Codex, OpenCode, Hermes,
  swarm batches); each token maps to usage attribution and an optional spend
  cap. This is LiteLLM's virtual-keys feature at single-user weight — no
  teams, no orgs, no admin roles. Test: usage.jsonl attributes per token;
  a cap returns a clean 429 when hit.

## Research anchors (the 2025–2026 wave)

- **Survey**: arXiv 2603.04445 — *Dynamic Model Routing and Cascading for
  Efficient LLM Inference* (Feb 2026, 113 refs). The field splits into
  predict-then-route vs try-verify-escalate (cascade). Take: the taxonomy;
  the cascade loop is UPB's later quality play.
- **Routeability audit**: arXiv 2611.34825 (RAP / RouteabilityBench) — audit
  whether a portfolio has prompt-specific variation at all before building a
  router. Take: `upb routeable` as the demand-side gate; the health gate is
  the supply-side one.
- **Benchmarks / frameworks**: LLMRouterBench (2601.07206), LLMRouter
  infrastructure (2608.06867), RouterArena (2510.00202). Take: eval-harness
  shapes for M7.
- **The agentic constraint**: route per session, never per turn — per-turn
  routing invalidates the prompt cache (Not Diamond interactive-benchmarks
  work; LiteLLM `session_affinity`). Take: M3's pinning is mandatory.
- **Cascade line**: FrugalGPT (2305.05176) → GATEKEEPER (2502.19335) →
  Cluster-Route-Escalate (2606.27457) → RLCascadeRouter / Router-R1
  (2608.15817, agentic). Take: route-cheap-verify-escalate as a future
  module beyond M9 — only with a cheap checker, or routing loses (see Nadir's
  10x-conditions math).
- **Learned routing (optional, last)**: RouteLLM (ICLR'25 — thresholds are
  dataset-specific; read `calibrate_threshold.py` first), IRT-Router (ACL'25,
  interpretable). Only after M7 proves it is worth it.

## Milestones

- **MS1 — intake hardened** (M0+M1+M4+M8): Claude Code discovers UPB,
  failures are typed, SSE scars fixed, Codex speaks to UPB through the
  Responses intake. Ship = `upb doctor` green + Claude Code and Codex e2e.
- **MS2 — router-of-routers core** (M2+M3): classes resolve, tiers route,
  sessions pinned. Ship = `upb resolve coding.fast --json` answers across
  providers; the churn fixture passes.
- **MS3 — spine ops** (M5+M6+M9): rotation, resets, per-harness tokens with
  budgets, spend accounting, dashboard. Ship = the dashboard renders a day of
  real traffic attributed per harness correctly.
- **MS4 — quality loop** (M7, optional M8): routeability audit →
  eval-before-route → cascade. Ship = a lane enters rotation only with a score.
- Deployment stays the tailnet spine (docker on orcrist via tailnet-infra) or
  lean per-machine — decided at G2, after the launcher split (Lane D).

## Deployment — server-first, two lean lanes

- **Primary: orcrist.** The router ships as a Docker service deployed via the
  tailnet-infra loop (commit → push → deploy → healthcheck PASS). Every
  machine points at it over the tailnet: OpenAI dialect at
  `http://orcrist:PORT/v1`, Anthropic dialect for Claude Code, Responses for
  Codex. The Mac needs nothing running to be a client.
- **Secondary: lean Mac lane.** `upb serve` on demand (and a launchd template
  when it earns one) for local-only spines — the G3 local-only experiment.
- **The launcher stays env+exec** (`upb run`, `upb env`) — that is what makes
  it multi-platform for free: Linux and Mac both just set pointers.
- Fleet topology and rendering stay in the private `mac-inference` repo.

## The LiteLLM porting ledger (open surface only)

| Their open-surface feature | UPB equivalent | Where |
|---|---|---|
| `/v1/chat/completions` + `/v1/messages` dual intake | already built (dual-intake) | L1 |
| Responses API intake | **M8** | L1 |
| `model_list` / `model_info` config | registry classes + bindings — churn-resistant, which theirs is not | L2 |
| health-check routing, cooldowns, `allowed_fails_policy` | **M0** taxonomy + existing cooldown registry | L4 |
| virtual keys + budgets | **M9** per-harness tokens + caps, single-user weight | L4 |
| spend tracking | usage.jsonl + registry pricing → **M6** | ops |
| admin UI / CRUD APIs | `upb keys` · `upb spend` CLI + static dashboard | ops |
| Auto Router tiers + `session_affinity` | **M3**, copied semantics | L3 |
| background health checks | weekly cron now; fold into the router when it earns it | ops |

Everything in their enterprise tree — SSO, RBAC, teams, orgs, audit — is out
of scope **by design**: it serves many humans; UPB serves one human many
harnesses. Surpassing LiteLLM means subtraction, not imitation. Port when a
feature earns its place; never chase their release treadmill.

## Non-goals — the anti-bloat constitution

1. Copy contracts, schemas and data first — they cannot rot into bloat.
2. Copy code only from small single-purpose modules; each lands as one module
   plus one test.
3. No new router dependency unless it deletes more code than it adds.
4. Every mechanism must retire a manual one (the classifier retires
   hand-pinned slots; the health job retires discovered-by-failing).
5. License check before any code copy: claude-code-router MIT; gpt-load MIT
   (verify on import); NadirClaw is source-available → patterns only, no code;
   LiteLLM → semantics only, never the package.
6. No DB, no UI server, no multi-tenancy (G4 exists for the day that changes).

## Proven today — do not re-prove

Dual-intake translation (live calls, 2026-10-23); registry build/drift/snapshot
(218 ids across 4 providers, this session); health gate + `--apply` + weekly
cron; Mistral education wired end-to-end in Hermes and OpenCode — all three
`mistral-vibe-cli-*` models plus `zai-glm-5-3` answered through the full Hermes
path this session; `upb verify` catalog audit (12/12 matched). MS1 fully landed: the failure
taxonomy (deterministic classes never quarantine), the Claude Code
`/v1/models` gateway contract, streaming UTF-8 decode, and the M8 Responses
intake — request/response/SSE translation proven by a mock-upstream e2e
through the booted router — 28 tests green, 50/50 clean parallel stress runs
(router diagnostics now go to stderr and `port: 0` is supported, which killed
the node:test stdout-frame flake).
MS2 fully landed: `upb resolve <class> --json` answers across providers
(live: primary.coding → a 9-binding chain across 4 providers), the churn
fixture passes (version-stamped rename + lagging models.dev → same class,
new id, family canonical carryover), `--emit` feeds the router's `classes:`
block (live routes.yaml carries it, idempotent), the router serves
`class/<name>` (chain re-resolution skips quarantined members — e2e) and
`class/auto` (heuristic classifier → class; x-upb-session pins hold the
first-turn pick and re-resolve on quarantine — e2e). 40 CLI + 41 router
tests green.
**Not proven**:
live Codex e2e (local Codex CLI is broken — vendor binary ENOENT; the mock
e2e covers the wire contract),
router-as-service on macOS (launchd blocker stands until the G2 decision).
The classifier's accuracy against real traffic is unmeasured — the heuristic
is fixture-tested, not traffic-tuned.
