# Native live development convergence

Scope: [environment issue #32](https://github.com/bthwani2-boop/bthwani-work-tracking/issues/32). Operational authority: [engineering governance](../../governance/engineering.md) and [infrastructure owner](../../infra/README.md).

## Requirements

- The daily connection entrypoint has no backend lifecycle. Compose and BuildKit retain image and environment authority. Remove the integrated source scheduler and its lifecycle. Use the explicit scoped owner update during refoundation; native automatic initial and saved-source convergence remains mandatory and open.
- Reconcile saves made during initial construction, missed saves during interruption, and subsequent edits after a failed build. Independent admitted resources continue.
- The single scoped owner procedure verifies the existing effective configuration, actual resource identities, dependencies and exact candidate admission before replacement. A build or admission failure preserves the preceding serving container.
- Unchanged healthy images do not cause replacement. Missing resources, configuration drift, foreign writers, unchanged refused images and authorization denials do not authorize mutation.
- Native scheduler recovery requires fresh readback; no implicit data/configuration transition, network exposure or pruning.
- Preserve PostgreSQL and Mailpit restart policies, protected owner data, native Expo/Vite refresh and shared SSH/ADB lifecycle.

## Acceptance scenarios

1. Save during initial build; last saved input reaches the affected container without another save.
2. Independent missed edit converges despite another failed build; corrected save recovers.
3. Changed candidate passes original owner admission before scoped replacement. Unchanged image, failed build/admission, drift, missing resources, refusal and foreign writer preserve affected serving resources.
4. Rapid saves and excluded files obey actual native scheduler semantics; unaffected services remain unchanged.
5. Exact owned scheduler interruption/recovery and native readback, no parallel watcher, verified configuration and image identity, health, and affected consumer behavior.
6. Verify Android and actual transport failure where applicable; protected retained-data transitions and production remain separate acceptance scopes.
