# Implementation Plan: Durable funding intent

## Summary

Refound WLT ledger baseline and sandbox posting together. One immutable intent precedes each original journal posting with enforced matching; reversal uses the original.

## Technical Context and Constitution Check

PostgreSQL 18 native constraints, immutable trigger and READ COMMITTED conflict semantics; Go existing WLT transactions and owner clients; WireMock and existing owner integration. Follow AGENTS.md, engineering SQL-01, finance and safety. Use applicable official references. No new dependencies or authority.

## Project Structure

Modify services/wlt/database/schema/00_ledger.sql and database/sandbox/10_test_funding.sql; migrate exact Go admission/command consumers and existing native owner tests/restore assertions. Keep one baseline and one posting writer. Public read contract stays unchanged.

## Acceptance

Rehearse SQL in isolated PostgreSQL. Reconcile verified compatible empty live owner schema explicitly before exposing incompatible serving admission code. Verify all owner behavior and exact Git/CI; keep actual provider/Captain and device acceptance open in #15.
