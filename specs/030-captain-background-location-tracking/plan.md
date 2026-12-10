# Implementation Plan: Captain Purpose-Bound Mission Location

**Input:** [spec.md](spec.md). **Scope:** existing feature 030, existing DSH/Identity owners and Captain app; no new branch or writer.

## Summary and constitution check

Deliver removal of the unadmitted local collector separately from the new cross-owner mission capability. Keep direct Identity/DSH authority, native SDK lifecycle, foreground readiness and existing app identity. No shadow store, local cache of precise samples, relay, replacement collector or grant change. [Constitution](../../.specify/memory/constitution.md) routes authority to the live owners. Native proof remains required before runtime acceptance.

## Technical context and structure

Current pinned Expo SDK 58, Expo Router, expo-location 58.0.24 and expo-task-manager 58.0.15; Node/pnpm/TypeScript use the repository pins. Expo TaskManager stores native registrations persistently and its installed SDK unregisters undefined tasks when invoked; synchronously load it from app startup without defining the retired collector. Normal foreground startup and resume reconcile only the retired native Location registration with TaskManager readback, coalescing overlapping observations. Report unconfirmed absence; never inspect or deliver samples. Web does not invoke native cleanup. Native permission declarations, app identity and signing are protected existing target configuration; no actual permission change or replacement build is assumed.

- apps/captain/src/features/location/retired-mission-location.ts: exact retirement port and readback; no new location engine. Remove once safe transition of all retained installed registrations is proved; do not remove before that.
- apps/captain/app/_layout.tsx: native startup/resume and truthful cleanup warning.
- apps/captain/src/features/access/protected-route.tsx and apps/captain/src/features/dispatch/captain-home-screen.tsx: remove obsolete collector consumers and success states. Foreground readiness remains at its existing owner.
- apps/captain/src/features/location/retired-mission-location.test.mjs: adverse native-port cases. Actual Android and affected Web acceptance remain independent.

## Cross-owner mission capability (not admitted by retirement)

Reconcile services/dsh/contracts/openapi/paths/captain-dispatch.yaml, the existing DSH dispatch runtime/schema and current Identity authority before designing the mission write/read contract. DSH owns exact active assignment and privacy thresholds, durable latest fix and physical purge. Use original OpenAPI generation and direct SDK, not a separate API schema or client authority. Design bounded authorized submission and Operations read with invalid/stale/future/out-of-order/foreign inputs denied before effect, terminal deletion and readback, no history. Implement and verify the owner foundation before an explicit consent-bound native collection lifecycle. Use the real service and isolated PostgreSQL plus actual affected client/device journeys; never infer current mission ownership from a previously rendered screen.

## Verification

Use native Node tests, TypeScript, affected source and dependency checks; then actual native task registration/readback, cold background launch, permissions, no unauthorized collection and UI accessibility. Development publication does not certify device retirement, full mission capability or production admission.
