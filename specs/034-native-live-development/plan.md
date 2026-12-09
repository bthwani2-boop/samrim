# Implementation plan

Use the native tools and canonical model specified by [engineering](../../governance/engineering.md#repository-checks-and-isolated-runtime-acceptance) and [infrastructure](../../infra/README.md).

## Scope

- Native `docker compose watch` (`action: rebuild`) + BuildKit for Go backend services (`identity`, `dsh`, `wlt`).
- Native SSH/ADB connections, Expo/Metro, Vite, and Chrome access.
- WLT owner baseline restoration and runtime admission.
- Preserve necessary protected resources and unaffected services.

## Verification

Prove the acceptance scenarios in [spec.md](spec.md) directly against `bthwani-lenovo` using native Docker Compose Watch and repository checks. The current evidence and remaining scope belong to [issue #32](https://github.com/bthwani2-boop/bthwani-work-tracking/issues/32); prior attempts remain in version history.
