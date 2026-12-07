# Implementation Plan: Durable funding intent

## Summary

Refound the existing WLT ledger baseline and isolated funding commands together. One immutable intent precedes each original journal posting with enforced matching; reversal uses the original. Historical readback observes the same owner intent and journal without a second ledger, provider inquiry or posting path.

## Technical Context and Constitution Check

PostgreSQL 18 native constraints, immutable trigger and READ COMMITTED conflict semantics; Go existing WLT transactions and owner clients; WireMock and existing owner integration. Follow AGENTS.md, engineering SQL-01, finance and safety. Use applicable official references. No new dependencies or authority. Preserve the existing feature admission restriction: restoration and verification of the affected foundation only; no serving funding-write route or legal/provider activation.

## Owner design and project structure

- FR1-FR6: services/wlt/database/schema/00_ledger.sql and services/wlt/database/sandbox/10_test_funding.sql own immutable intent/journal matching, posting, reversal and reader isolation. Migrate exact Go admission/command consumers and existing native owner tests/restore assertions. Keep one baseline and one posting writer. Public read contract stays unchanged.
- FR7: the same WLT owner and isolated command boundary hold the Captain relationship and exact activation/standing binding. Identity verifies actor/role; DSH supplies the current standing fact. Provider inquiry remains external evidence only; no independent authority or wallet.
- FR8: services/wlt/database/sandbox/10_test_funding.sql owns the role-scoped read of intent and journal/reversal; services/wlt/backend/cmd/wlt/sandbox.go and the existing internal/wallet sandbox runtime own command, read-only transaction admission and final receipt. Bind reference, amount, evidence kind, current actor and role; missing/foreign return the same unavailable result. Readback does not invoke the provider or mutate intent/journal/balance. Keep historical Captain read access separate from present posting eligibility.

## Acceptance and sequencing

Rehearse SQL in isolated PostgreSQL, using the original owner integration and restore tests under services/wlt/backend/cmd/wlt and tests/infra/verify-owner-postgres-ci.sh. Prove FR1-FR6 matching, mismatch, concurrent replay, denial, interruption/recovery, conservation, history and ACL; prove FR7 actual Identity/DSH and provider lifecycle; prove FR8 the complete status/denial matrix and no effects from readback, including historical Captain rights after termination. Recover the same logical identity after ambiguous or lost receipt; no new credit from readback.

Reconcile a verified compatible empty live owner schema only under the separately applicable authority before exposing incompatible serving admission code. Verify exact owned Git delivery and CI independently. Keep unproven durable owner, actual provider/Captain legal/serving and device acceptance open in #15; no closure from specification or source-test results alone.
