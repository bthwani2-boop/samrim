# Tasks — WLT withdrawal and order compensation

## Foundation

- [ ] T001 Prove existing conflicting holds, missing posting and affected consumers in the WLT native suite under `services/wlt/backend/cmd/wlt/` against the isolated owner baseline.
- [ ] T002 Establish immutable balanced effect entries and their source identities in `services/wlt/database/schema/00_ledger.sql`, with posted balances and shared availability in `10_projections.sql` and `40_order_wallet_reservations.sql`. Transfer and test funding reversal and checkout decisions before removing superseded paths.

## Withdrawal

- [ ] T003 Implement hold, release and matched finalization at `services/wlt/database/schema/80_manual_withdrawal_and_compensation.sql` under the transaction boundary from T002, with independently verified transfer and statement evidence.
- [ ] T004 Reconcile `services/wlt/contracts/openapi/paths/withdrawals-and-refunds.yaml`, WLT Go/SDK consumers and Operator Finance presentation. Prove AC1–2 with concurrent owner transactions and operation readback.

## Compensation

- [ ] T005 Supply accepted removal evidence through the DSH Order owner, verify WLT collection and post compensation atomically in `services/wlt/database/schema/80_manual_withdrawal_and_compensation.sql` after T002. Cut over contracts, SDK, DSH closure and Operator/Customer consumers. Prove AC3.

## Integrated acceptance

- [ ] T006 Run WLT financial, race and replay tests, exact fresh PostgreSQL fingerprint and least-privilege checks, and actual owner-backed Customer/Operator scenarios for AC4. Keep the retained data transition subject to SQL-01 and separate authorization.
