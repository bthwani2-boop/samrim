# Implementation Plan: DSH Atomic Captain Dispatch Offers and Assignment Baseline

## Architecture & Placement

- **SQL Baseline**: `services/dsh/database/schema/95_fulfillment_dispatch.sql`
  - Tables: `dispatch_offers`, `dispatch_offer_outcomes`, `delivery_assignments`, `delivery_assignment_releases` (all append-only with `reject_operational_audit_rewrite()` triggers).
  - Views: `active_delivery_assignments`, `open_dispatch_offers` (coarse delivery area only).
  - Functions: `issue_dispatch_offer`, `accept_dispatch_offer`, `decline_dispatch_offer`, `release_delivery_assignment`.
- **Bootstrap Registration**: `services/dsh/backend/internal/ownerbootstrap/fresh_baseline.go` (exact SHA-256 digest).
- **Go Owner Package**: `services/dsh/backend/internal/dispatch/`
  - `dispatch.go`: typed domain structs, scalar validators, and PostgreSQL transactional command wrappers (`IssueOffer`, `AcceptOffer`, `DeclineOffer`, `ReleaseAssignment`, `ListOpenOffersForCaptain`, `ReadActiveAssignmentForOrder`).
  - `dispatch_test.go`: unit validation tests.
  - `dispatch_postgres_test.go`: isolated PostgreSQL 18 integration suite proving readiness/mode gates, standing gates, concurrent per-Order and per-Captain races, supersession, expiry, decline, replay/conflict, and pre-custody release.

## Verification Strategy

1. `GOTOOLCHAIN=local go -C services/dsh/backend test -count=1 ./...`
2. Isolated PostgreSQL 18.7 integration run on Lenovo (`TestCaptainDispatchRealPostgres` + `ownerbootstrap`).
3. `pnpm run check`.
