# Feature Specification: DSH Remote Push Device Registration & Revocation (FCM V1 / Expo)

**Feature Branch**: `codex/runtime-acceptance-20261209`
**Created**: 2026-12-09
**Status**: In Progress
**Owner Issue**: `#9` (الإشعارات البعيدة)

## Scope & Security Invariants

1. **Actor- & Role-Bound Push Device Registration**:
   - `PUT /v1/actors/me/push-devices/{deviceId}` (`registerCurrentActorPushDevice`) binds an authenticated `customer`, `merchant`, or `captain` actor's native device token (`expo` or `fcm`, `android` or `ios`) to `(actor_id, actor_role, device_id)` in DSH PostgreSQL.
   - Re-verifies Identity session before and after the PostgreSQL transaction (`verify` callback).
   - Atomically revokes any prior active binding of the same `(provider, push_token)` before upserting, preventing cross-account notification leakage after account switching.
2. **Idempotent Device Revocation on Sign-Out**:
   - `DELETE /v1/actors/me/push-devices/{deviceId}` (`revokeCurrentActorPushDevice`) bodylessly revokes the device token for the authenticated actor and role.
3. **Native Expo Token Acquisition**:
   - `packages/expo-experience/src/push-registration.ts` provides a clean native helper calling `getExpoPushTokenAsync` / `getDevicePushTokenAsync` only when device notification permission is already granted and never on Web.
