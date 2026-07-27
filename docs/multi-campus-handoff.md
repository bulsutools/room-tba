# Room TBA — Multi-campus / multi-tenant exploration

**Repo:** bulsutools/room-tba  
**Workspace:** `/home/kaoru/work/bulsutools/room-tba`  
**Branch:** `docs/multi-campus-exploration`  
**Issue:** [#1](https://github.com/bulsutools/room-tba/issues/1) · **Draft PR:** [#2](https://github.com/bulsutools/room-tba/pull/2)  
**Read first:** [AGENTS.md](../AGENTS.md), [docs/agent-contract.md](agent-contract.md), [src/campus.config.ts](../src/campus.config.ts), [src/pages/wiki/fork-for-your-campus.astro](../src/pages/wiki/fork-for-your-campus.astro)

## North star

Decide whether one deploy can host multiple campuses (UPLB, BulSU, …) via tenant/campus id, without forcing every school to hard-fork. **Not** the current BulSU product path — that fork hardcodes Malolos in `campus.config.ts`.

## Why this exists

BulSU work chose **hardcode** (one product, one campus). Multi-tenant was deferred so it does not block shipping BulSU. This handoff keeps the design thread for a later session / PR series.

## Current fork seam (already in tree)

| Piece | Role today |
| --- | --- |
| `src/campus.config.ts` | Single campus: site, map bounds/camera, community links |
| `src/constants/map-terrain.ts` | Imports `campusMap` |
| `src/lib/site.ts`, `community-links.ts`, `astro.config.mjs` | Branding / redirects |
| `bun run fork:check` | Stray UPLB-string scanner for pure forks |
| Wiki: `/wiki/fork-for-your-campus` | Human fork instructions |

No `campus_id` on buildings/classes. One `DATABASE_URL` = one campus dataset.

## What multi-tenant would mean here

One codebase + one (or few) deploys; runtime picks a **campus profile**:

1. **Identity:** branding, map bounds, splash, feature flags (terrain, jeepney defaults)
2. **Data:** every entity query scoped by `campus_id` (or separate DB per tenant — simpler isolation, more ops)
3. **Routing:** `PUBLIC_CAMPUS_ID` env, or hostname (`bulsu.…` vs `uplb.…`), or path prefix

### Options (pick in implementation epic)

| Approach | Pros | Cons |
| --- | --- | --- |
| **A. Env profile only** (`PUBLIC_CAMPUS_ID` + TS registry, shared or separate DB) | Small code change; good for “same code, different deploy” | Not true multi-tenant on one URL; still N deploys or N DBs |
| **B. Shared DB + `campus_id`** | One DB, one deploy, many campuses | Migration across all entity tables; leak risk; E2E complexity |
| **C. Schema-per-tenant / DB-per-tenant** | Hard isolation | Pooler/cost; migrate N times |

**Recommendation to evaluate first:** A for BulSU vs UPLB as separate deploys sharing a monorepo; only invent B if product requires one URL serving many schools.

## Done

| Item | Status |
| --- | --- |
| BulSU product direction = hardcode | Decided (chat 2026-07-27) |
| This handoff + draft issue/PR | This branch |

## In flight

- BulSU hardcode + seed + first-run script: separate branch `feat/bulsu-campus` (not this PR)

## Next steps (ordered)

1. Read this doc + linked fork wiki + `campus.config.ts`
2. Product call: one URL many campuses (**B/C**) vs monorepo multi-deploy (**A**)?
3. If A: spike `src/campuses/{id}.ts` registry + `PUBLIC_CAMPUS_ID` without schema changes; default stays current campus for each deploy
4. If B: inventory tables needing `campus_id` (`buildings`, `rooms`, `colleges`, `classes`, `places`, jeepney, sync keys, …); draft migration plan; never ship without query-scope tests
5. Update fork wiki to describe monorepo profiles vs hard fork
6. Close or schedule epic issue; do not merge speculative schema until BulSU hardcoded map ships

## Key files

- `src/campus.config.ts` — today single campus
- `src/constants/map-terrain.ts` — bounds/camera consumers
- `src/constants/jeepney-routes.ts` — campus-specific overlay data
- `scripts/fork-check.ts` — fork hygiene
- `drizzle/schema.ts` — would grow `campus_id` only under option B

## Verify (when implementing)

- [ ] Default deploy still shows intended campus (no silent wrong center)
- [ ] Switching profile cannot return another campus’s buildings in API
- [ ] `bun run build` + unit tests green per profile CI matrix or separate jobs
- [ ] E2E not mixed across tenants on shared DB

## Constraints

- Do not block BulSU hardcode ship on this epic
- Do not put live map reads on R2; DB remains entity source of truth
- Jeepney/UI features stay; empty data OK for campuses without routes
- Branch flow on this fork: PR → `main` (or staging if/when that branch exists here)

## Success criteria

- [ ] Written decision: A, B, or defer
- [ ] If A: registry + env documented; one example second campus profile stub
- [ ] If B: migration + scoped queries + tests plan approved before coding
- [ ] Fork wiki updated to match decision
