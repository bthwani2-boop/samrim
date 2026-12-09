# Native live development convergence

Scope: [environment issue #32](https://github.com/bthwani2-boop/bthwani-work-tracking/issues/32). Operational authority: [engineering governance](../../governance/engineering.md) and [infrastructure owner](../../infra/README.md).

## Requirements

- One native Compose Watch session owns local source-driven builds; native initial convergence reconciles saved changes missed during interruption for admitted, running, configuration-matching services.
- Rebuild only affected services, including the isolated Payment Mock. Preserve unaffected containers and retain the working version when a build fails.
- Recover after a confirmed transport interruption or owned Watch exit using fresh native inventory. Do not replace foreign processes, implicitly provision missing resources, retry denied operations, or automatically restart refused owners.
- If initial convergence fails or an owner is unready, retain future-edit monitoring only where admissible and make the need for scoped reconciliation explicit.
- PostgreSQL and Mailpit retain native restart policies and existing data/trust boundaries. Schema, grants, and retained-data transitions remain explicitly scoped.
- Accept the native Expo cache-reset invocation without admitting foreign or duplicate listeners.

## Acceptance scenarios

1. Save a change: affected source-built service changes, unrelated service identity remains unchanged.
2. Invalid build: last running version remains; a subsequent valid save converges.
3. Interrupt owned Watch, save, and resume: native initial build reconciles the missed edit, preserving unaffected services.
4. Denial, foreign process, missing resource, unready owner, and configuration drift must not cause unauthorized mutation.
5. Payment Mock remains isolated; verify request/response cases, timeout and recovery using the native Docker smoke test.
6. Confirm live process ownership, service health and manifest parity; separately prove actual network recovery and app refresh across all applicable platforms before accepting their scopes.
