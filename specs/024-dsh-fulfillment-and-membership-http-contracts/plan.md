# Implementation Plan: DSH Fulfillment & Store-Captain Membership HTTP Contracts

1. Author `services/dsh/contracts/openapi/paths/order-fulfillment.yaml` and `services/dsh/contracts/openapi/paths/store-captain-membership.yaml`.
2. Register all 11 paths in `services/dsh/contracts/openapi/dsh.openapi.yaml`, admit role-scoped browser grants in `services/identity/contracts/openapi/identity.openapi.yaml`, register routes in `tools/dev/generate-openapi-operations.mjs`, and regenerate Go/TS operation tables.
3. Add `OpenInvitation` and `ListOpenInvitationsForCaptain` to `services/dsh/backend/internal/storecaptain/membership.go`, then implement `services/dsh/backend/internal/fulfillment/http.go` (+ `http_test.go`) and `services/dsh/backend/internal/storecaptain/http.go` (+ `http_test.go`).
4. Implement `services/dsh/clients/order-fulfillment.ts` (+ `.test.mjs`) and `services/dsh/clients/store-captain-membership.ts` (+ `.test.mjs`), register failure policies and path validation in `services/dsh/clients/private-owner-request.ts`, and export from `services/dsh/clients/index.ts`.
5. Run Redocly lint, generator tests, Identity & DSH Go test suites, DSH client Node tests, and full `pnpm run check`.
