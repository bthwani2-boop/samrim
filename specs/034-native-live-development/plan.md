# Implementation plan

Use the native tools and canonical model specified by [engineering](../../governance/engineering.md#repository-checks-and-isolated-runtime-acceptance) and [infrastructure](../../infra/README.md).

## Scope

- Native Compose/BuildKit source convergence and exact owner admission.
- Native SSH/ADB connections, Expo/Vite development and Chrome access.
- Actual consumers, owner checks and delivery evidence.
- Preserve necessary protected resources and unaffected services.

## Verification

Prove the acceptance scenarios in [spec.md](spec.md) on isolated resources before live activation, then verify the actual live candidate and affected clients. The current evidence and remaining scope belong to [issue #32](https://github.com/bthwani2-boop/bthwani-work-tracking/issues/32); prior attempts remain in version history.
