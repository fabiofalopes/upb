# WORKLOG — upb multi-session coordination

> Shared work queue + session log for the **Universal Provider Bridge**.
> Any session (human or agent) can claim open work, log progress, and hand off.
> This file is the coordination hub — read it FIRST when joining, update it as you go.

## How to join (any session)

1. **Orient:** read this file, then `README.md`, `docs/SETUP.md`, and the strategy layer — `docs/VISION.md` (framing/territory) and `docs/ROADMAP.md` (decision gates, lanes, open questions). For the live-system picture see the vault note `Universal Provider Bridge — Project Master Map`.
2. **Check "In progress"** — do not duplicate claimed work. If something is stale (claimed long ago, no commits), it may be reclaimable; note the takeover in the session log.
3. **Pick an "Open" item** (or add a new one). Move it to "In progress" with your session id + date.
4. **Work in small, well-messaged commits.** Keep the repo secret-free (never commit keys or personal paths).
5. **Log it** in the Session log table, then move the item to "Done" (with the commit hash).

### Ground rules
- **Secrets never enter the repo.** Keys live in `~/.config/upb/secrets.env` (chmod 600), managed by `upb sync`.
- **Don't break the live system** when testing installer/sync changes — use `--dry-run` and isolated `--prefix`/env overrides.
- **Repo vs live:** the repo is the source of truth; the live setup still runs from `~/shared-local/reports/claude-universal/`. Editing the repo does NOT change the live proxy until deployed.
- **Verify before marking Done** — build passes, no secrets, behavior tested.

---

## Open (unclaimed)

- [x] **GitHub remote** — done: repo published at https://github.com/fabiofalopes/upb (pushes since 2026-08-17).
- [ ] **True fresh-box E2E** — run `install.sh` end-to-end on a virgin box/VM. Blocked here (no docker/podman/nspawn). Isolated boot-to-healthy is the best proof so far.
- [ ] **Alibaba cookie-based usage fetch** — implement per `SPEC-alibaba-cookie-usage.md` (Alibaba has NO API-key usage endpoint; console cookies required). Phase 1 = CLI script, Phase 2 = `upb usage` subcommand.
- [ ] **Reconcile live `~/bin/upb` with repo `cli/upb`** — repo is ahead (`sync --full`, `find_router_service`, discovery). Decide: deploy repo→live (set `UPB_ROUTER_ENV` to the live router env) or keep intentionally separate.
- [ ] **Confirm litellm `ornith-9b` → `bonsai-27b-1bit`** — gateway-side aliasing on `modelos.ai.ulusofona.pt` (see Open questions). Needs the LiteLLM admin / `model_list` check. Nothing to change in upb.
- [ ] **Adopt new zen free models** — `upb sync` discovery surfaced 5 new `-free` models (mimo-v2.5-free, ling-3.0-flash-free, nemotron-3-ultra-free, laguna-s-2.1-free, longcat-2.0-free). Add wanted ones under `providers.zen.models` in routes.yaml.
- [ ] **Add pricing for zai/deepseek/prime-intellect/ollama models** (no source data — needs provider price pages).
- [ ] **macOS deployment support** — installer currently assumes Linux (systemd unit + apt dep bootstrap). For a local Mac instance: `--skip-deps --no-systemd --no-claude` works (Node 22 + PyYAML present), but needs a launchd user-agent template for the persistent router + Mac-native notes in SETUP.md. Fabric on the Mac is pre-pointed at `http://127.0.0.1:8705/v1` and waiting on this.
- [ ] **Close the repo↔live gap (G0)** — map exactly what differs between this repo and the live `~/shared-local/reports/claude-universal/` + `~/bin/upb`, then get repo→live deploy working. Prerequisite for everything below. See `docs/ROADMAP.md`.
- [ ] **OpenCode provider collapse (G1)** — `[GATED on G0 + live upb health]` collapse OpenCode to a single `upb` provider: verify live upb routes alibaba+litellm → add `upb` provider in `opencode.json` → remap `model` → remove redundant providers from auth store → update `AGENTS.md` model policy. See `docs/ROADMAP.md`.
- [ ] **Launcher split (G2)** — `[design]` extract the "breaking Claude Code" concern into its own workspace; keep `upb run` embedded as a thin launcher. See `docs/VISION.md` § "The launcher entanglement".
- [ ] **Local-only spine (G3)** — `[vision]` deploy one upb with only `litellm` models, cloud dropped. See `docs/VISION.md` § "The local-only spine".

## In progress

_(none — claim from Open above)_

## Done

- **2026-08-06** — Initial release: monorepo (router + cli + config + docs + scripts). `4969aa5`
- **2026-08-06** — Self-reproducing installer (`install.sh`/`uninstall.sh`, Claude Code takeover, `upb sync` router.env generation, service-name detection). `d7e07b6`
- **2026-08-06** — New-model discovery in `upb sync` (`discover: true` + `discover_match`). `4736b3d`
- **2026-08-07** — Fix: explicit model request (`upb run provider/model`) now overrides provider `claude_env.ANTHROPIC_MODEL`. `6daa1fd`

