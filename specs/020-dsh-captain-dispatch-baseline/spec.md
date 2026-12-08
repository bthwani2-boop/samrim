# Feature Specification: DSH Atomic Captain Dispatch Offers and Assignment Baseline

**Status**: Development, issue [#2](https://github.com/bthwani2-boop/bthwani-work-tracking/issues/2)

**Authority**: [Fulfillment — CAPTAIN_DISPATCH](../../governance/fulfillment.md#captain_dispatch--platform-captain-standing-offers-and-assignment), [Architecture](../../governance/architecture.md), and [Safety](../../governance/safety.md).

## User Scenarios & Testing

1. Only a `BTHWANI_CAPTAIN` Order that has reached `READY_FOR_DISPATCH` can receive platform dispatch offers. `PARTNER_CAPTAIN`, `CUSTOMER_PICKUP`, and non-ready Orders are rejected.
2. Only Captains with current `APPROVED` DSH standing can receive or accept dispatch offers. `PENDING`, `SUSPENDED`, or `REVOKED` Captains are rejected both at offer issuance and if standing changes before acceptance.
3. Pre-acceptance offers expose only the coarse service-city delivery area (`coarse_delivery_area`), never full Customer address or coordinates.
4. Under concurrent acceptance by multiple offered Captains for the same Order, exactly one acceptance commits (`ASSIGNED`), establishing the sole active assignment and atomically superseding all other open offers (`SUPERSEDED`).
5. Under concurrent acceptance by the same Captain for two distinct Orders, at most one active assignment commits.
6. Declining an offer records a durable `DECLINED` outcome; expired offers cannot be accepted; exact replay returns `REPLAYED`; conflicting payloads are rejected (`23505`).
7. Releasing an active assignment before custody records an immutable release row, freeing both the Order for re-dispatch and the Captain for new assignments.

## Requirements

- Add `services/dsh/database/schema/95_fulfillment_dispatch.sql` with immutable tables (`dispatch_offers`, `dispatch_offer_outcomes`, `delivery_assignments`, `delivery_assignment_releases`), derived views (`active_delivery_assignments`, `open_dispatch_offers`), and transactional `READ COMMITTED` commands serialized in deadlock-free `order` → `captain` advisory lock order.
- Register the exact SHA-256 digest of `95_fulfillment_dispatch.sql` in `services/dsh/backend/internal/ownerbootstrap/fresh_baseline.go`.
- Implement `services/dsh/backend/internal/dispatch/` Go owner client/types with unit tests and isolated PostgreSQL 18 integration proof covering all concurrency, standing revocation, expiry, replay, conflict, and release invariants.

## Success Criteria

- `ownerbootstrap.BootstrapFresh` installs the full DSH baseline including `95_fulfillment_dispatch.sql` cleanly in isolated PostgreSQL 18.
- All DSH Go unit and PostgreSQL 18 dispatch integration tests pass, plus full `pnpm run check`.
