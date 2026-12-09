# Feature Specification: WLT Beneficiary Receiving Destinations & Settlement Intake Baseline

**Feature Branch**: `codex/runtime-acceptance-20261209`
**Created**: 2026-12-09
**Status**: In Progress
**Owner Issue**: `#4` (المستحقات والتسوية — `PARTNER_CAPTAIN_EARNINGS_SETTLEMENT`)
**Canonical Governance**: `governance/finance.md` ("PARTNER_CAPTAIN_EARNINGS_SETTLEMENT — Beneficiary and external payout")

## Scope & Financial Invariants

1. **Separate External Receiving Destination Fact**:
   - WLT owns immutable beneficiary receiving destinations (`merchant` or `captain`) with Finance-verified provider, identifier type (`PHONE`, `ACCOUNT`, `WALLET_ID`), receiving identifier, official name, status (`VERIFIED` or `REVOKED`), verifier identity, and reason.
   - Beneficiaries can view their verified destination read-only (`GET /v1/captains/me/settlement-destination`); only authorized Finance Operators (`finance` permission) can record or revoke verified destinations (`POST /v1/operators/beneficiaries/{beneficiaryRole}/{actorId}/destination`).
2. **Settlement Intake & Destination Pinning**:
   - Positive whole-YER settlement intakes pin the beneficiary's currently `VERIFIED` destination (`READY_FOR_PAYOUT`); if no verified destination exists, the intake is recorded as `FINANCE_REVIEW_REQUEST` only (never a hold, ledger posting, or payout).
   - Merchant intakes require an explicit `store_id`; Captain intakes require `store_id IS NULL`.
3. **Immutability, Idempotency & Concurrency**:
   - Both `wlt.beneficiary_destinations` and `wlt.settlement_intakes` are append-only with `reject_funding_rewrite()` triggers.
   - Advisory-locked per beneficiary in `READ COMMITTED` via `SECURITY DEFINER SET search_path = pg_catalog, pg_temp` functions granted to `bthwani_wlt_runtime`.
   - Exact replay returns `REPLAYED`; conflicting replay raises SQLSTATE `23505`.
