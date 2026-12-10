# Native live development convergence

Scope: [environment issue #32](https://github.com/bthwani2-boop/bthwani-work-tracking/issues/32). Authority: [engineering](../../governance/engineering.md#repository-checks-and-isolated-runtime-acceptance) and [infrastructure](../../infra/README.md).

## Intended behavior

Native `docker compose watch` (`action: rebuild`) with BuildKit updates affected Go backend services (`identity`, `dsh`, `wlt`) from local source on Surface. Expo/Metro and Vite provide native application refresh, with independent OpenSSH/ADB and Chrome access and no root development launcher. Pre-replacement database admission and SQL-01 transitions remain separate from daily source saves.

## Acceptance scenarios

1. Saving a Go backend source file triggers Compose Watch + BuildKit to rebuild and recreate only the affected service, reusing BuildKit cache and leaving unaffected services untouched.
2. Watch uses each owner build context as its root and relies on the owner .dockerignore as its sole input exclusion. Saving an excluded test, SQL, UI, SDK or documentation file does not trigger a container rebuild.
3. A broken Go save fails the build cleanly without affecting other services; fixing the code and saving recovers the affected service to `healthy` automatically.
4. Stopping watch and editing a service recovers through the native scoped rebuild procedure before monitoring resumes; verify the missed change reaches the affected service.
5. Container replacement preserves persistent PostgreSQL data (`bthwani-live_postgres-data`) and owner database admission (`verify-development-db`).
6. Expo/Metro, Vite, OpenSSH, ADB, and Chrome operate independently without waiting on Docker backend builds; the root manifest has no development launcher and no consumer depends on one.
