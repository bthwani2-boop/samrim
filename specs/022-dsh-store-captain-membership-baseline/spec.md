# Feature Specification: DSH Store-Affiliated Captain Membership Baseline

**Status**: Development, issue [#6](https://github.com/bthwani2-boop/bthwani-work-tracking/issues/6)

**Authority**: [Fulfillment — STORE_CAPTAIN_MEMBERSHIP](../../governance/fulfillment.md#store_captain_membership--store-affiliated-captain), [Architecture](../../governance/architecture.md), and [Platform](../../governance/platform.md).

## User Scenarios & Testing

1. An authorized Store owner/delegate invites a specific Captain actor to join that Store with an expiry and a non-legal name label. An invitation alone grants no membership, role, platform standing, or public-pool access.
2. Only the exact invited Captain actor can accept or decline a live invitation. Acceptance creates an `ACTIVE` Store membership with version `1` and an immutable audit entry. Expiry is effective at the immutable deadline; decision and re-invitation reconcile unresolved expired invitations under the same Store/Captain lock, recording one actorless `EXPIRED` outcome. An expired decision returns a conflict after commit; exact historical decisions replay without changing their meaning.
3. One Captain actor may hold separate `ACTIVE` memberships at multiple distinct Stores without joining general platform dispatch (`captain_standing` need not be `APPROVED`).
4. Unsafe platform standing (`SUSPENDED` or `REVOKED` in `captain_standing`) cannot be bypassed through Store affiliation: inviting, accepting, or restoring a `SUSPENDED`/`REVOKED` Captain is rejected.
5. Canonical versioned lifecycle transitions (`SUSPENDED`, restore to `ACTIVE`, `REMOVED`, or Captain `LEFT`) enforce exact optimistic `expected_version`, exact actor checks (only the Captain may record `LEFT`), idempotent replay (`REPLAYED`), and conflict rejection (`23505`). `REMOVED` and `LEFT` cannot be silently restored without a fresh Store invitation and Captain acceptance.

## Requirements

- Add `services/dsh/database/schema/55_store_captain_membership.sql` with immutable invitation, outcome, and audit tables, versioned `store_captain_memberships`, and transactional `READ COMMITTED` commands (`invite_store_captain`, `decide_store_captain_invitation`, `settle_expired_store_captain_invitations`, `change_store_captain_membership`).
- Register the exact SHA-256 digest of `55_store_captain_membership.sql` in `services/dsh/backend/internal/ownerbootstrap/fresh_baseline.go`.
- Implement `services/dsh/backend/internal/storecaptain/` Go owner package with unit tests and isolated PostgreSQL 18.7 integration proof.

## Success Criteria

- `ownerbootstrap.BootstrapFresh` installs all 15 DSH baseline files cleanly in isolated PostgreSQL 18.7.
- All DSH Go unit and PostgreSQL 18.7 membership integration tests pass.
