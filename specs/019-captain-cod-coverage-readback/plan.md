# Implementation Plan: Captain Physical COD Coverage and Hold Readback

## Architecture & Placement

- **Contracts**: `services/wlt/contracts/openapi/wlt.openapi.yaml`, `services/wlt/contracts/openapi/paths/cod-coverage.yaml`, `services/identity/contracts/openapi/identity.openapi.yaml`, `tools/dev/generate-openapi-operations.mjs` + regenerated artifacts.
- **WLT Owner Backend**:
  - `services/wlt/backend/internal/wallet/cod_coverage_readback.go`: domain structs, exact `math/big` conservation & field validators, and SQL readers for `wlt.captain_cod_coverage` and `wlt.captain_cod_hold_readback`.
  - `services/wlt/backend/internal/wallet/request_admission.go`: add `walletTargetAssignment` admitting `financialIDPattern` on `assignmentID`.
  - `services/wlt/backend/internal/wallet/http.go` and `serving.go`: mount `GET /v1/captains/me/cod-coverage` and `GET /v1/captains/me/cod-holds/{assignmentID}` under `browserCaptain` with `serveAuthorizedRead`.
  - Tests in `cod_coverage_readback_test.go`, `http_test.go`, `browser_transport_test.go`, `identity_grant_tls_test.go`, and `cmd/wlt/cod_coverage_integration_test.go`.
- **WLT TypeScript Client**:
  - `services/wlt/clients/cod-coverage-readback.ts` + `cod-coverage-readback.test.mjs`.
  - `services/wlt/clients/wallet-read.ts`, `index.ts`, `browser-wallet.test.mjs`, `request-admission.test.mjs`.
- **Captain Presentation**:
  - `apps/captain/src/features/wallet/wallet-native-readers.ts`, `wallet-transport.web.ts`, `wallet-access.ts`, `wallet-screen.tsx`, and their `.test.mjs` suites.

## Verification Strategy

1. `node tools/dev/generate-openapi-operations.mjs` + `node --test tools/dev/generate-openapi-operations.test.mjs`.
2. `GOTOOLCHAIN=local go -C services/identity/backend test -count=1 ./...` and `GOTOOLCHAIN=local go -C services/wlt/backend test -count=1 ./...`.
3. Isolated PostgreSQL 18 integration run on Lenovo proving `GET /v1/captains/me/cod-coverage` and `GET /v1/captains/me/cod-holds/{assignmentID}` end-to-end against real WLT SQL views (`HELD`, `RELEASED`, `DEBITED`, cross-actor non-disclosure, zero-funding baseline).
4. `pnpm run check` (contracts, biome, knip, typecheck, node tests).
