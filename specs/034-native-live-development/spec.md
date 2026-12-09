# Native live development convergence

Scope: [environment issue #32](https://github.com/bthwani2-boop/bthwani-work-tracking/issues/32). Authority: [engineering](../../governance/engineering.md#repository-checks-and-isolated-runtime-acceptance) and [infrastructure](../../infra/README.md).

## Intended behavior

Native Compose/BuildKit updates affected backend services from local source. Expo/Vite provide native application refresh, with independent SSH/ADB and Chrome access. Apply the owner admission, data protection and recovery requirements at their canonical sources.

## Acceptance scenarios

1. Save during initial construction; the last saved input reaches the affected container without another save.
2. Independent missed changes converge despite another failed build; a corrected save recovers.
3. Exact changed candidates pass original owner admission before scoped replacement. Unchanged healthy images, failed builds/admission, drift, missing resources, refused candidates and competing writers preserve affected serving resources.
4. Rapid saves and excluded files obey native update semantics; unaffected services remain unchanged.
5. Verify interruption, recovery, actual resource/configuration/image identity, health and consumer behavior without a parallel update engine.
6. Prove Android refresh and actual transport interruption/recovery where applicable. Protected retained-data transitions and production are separate scopes.
