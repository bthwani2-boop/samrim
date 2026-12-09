# Feature Specification: WLT Merchant Commission Receivables Baseline & Operator Readback

**Feature Branch**: `codex/runtime-acceptance-20261209`
**Created**: 2026-12-09
**Status**: In Progress
**Owner Issue**: `#24` (توريد ذمم عمولات المتاجر)
**Canonical Governance**: `governance/finance.md` ("Store-collected proceeds and commission receivable")

## Scope & Financial Invariants

WLT exclusively owns platform commission receivables accrued on store-collected (`STORE_MANAGED`) orders under accepted `COMMISSION` agreements, and their verified clearance (`VERIFIED_REMITTANCE`, `LAWFUL_OFFSET`, `REVERSAL`).

1. **Exact Integer YER & Conservation**:
   - All amounts are exact whole YER integers (`bigint` per row, arbitrary-precision `numeric` / `math/big` in aggregates).
   - `receivable_amount_yer` is derived server-side as `(qualified_product_value_yer * commission_basis_points) / 10000` and must be strictly positive (`> 0`).
   - For every Store, `total_accrued_yer = total_cleared_yer + outstanding_yer` with `outstanding_yer >= 0`.
2. **Once-Only & Idempotent Ledger**:
   - At most one commission receivable per `order_id` (`UNIQUE`). Replaying the exact same `receivable_id` and payload returns `REPLAYED`; conflicting payloads fail with SQLSTATE `23505`.
   - At most one clearance per `operation_id` and per `evidence_reference` (`UNIQUE`). Replaying the exact same `remittance_id` and payload returns `REPLAYED`; conflicting payloads fail with SQLSTATE `23505`.
   - Both tables are append-only (`BEFORE UPDATE OR DELETE OR TRUNCATE` triggers invoke `wlt.reject_funding_rewrite()`).
3. **Concurrency & Attribution Safety**:
   - `wlt.record_store_commission_remittance` acquires `pg_advisory_xact_lock('wlt:store-commission-receivables:' || p_store)` in `READ COMMITTED` isolation so two concurrent remittances cannot over-clear `outstanding_yer`.
   - Clearances require exact same-Store and same-Merchant attribution (`merchant_actor_id` matches the Store's accrued receivable attribution) — no cross-Store or cross-Merchant offset.
4. **Least-Privilege Serving & Authority**:
   - `bthwani_wlt_owner` owns tables and transactional write functions.
   - `bthwani_wlt_runtime` has `SELECT` only on `security_barrier = true` derived views (`wlt.store_commission_receivable_balances`).
   - `GET /v1/operators/stores/{storeID}/commission-receivables` requires a current Operator session with explicit Identity `finance` grant and verified DSH Store financial standing before and after the WLT read.
   - `GET /v1/merchants/stores/{storeID}/commission-receivables` requires a current Merchant session and verified DSH Store ownership before and after the WLT read.
5. **Operator Finance UI**:
   - Replace the `reason="not-enabled"` placeholder in `apps/control-panel/app/(workspace)/finance/merchant-commission-receivables/page.tsx` with a real Store-scoped Operator Finance readback screen consuming DSH financial standing + WLT `getOperatorStoreCommissionReceivables`.
