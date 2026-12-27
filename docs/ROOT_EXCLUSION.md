# Service-profile root exclusion (0.38.0, W716)

Why: AH-C2 Phase B step S5 needs a service process to leave a SHARED module unmounted (for example `comms`, `policy`; 14 of 66 modules, 177 of 1,772 routes in the owner routing read), because routing alone moves traffic but not mounts: start-up and background work of a mounted module still runs.

## Role or list: the list
> Update 27 Dec 2026 (0.54.0 provisional): the Admin Control Center separation added a fourth role, `admin`, as a deliberate exception (design AD-1, `ADMIN_RUNTIME_AND_EDGE_DESIGN_2026-12-27.md`). The fail-open risk below stays and is closed at the entrypoint (E2/E3), not here. The text that follows describes the situation at 0.2x and is kept as written.
`KIORLY_SERVICE_ROLE` is read by three places that each know exactly three values: `resolveServiceRole` (throws on an unknown value), the Marketplace `docker-entrypoint.mjs` (an unknown value falls back to `main.js`, the monolith) and `ZONE_OF_ROLE`. The owner container and the Marketplace process both run role `marketplace` today. A fourth role value would therefore (1) boot the monolith in any entrypoint not updated at the same moment (fail-open: every route mounted), (2) widen `ServiceRole` for every consumer that switches over it, and (3) force a deploy-environment change for a library-only step. An explicit, validated list passed by the composition root changes none of that: no environment variable, no role value, no consumer affected until it passes a list.

## Use
```ts
createServiceModule('marketplace', extras, undefined, [
  { module: 'CommsModule', reason: 'served by the owner process after S5', servedBy: 'platform' },
]);
```
Semantics and refusals: see the 0.38.0 entry of `CHANGELOG.md`. The static refusal exists because Nest loads an imported module whole; a module that a mounted module imports cannot be left out, only its importer can.

## Mutants the spec turns red (`root-exclusion.unit.spec.ts`)
| Mutant | Red tests |
|---|---|
| exclusion silently ignored (`excluded` always empty) | 5 |
| unmounted module still registers its guard (kept in `loaded`, only blocked) | 1 (start-up, guard and module-graph absence) |
| default behaviour changed (a root dropped when no list is given) | 1 |
| static import refusal removed | 1 |
| runtime backstop removed (excluded roots not foreign in the route guard) | 1 |
| role `all` silently ignores a list | 1 |
| start-node check removed (excluded root in `extra` mounts, DeepSeek B1) | 1 |
| forwardRef start node not unwrapped (excluded root behind a top-level forwardRef mounts, DeepSeek B2) | 2 |

Known limit: an import the static walk cannot read (a Promise-returning dynamic module) is not refused; the leaving root's routes answer 404 through the runtime backstop, but its start-up work and APP_GUARDs may still run. Do not rely on 'never mounted' for such an import.
