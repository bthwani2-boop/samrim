# Tasks: Captain Purpose-Bound Mission Location

**Input:** [spec.md](spec.md), [plan.md](plan.md).

## US1 — Retire unadmitted local collection (independent privacy outcome)

- [x] T001 [US1] Reconcile owner requirements, existing consumers and installed SDK registration lifecycle in specs/030-captain-background-location-tracking/.
- [x] T002 [US1] Remove apps/captain/src/features/location/background-location-tracking.ts and its obsolete test oracle; retire exact native registration through apps/captain/src/features/location/retired-mission-location.ts.
- [x] T003 [US1] Remove the collector consumers and misleading states from apps/captain/app/_layout.tsx, apps/captain/src/features/access/protected-route.tsx and apps/captain/src/features/dispatch/captain-home-screen.tsx.
- [x] T004 [US1] Execute native-port rejection/recovery tests in apps/captain/src/features/location/retired-mission-location.test.mjs and affected checks.
- [ ] T005 [US1] Verify actual affected Web/Android behavior and native retirement of existing registered tasks, cold start/resume and unknown results; remove retirement-only source after proven safe transition of retained installations.

## US2 — Authorized latest mission fix

- [ ] T006 [US2] Settle the actual current assignment/Identity authority, least-privilege DSH contract, bounded accuracy/freshness and retention design at services/dsh/contracts/openapi/paths/captain-dispatch.yaml and its canonical owner source.
- [ ] T007 [US2] Implement and prove DSH latest-only persistence, authorized Operations read, negative isolation, terminal purge and exact readback in services/dsh/backend/internal/dispatch/ and services/dsh/database/schema/.
- [ ] T008 [US2] Generate owner contract metadata and implement direct consumer access in services/dsh/clients/; verify parity and errors.
- [ ] T009 [US2] Implement explicit purpose-bound opt-in, per-fix current authorization, permission, native lifecycle and truthful stale/lost/recovery states in apps/captain/src/features/location/ and the admitted mission surface.
- [ ] T010 [US2] Execute real isolated owner/DB negative, concurrency, retention and affected Android/Web journeys under actual contracts; iOS only if actually tested.

US1 removes the unsafe path independently; US2 depends on real DSH and Identity authority and cannot be activated by completing US1. No separate tracker or runtime acceptance from task markers.
