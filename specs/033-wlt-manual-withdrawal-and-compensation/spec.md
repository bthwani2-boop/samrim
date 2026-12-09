# Feature Specification: WLT Customer Manual Withdrawal & Order Refund Compensation Baseline

**Feature Branch**: `codex/runtime-acceptance-20261209`
**Created**: 2026-12-09
**Status**: In Progress
**Owner Issue**: `#5` (السحب والاسترداد — `CUSTOMER_BALANCE_MANUAL_WITHDRAWAL` & narrow platform-funded compensation)
**Canonical Governance**: `governance/finance.md` ("Refunds and compensation" & "CUSTOMER_BALANCE_MANUAL_WITHDRAWAL")

## Scope & Financial Invariants

1. **Exceptional Customer Manual Withdrawal (`wlt.customer_manual_withdrawal_events`)**:
   - Append-only staged events (`REQUESTED`, `APPROVED_HELD`, `RECONCILED_COMPLETED`, `REJECTED`) with immutable triggers.
   - An authorized request pins the Customer and supporting evidence. Separate Finance approval reduces the available balance through a durable hold under the same transaction lock used by allocations, funding reversals and other withdrawals.
   - Rejection releases only a legally releasable hold. Independent reconciliation matches the verified destination, transfer receipt and a unique official statement row, then converts the hold into a balanced posted debit in the same transaction. Keep the hold open on unknown or disputed movement.
2. **Narrow Platform-Funded Order Compensation (`wlt.order_refund_compensations`)**:
   - DSH supplies immutable evidence of the approved full-item removal on a completed, undiscounted order. WLT verifies collection and derives the amount from owner facts, capped by the original line and remaining entitlement.
   - One atomic posting debits platform compensation expense and credits the Customer Wallet. Reuse the committed adjustment identity on retry and prevent a second credit for the same line. A mismatched replay conflicts.
3. **Least-Privilege Serving**:
   - `security_barrier = true` views (`wlt.customer_manual_withdrawal_status`, `wlt.order_refund_compensation_readback`) granted `SELECT` to `bthwani_wlt_runtime`.
   - Exact PostgreSQL 18 catalog fingerprints derived from fresh disposable bootstrap and bound in `runtime_admission.go`.

## Acceptance scenarios

- AC1. With 1,000 YER available, simultaneous 900 YER withdrawals yield one hold and 100 YER available. A competing checkout or funding reversal observes the same remaining amount.
- AC2. A qualifying rejection releases exactly the hold. A proven completion posts balanced entries once and leaves the previously held amount unavailable. Missing external evidence, self-reconciliation and conflicting replays cannot finalize the withdrawal.
- AC3. A qualifying removal credits the Customer Wallet once and appears in owner readback. Wrong actor, false line, missing collection, promotion, duplicate line and unconfirmed adjustment cannot create credit.
- AC4. Identity/DSH/WLT integration, retained-record protection, baseline admission and affected Customer/Operator readbacks are separately verified. Permission, currency and financial-evidence failures leave no committed posting.
