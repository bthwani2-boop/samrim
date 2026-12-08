# Implementation Plan: DSH Store-Affiliated Captain Membership Baseline

## Architecture & Placement

- **SQL Baseline**: `services/dsh/database/schema/55_store_captain_membership.sql`
  - Tables: `store_captain_invitations`, `store_captain_invitation_outcomes`, `store_captain_memberships` (no DELETE), `store_captain_membership_audit` (immutable).
  - Views: `open_store_captain_invitations`, `active_store_captain_memberships`.
  - Functions: `invite_store_captain`, `decide_store_captain_invitation`, `settle_expired_store_captain_invitations`, `change_store_captain_membership`.
- **Bootstrap Registration**: `services/dsh/backend/internal/ownerbootstrap/fresh_baseline.go`.
- **Go Owner Package**: `services/dsh/backend/internal/storecaptain/` (`membership.go`, `membership_test.go`, `membership_postgres_test.go`).

## Verification Strategy

1. `GOTOOLCHAIN=local go -C services/dsh/backend test -count=1 ./...`
2. Isolated PostgreSQL 18.7 integration proof on Lenovo (`TestStoreCaptainMembershipRealPostgres`).
3. `pnpm run check:workspace`, `pnpm run check:contracts`, secret scan.