---

## Session log

| Date | Session | What was done | Commits |
|---|---|---|---|
| 2026-08-06 | orchestrator + fix-2 | Repo creation, installer, docs, service-name fix, model discovery; live key restructure + usage logging + bare-claude routing; litellm/bonsai diagnosis | `4969aa5`, `d7e07b6`, `4736b3d` |
| 2026-08-07 | orchestrator | Fixed model override bug: `upb run provider/model` now correctly overrides provider-level `claude_env.ANTHROPIC_MODEL` when a specific model is explicitly requested. Previously `zai/glm-4.7` always launched as `glm-5.2`. | `6daa1fd` |
| 2026-08-13 | orchestrator | Wrote strategy layer: `docs/VISION.md` (spine/appliance framing, fleet, launcher entanglement, territory, local-only + small-model thesis) and `docs/ROADMAP.md` (decision gates G0–G4, lanes A–F, open questions, trigger moments). No code. | — |
| 2026-08-17 | migration-from-panopticon | Implemented P1–P3 of `MIGRATION_FROM_PANOPTICON.md` §6: P1 per-model pricing in routes.yaml + `cost_usd` in the usage log and `/usage` totals; P2 provider cooldown/quarantine (`CooldownRegistry`, 429/retry-exhaustion marking, failover to an enabled `kind: upb` alternate serving the same model, fast-fail 503 otherwise, `/health` cooldowns, `upb status` display, zen 11h TTL) + first test suite in the repo (node:test, 14 tests incl. mock-upstream failover E2E); P3 per-provider `headers:` (auth-header-safe merge) + `mistral` Vibe provider (7 models, ports 8810–8816, pricing) + `MISTRAL_API_KEY` through secrets/sync; upb verify catalog-audit command (listing diff + opt-in 1-token probe) | `bade192`, `e84c047` |
| 2026-10-05 | macs consolidation | Mac-lane fanout end-to-end: router `model_map` lane aliases (bare `lane` ids in `/v1/models` + upstream-id mapping), undici `headersTimeout` fix (long non-streaming generations 502'd at 300s while lanes finished the work), live-catalog `default_model` gating, hot-swap 60s catalog TTL, `upb models` collapsed lane view (`lane → loaded model`; catalog cache now stores full entries), `scripts/sync-macs.py` (live catalogs → macs-providers.yaml + pi models.json), `scripts/check-drift.sh` (G0 guard: symlink + proxy.dir + old copy gone). Strategy: G0 marked resolved, 2026-10 consolidation checkpoint + near-future spec in `docs/ROADMAP.md`. Stable remote push for larger-scale testing. NOTE 2026-10-05: the fleet generator that lived at `scripts/sync-macs.py` was removed and purged from history — Mac/fleet topology belongs to the private `mac-inference` repo (`control/render.py`). | see `git log` |
| 2026-12-01 | vibe-desktop (mistral education) | Mistral education-plan quota wired into the usual stack: listed the live Mistral catalog (63 models; 6 probed HTTP 200 — no UA header needed upstream); added `mistral-vibe` custom provider to Hermes (8 models, key resolved from the secrets store) and rewired aux/fallback/MoA off the dead `commandcode` key (vision→mistral-vibe/glm-5.3-flash, approval→mistral-vibe-cli-fast, curator→opencode-go, compression→modelos lfm2-8b-a1b; 5-entry provider-spanning fallback chain); verified opencode's built-in `mistral` provider live (`zai-glm-5-3` answered) and added the `mistral-vibe-cli-*` trio as an env-placeholder provider in `opencode.json`; fixed the `MISTRAL_API_KEY` placeholder in live `secrets.env`; refreshed the `mistral` block in `routes.yaml.example` (versioned ids, honest pricing, UA note). Gitea copy on dev-sys audited: single-commit Nov-6 snapshot, no unique work vs GitHub. Blueprint distilled into `docs/BLUEPRINT-2027.md` (2026 routing-survey wave + copy-map M0–M7 + milestones MS1–MS4); all three `mistral-vibe-cli-*` models + `zai-glm-5-3` proven through the full Hermes path. | see `git log` |
| 2026-12-01 | vibe-desktop (MS1 core) | M0: Hermes `FailoverReason` taxonomy ported into `router/src/utils/errors.ts` — 30 typed reasons, recovery-hint bundles, deterministic classes (auth/entitlement/retired/format) never quarantine a provider; retired-model replacements logged as the churn signal. M1: `/v1/models` accepts `?limit` (was an exact-match miss for Claude Code's `limit=1000`) and emits `display_name`/`description`; listing extracted to `utils/gateway.ts`. M4: streaming `TextDecoder` replaces per-chunk `toString('utf-8')` — kills the U+FFFD multi-byte split (claude-code-router #1672 class); regression test cuts at every byte boundary. 23 tests green (9 new). | see `git log` |
| 2026-12-01 | vibe-desktop (M8 + suite hardening) | M8 Responses intake: `POST /v1/responses` (Codex's only wire dialect) translated to the upstream chat dialect and back — `utils/responses.ts` (request map, response map, SSE transformer: monotonic sequence numbers, multi-byte-safe decode, idempotent completion), mock-upstream e2e through the booted router (non-stream + stream). Suite hardening found while verifying: e2e port probe (bind/release TOCTOU, crashed files ~1 run in 12) replaced by `port: 0` + read-back from the bound server; all router diagnostics moved to stderr via `utils/log.ts` (stdout is protocol-clean — also fixes the node:test child frame-corruption flake); bind failures print a clear EADDRINUSE message and exit 1. 28 tests green, 50/50 parallel stress runs clean. Live Codex e2e blocked: local Codex CLI broken (vendor binary ENOENT). MS1 complete. | see `git log` |
| 2026-12-01 | vibe-desktop (M2+M3 — MS2) | M2 class layer: `resolve_slot_chain()` (full ordered binding chain across providers + rejection reasons, one resolver under both `resolve` surfaces), `upb resolve <class> --json` (the MS2 ship — live: primary.coding → 9-binding chain across deepseek/ollama-cloud/alibaba/zai), build_registry family canonical carryover (version-stamped rename + lagging models.dev no longer breaks slots; churn fixture proves same-class-new-id), `upb resolve --emit` marker surgery into routes.yaml (idempotent, comment-preserving, collision-refused, --dry-run), router `classes:` block + `class/<name>` intake (chain resolves at request time; quarantined member skipped by re-resolution — e2e) listed in `/v1/models`. M3: `utils/classifier.ts` heuristic classifier (image/code/reasoning/default hard rules + weighted dimensions, sub-ms, no deps) behind `model: "class/auto"`; session pins (`x-upb-session`, TTL) hold the first-turn pick and re-resolve to the next chain member when the pinned provider quarantines — e2e proves classify → pin → re-resolve. Live routes.yaml now carries the emitted classes block (4 classes); booted router lists `class/primary.coding` and `class/auto`. 40 CLI + 41 router tests green; preflight tests made hermetic (skills_hub drift). MS2 complete. | see `git log` |

---

## Open questions / findings

- **Model override bug (fixed 2026-08-07)** — Provider-level `claude_env.ANTHROPIC_MODEL` was silently overriding explicitly requested models. `upb run zai/glm-4.7` launched as `glm-5.2`. Root cause: `build_launch_env()` applied provider `claude_env` first, then only set route model if `ANTHROPIC_MODEL` wasn't already present. Fix: `explicit_model` flag forces route model to win when user specifies `provider/model`. Commit `6daa1fd`.
- **litellm `ornith-9b` serves `bonsai-27b-1bit`** (observed in LiteLLM monitoring, 2026-08-06). Verified NOT an upb bug: upb's :8901 proxy sends `ornith-9b` correctly; a direct gateway call with `model:"ornith-9b"` returns `model:"ornith-9b"`. Conclusion: the Lusófona gateway aliases `ornith-9b` → a deployment named `bonsai-27b-1bit` (server-side `model_list`). Gateway admin info endpoints are blocked for this key (`llm_api_routes` only). **Needs gateway-admin confirmation** whether that aliasing is intentional.
- **Alibaba token plan has a WEEKLY quota** (seen via 429: "1-week quota exhausted, resets <date>"), in addition to any per-5h window. No API-key usage endpoint exists.
- **`claude` binary fragility** — an npm reinstall can skip postinstall, leaving `claude.exe` as a stub → `OSError: Exec format error`. Fix: `node ~/.npm-global/lib/node_modules/@anthropic-ai/claude-code/install.cjs`.
- **OpenCode model policy vs provider collapse** — `AGENTS.md` pins `alibaba-token-plan/qwen3.8-max-preview` as the only allowed model. When OpenCode collapses to a single `upb` provider (G1), does the "only model" rule follow the `upb/…` path, and who owns that policy? Open (2026-08-13).

---

## Key paths (quick reference)

| What | Where |
|---|---|
| Repo (source of truth) | `~/projects/upb/` |
| Live router source | `~/shared-local/reports/claude-universal/` |
| Live CLI | `~/bin/upb` |
| Routes / secrets | `~/.config/upb/routes.yaml` · `~/.config/upb/secrets.env` |
| Live router env | `~/shared-local/reports/claude-universal/router-alibaba.env` |
| systemd unit | `~/.config/systemd/user/universal-router.service` |
| Usage log | `~/shared-local/reports/claude-universal/usage.jsonl` |
| Claude integration | `~/.claude/settings.json` (env block) |
