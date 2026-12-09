# Feature Specification: WLT Captain Physical COD Coverage, Hold, Release and Once-Only Debit

**Status**: Development, issue [#3](https://github.com/bthwani2-boop/bthwani-work-tracking/issues/3)

**Authority**: [Finance — Captain physical COD and exposure](../../governance/finance.md#captain-physical-cod-and-exposure), [Architecture](../../governance/architecture.md), and [Protected effects](../../governance/safety.md#sql-finance-and-migration-protection).

## User Scenarios & Testing

1. When an active BThwani Captain is assigned a positive COD or mixed-payment Order, WLT verifies that the Captain's available unheld coverage (posted personal funding minus active COD holds and debited collections) is strictly greater than the complete confirmed Order payable (`order_total_yer`), and atomically reserves 100% of the positive cash portion (`cash_yer`).
2. Prepaid-only Orders (`cash_yer = 0`) require no COD coverage and are rejected by the COD hold boundary. A Captain whose available coverage equals or is less than `order_total_yer` is rejected even when coverage exceeds `cash_yer`. An unactivated or ended Captain financial relationship is rejected.
3. Under concurrent assignment attempts for the same Captain or the same Order, at most one active hold commits; coverage is never reused across concurrent holds. Replaying the exact hold returns `REPLAYED`; a conflicting payload for the same assignment identity is rejected.
4. Cancellation or reassignment before collection releases the hold (`RELEASED`), restoring available coverage and allowing a new assignment for that Order. Releasing a debited hold is rejected.
5. Confirmed collection by the assigned Captain debits the reserved cash portion once (`DEBITED`). A debited hold cannot be released, a released hold cannot be debited, and the same Order cannot be debited a second time.
6. Funding reversal cannot reverse Captain personal funding that is backing an active COD hold or an already-debited COD collection; releasing an undebited hold restores reversibility of the freed funds.

## Requirements

- Keep all Captain COD holds, releases, once-only collection debits and derived coverage views inside the canonical WLT owner schema (`services/wlt/database/schema/50_captain_cod_coverage.sql`) with append-only immutability triggers.
- Require an active WLT Captain financial relationship (`wlt.current_captain_financial_relationship`) at hold creation.
- Serialize Captain coverage checks and reversals on the shared per-actor advisory lock under `READ COMMITTED`, and serialize per-Order exclusivity in a deadlock-free lock order (`order` lock before `actor` lock).
- Update `wlt.guard_reserved_funding_reversal()` to enforce `wlt.available_captain_cod_cover_yer(NEW.actor_id)` for Captain reversals.
- Expose least-privilege read-only views (`wlt.captain_cod_coverage`, `wlt.captain_cod_hold_readback`) to `bthwani_wlt_runtime` without granting mutation execution rights to the runtime role.
- Rederive exact PostgreSQL 18 catalog fingerprints in `services/wlt/backend/internal/wallet/runtime_admission.go` from a fresh isolated baseline.

## Success Criteria

- Fresh isolated PostgreSQL 18 bootstrap passes `VerifyRuntimeAdmission` with exact catalog fingerprints.
- Isolated owner integration tests prove strict `>` boundary, 100% cash-only hold, relationship enforcement, concurrency races (per-Captain and per-Order), idempotent replay and conflict rejection, pre-collection release, once-only debit, reversal guard protection, and runtime least-privilege boundaries.
