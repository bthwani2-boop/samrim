# Implementation plan

Separate native SSH, Android and application observation from backend lifecycle. Remove the integrated source scheduler, its launch/recovery code and consumers. Keep native Compose/BuildKit and the existing owner command as the guarded explicit update path, independent of the connection session.

## Affected foundation

- Daily connection entrypoint, scoped owner admission, source-update and writer checks; associated native lifecycle tests.
- Canonical engineering and infrastructure documentation, repository placement and engineering references.
- Preserve the existing Compose model, owner data, credentials, ports, restart policies and unaffected services.

## Verification

Run native connection and owner admission tests, validate the unchanged effective Compose model and verify actual resource and platform-manifest readback. Confirm that the retired scheduler has no active writer or current executable consumer. Keep automatic source convergence, interruption/catch-up, independent scheduling, source/manifest parity, service-specific refusal/recovery and platform acceptance open until proven.

## Native alternative evidence

The preceding Compose 5.7.1 pre_start fixture rejected the candidate (exit 17) but removed the healthy predecessor. A later isolated Watch test reached container recreation and reported an ambiguous service observation; it did not prove safe convergence. Do not replace the retired scheduler with an unproven watcher. Preserve the original owner admission before replacement.
