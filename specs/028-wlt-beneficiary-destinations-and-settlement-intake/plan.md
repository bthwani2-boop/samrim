# Implementation Plan: WLT Beneficiary Destinations & Settlement Intake

1. **PostgreSQL 18 Baseline**: `services/wlt/database/schema/70_beneficiary_settlement_baseline.sql` (tables, immutable triggers, `security_barrier` views, `SECURITY DEFINER` commands) + fresh disposable Postgres 18 fingerprint derivation into `runtime_admission.go`.
2. **OpenAPI & Codegen**: `services/wlt/contracts/openapi/paths/settlement.yaml`, `wlt.openapi.yaml`, `identity.openapi.yaml`, `tools/dev/generate-openapi-operations.mjs`.
3. **WLT Go Runtime**: `services/wlt/backend/internal/wallet/beneficiary_settlement.go` + `beneficiary_settlement_test.go` + mount in `serving.go`.
4. **WLT TS SDK**: `services/wlt/clients/beneficiary-settlement.ts` + `beneficiary-settlement.test.mjs` + export in `index.ts`.
