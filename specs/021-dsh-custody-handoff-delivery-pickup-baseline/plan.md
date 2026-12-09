# Implementation Plan: DSH Custody Handoff, Final-Mile Delivery, and Customer Pickup Baseline

## Architecture & Placement

- **SQL Baseline**: `services/dsh/database/schema/96_fulfillment_custody_completion.sql`
  - Tables (all append-only with `reject_operational_audit_rewrite()`): `store_handoff_confirmations`, `captain_pickup_completions`, `order_delivery_outcomes`, `order_customer_pickups`.
  - Guard trigger on `delivery_assignment_releases` rejecting release if `captain_pickup_completions` exists for that assignment.
  - Functions: `confirm_store_handoff`, `complete_captain_pickup`, `record_delivery_outcome`, `complete_customer_pickup`.
- **Bootstrap Registration**: `services/dsh/backend/internal/ownerbootstrap/fresh_baseline.go`.
- **Go Owner Package**: `services/dsh/backend/internal/fulfillment/` (`fulfillment.go`, `fulfillment_test.go`, `fulfillment_postgres_test.go`).

## Verification Strategy

1. `GOTOOLCHAIN=local go -C services/dsh/backend test -count=1 ./...`
2. Isolated PostgreSQL 18.7 integration proof on Lenovo (`TestFulfillmentCustodyAndCompletionRealPostgres`).
3. `pnpm run check:workspace`, `pnpm run check:contracts`, secret scan, and `git diff --check`.
