# Feature Specification: WLT Store Commission Remittance Command & Operator Finance Recording

**Feature Branch**: `codex/runtime-acceptance-20261209`
**Created**: 2026-12-09
**Status**: In Progress
**Owner Issue**: `#24` (توريد ذمم عمولات المتاجر)
**Canonical Governance**: `governance/finance.md` ("Store-collected proceeds and commission receivable")

## Scope & Financial Invariants

Enable authorized Finance Operators to record verified commission remittances, lawful offsets, or reversals against a Store's outstanding commission receivables in WLT:

1. **Direct Owner Authority & Attribution**:
   - `POST /v1/operators/stores/{storeID}/commission-receivables/remittances` (`operationId: recordOperatorStoreCommissionRemittance`).
   - Requires a current Operator session, explicit Identity `finance` grant, and verified DSH Store financial standing before and after the WLT transaction.
   - `merchant_actor_id` is derived authoritatively from DSH `standing.OwnerActorID` (never client-supplied); `recorded_by` is derived authoritatively from the verified Identity Operator `actorId`.
2. **Idempotency & Concurrency**:
   - Uses `wlt.record_store_commission_remittance` (`SECURITY DEFINER SET search_path = pg_catalog, pg_temp`, `GRANT EXECUTE TO bthwani_wlt_runtime`) under `READ COMMITTED` with `pg_advisory_xact_lock('wlt:store-commission-receivables:' || p_store)`.
   - Exact replay of `(operationId, payload)` returns `200` with `state: "REPLAYED"`.
   - Conflicting replay of `operationId` or duplicate `evidenceReference` returns `409 REMITTANCE_CONFLICT`.
   - Over-clearance exceeding `outstanding_yer` or cross-merchant mismatch returns `409 REMITTANCE_CONFLICT`.
3. **Operator Finance UI**:
   - Add a remittance recording form in `apps/control-panel/src/features/finance/commission-receivables-review.tsx` bound to WLT's `createBrowserFinanceCommissionReceivables(...).recordRemittance(...)`, displaying confirmed receipts and reloading WLT readback.
