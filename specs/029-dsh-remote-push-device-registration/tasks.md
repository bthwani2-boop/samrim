# Tasks: DSH Remote Push Device Registration

- [x] T001 Add `actor_push_devices` table and active-token uniqueness index to `services/dsh/database/schema/70_notifications.sql`
- [x] T002 Implement Go `PushDeviceHandler`, PostgreSQL repository methods, mount in `owner_routes.go`, and add unit tests
- [x] T003 Add OpenAPI paths/schemas and regenerate operations via `tools/dev/generate-openapi-operations.mjs`
- [x] T004 Add DSH TS client (`push-devices.ts`) and Expo native token helper (`push-registration.ts`) with tests
- [x] T005 Run full verification suite (`check:contracts`, Go tests, DSH/Expo typecheck/tests, boundaries, Knip, Biome) and push
