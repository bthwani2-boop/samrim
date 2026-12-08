# Feature Specification: DSH Store-Captain Handoff, Final-Mile Delivery, and Customer Pickup Baseline

**Status**: Development, issue [#7](https://github.com/bthwani2-boop/bthwani-work-tracking/issues/7)

**Authority**: [Fulfillment — STORE_CAPTAIN_HANDOFF, FINAL_MILE_DELIVERY, CUSTOMER_PICKUP](../../governance/fulfillment.md#store_captain_handoff--one-store-to-captain-custody-transfer), [Architecture](../../governance/architecture.md), and [Safety](../../governance/safety.md).

## User Scenarios & Testing

1. **STORE_CAPTAIN_HANDOFF**: For a `READY_FOR_DISPATCH` `BTHWANI_CAPTAIN` Order with an active delivery assignment, the owning Store confirms handoff first (`CONFIRM_STORE_HANDOFF`), binding Store, Order, assignment, and assigned Captain. Only after Store confirmation can the exact assigned Captain complete custody pickup (`COMPLETE_CAPTAIN_PICKUP`) with an Order/assignment-bound proof digest. Pickup before Store confirmation, wrong Store, wrong Captain, or stale/released assignment are rejected.
2. **Post-custody immutability**: Once Captain pickup custody is committed, ordinary pre-custody assignment release (`release_delivery_assignment`) is forbidden until lawful custody recovery.
3. **FINAL_MILE_DELIVERY**: Only after committed Captain custody can the exact custody-holding Captain record one terminal outcome (`DELIVERED` or `FAILED_RETURNED_TO_STORE`) with an Order/assignment-bound proof digest. Delivery before custody, wrong Captain, duplicate terminal outcome, or conflicting replay are rejected. Operational proof remains strictly distinct from WLT financial collection.
4. **CUSTOMER_PICKUP**: For a `READY_FOR_PICKUP` `CUSTOMER_PICKUP` Order, the owning Store releases the Order once to the exact purchasing Customer with a unique Store/Order-bound proof digest (`COMPLETE_CUSTOMER_PICKUP`). Non-`CUSTOMER_PICKUP` Orders, non-ready Orders, wrong Store, wrong Customer, reused proof digest across Orders, and duplicate releases are rejected.

## Requirements

- Add `services/dsh/database/schema/96_fulfillment_custody_completion.sql` with immutable tables (`store_handoff_confirmations`, `captain_pickup_completions`, `order_delivery_outcomes`, `order_customer_pickups`) and transactional `READ COMMITTED` commands (`confirm_store_handoff`, `complete_captain_pickup`, `record_delivery_outcome`, `complete_customer_pickup`), plus a post-custody guard trigger on `delivery_assignment_releases`.
- Register the exact SHA-256 digest of `96_fulfillment_custody_completion.sql` in `services/dsh/backend/internal/ownerbootstrap/fresh_baseline.go`.
- Implement `services/dsh/backend/internal/fulfillment/` Go owner package with unit tests and isolated PostgreSQL 18.7 integration proof covering all handoff, post-custody release lock, final-mile delivery/return, and Customer pickup invariants.

## Success Criteria

- `ownerbootstrap.BootstrapFresh` installs all 14 DSH baseline files cleanly in isolated PostgreSQL 18.7.
- All DSH Go unit and PostgreSQL 18.7 fulfillment integration tests pass, plus workspace checks.
