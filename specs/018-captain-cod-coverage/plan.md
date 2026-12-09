# Implementation Plan: WLT Captain Physical COD Coverage

WLT already owns Captain personal funding (`00_ledger.sql`, `10_projections.sql`), Captain financial relationships (`wlt.captain_financial_relationship_events`), and Customer order wallet reservations (`40_order_wallet_reservations.sql`). Add `services/wlt/database/schema/50_captain_cod_coverage.sql` to own immutable Captain COD holds, releases, once-only collection debits, derived coverage/readback views, and Captain reversal-guard integration.

## Constitution Check

- One financial owner (WLT); no shadow ledger, no DSH balance calculation, no client-calculated coverage.
- Append-only immutable tables with `wlt.reject_funding_rewrite()` triggers; no in-place `UPDATE`/`DELETE`.
- Least-privilege `bthwani_wlt_runtime` receives `SELECT` only on `wlt.captain_cod_coverage` and `wlt.captain_cod_hold_readback`; owner-only SQL commands remain ungranted to runtime until dedicated authenticated WLT serving commands are admitted.
- Fresh isolated PostgreSQL 18 baseline only; no mutation of retained volumes or shared serving databases.

## Research & Design Decisions

- Lock ordering: acquire `pg_advisory_xact_lock(hashtextextended('wlt:cod-order:' || p_order, 0))` before `pg_advisory_xact_lock(hashtextextended('wlt:wallet:' || p_captain, 0))` in COD hold/release/debit commands. Because `wlt.guard_reserved_funding_reversal()` acquires only `'wlt:wallet:' || actor_id`, lock ordering is strictly acyclic and deadlock-free.
- Coverage formula: `available_cod_cover_yer = posted_personal_funding_yer - active_cod_hold_yer - debited_cod_yer`. Strictly greater than `order_total_yer` at hold creation (`available_cod_cover_yer > p_order_total`).
- Once-only debit: `wlt.captain_cod_collections` enforces `PRIMARY KEY (assignment_id)` and `UNIQUE (order_id)` in addition to transactional state checks.

## Verification

- Execute fresh isolated PostgreSQL 18 bootstrap and `TestWalletOwnerPostgresAndIdentity` (including new `verifyCaptainCodCoverage` suite) in a disposable container on `bthwani-lenovo`.
- Verify `node tools/dev/check-go.mjs --quick --module=wlt` and `pnpm run check`.
