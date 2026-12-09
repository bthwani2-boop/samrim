# Implementation Plan: DSH Remote Push Device Registration

1. **SQL**: Append `actor_push_devices` table and unique active token index to `services/dsh/database/schema/70_notifications.sql`.
2. **Go Backend**: Add `services/dsh/backend/internal/notifications/push_devices.go`, `push_devices_test.go`, and mount `/v1/actors/me/push-devices/` in `services/dsh/backend/cmd/dsh/owner_routes.go`.
3. **OpenAPI**: Add `PUT`/`DELETE /v1/actors/me/push-devices/{deviceId}` to `services/dsh/contracts/openapi/paths/notifications.yaml` and `dsh.openapi.yaml`, and regenerate operations.
4. **TS SDK & Expo Helper**: Add `services/dsh/clients/push-devices.ts` + `push-devices.test.mjs`, and `packages/expo-experience/src/push-registration.ts` + `push-registration.test.mjs`.
