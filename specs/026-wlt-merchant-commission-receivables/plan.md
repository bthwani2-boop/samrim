# Implementation Plan: WLT Merchant Commission Receivables Baseline & Operator Readback

## Architecture & Placement

1. **PostgreSQL Owner Baseline**:
   - `services/wlt/database/schema/60_merchant_commission_receivables.sql`:
     - Tables: `wlt.store_commission_receivables`, `wlt.store_commission_remittances` (immutable triggers).
     - Derived view: `wlt.store_commission_receivable_balances` (`security_barrier = true`, `SELECT` granted to `bthwani_wlt_runtime`).
     - Owner-only functions: `wlt.record_store_commission_receivable`, `wlt.record_store_commission_remittance`.
   - Fresh PostgreSQL 18 bootstrap on disposable container to derive exact catalog fingerprints and update `services/wlt/backend/internal/wallet/runtime_admission.go`.
2. **OpenAPI Contracts & Codegen**:
   - `services/wlt/contracts/openapi/paths/commission-receivables.yaml`
   - `services/wlt/contracts/openapi/wlt.openapi.yaml` (`StoreCommissionReceivablesSummary` schema + 2 paths)
   - `services/identity/contracts/openapi/identity.openapi.yaml` (register `getOperatorStoreCommissionReceivables` for operator `[finance]` and `getOwnedMerchantStoreCommissionReceivables` for merchant `[]`)
   - `tools/dev/generate-openapi-operations.mjs` + regenerated Identity/WLT operation tables.
3. **WLT Go Runtime**:
   - `services/wlt/backend/internal/wallet/commission_receivables.go`: domain struct, `math/big` conservation validator, SQL reader, HTTP handler (`operator` + `merchant` with DSH standing check before/after WLT read).
   - Mount routes in `http.go` and `serving.go`.
   - Unit tests (`commission_receivables_test.go`) and isolated PostgreSQL 18 integration test (`cmd/wlt/commission_receivables_integration_test.go`).
4. **WLT TS Client & Operator Finance UI**:
   - `services/wlt/clients/commission-receivables.ts` + `index.ts` + unit tests.
   - `apps/control-panel/src/features/finance/commission-receivables-review.tsx` + `apps/control-panel/app/(workspace)/finance/merchant-commission-receivables/page.tsx`.
