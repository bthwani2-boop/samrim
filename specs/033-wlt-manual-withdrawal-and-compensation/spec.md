# Feature Specification: WLT Customer Manual Withdrawal & Order Refund Compensation Baseline

**Feature Branch**: `codex/runtime-acceptance-20261209`
**Created**: 2026-12-09
**Status**: In Progress
**Owner Issue**: `#5` (السحب والاسترداد — `CUSTOMER_BALANCE_MANUAL_WITHDRAWAL` & narrow platform-funded compensation)
**Canonical Governance**: `governance/finance.md` ("Refunds and compensation" & "CUSTOMER_BALANCE_MANUAL_WITHDRAWAL")

## Scope & Financial Invariants

1. **Exceptional Customer Manual Withdrawal (`wlt.customer_manual_withdrawal_events`)**:
   - Append-only staged events (`REQUESTED`, `APPROVED_HELD`, `RECONCILED_COMPLETED`, `REJECTED`) with immutable triggers.
   - Enforces segregation of duties in PostgreSQL: approver != requester; reconciler != approver and must supply a unique external statement reference.
   - `APPROVED_HELD` checks `amount_yer <= wlt.available_order_wallet_yer(customer_actor_id)` under per-customer advisory lock.
2. **Narrow Platform-Funded Order Compensation (`wlt.order_refund_compensations`)**:
   - Append-only once-only ledger per `order_line_id` (`UNIQUE`), capping `compensated_amount_yer <= original_line_amount_yer`.
   - Replaying the exact same `adjustment_id` and payload returns `REPLAYED`; conflicting replay raises SQLSTATE `23505`.
3. **Least-Privilege Serving**:
   - `security_barrier = true` views (`wlt.customer_manual_withdrawal_status`, `wlt.order_refund_compensation_readback`) granted `SELECT` to `bthwani_wlt_runtime`.
   - Exact PostgreSQL 18 catalog fingerprints derived from fresh disposable bootstrap and bound in `runtime_admission.go`.
