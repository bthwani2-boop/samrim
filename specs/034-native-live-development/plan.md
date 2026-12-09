# Implementation plan

Replace Compose Watch with native Tilt local-resource scheduling. Tiltfile derives build contexts and file filters from the canonical Compose definition and Docker ignore rules. Keep native Compose BuildKit and the existing scoped owner command as the single guarded update path; no duplicated image builder or watcher.

## Affected foundation

- Existing live-development process admission/recovery, scoped owner update and native lifecycle tests.
- infra/Tiltfile and infra/compose.yaml; retire the old Watch declarations and reconcile only affected existing configuration hashes.
- Native infrastructure model guard, existing owner admission and isolated Payment Mock smoke.
- Canonical infrastructure/engineering documentation and reference catalog; issue #32 for evidence.

## Verification

Evaluate the actual Tiltfile using native Tilt and exercise file filters and scheduling in isolated fixtures. Run the native process/admission tests, configuration guard and compare effective old/new Compose model without exposing credentials. Establish actual writer handoff, verify each changed configuration and exact candidate with the original owner procedure; preserve unaffected services. Verify actual selective source saves, failure/admission retention, interruption/catch-up, manifests and health. Keep any denied/protected owner isolated from independent accepted work.
