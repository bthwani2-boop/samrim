# Feature Specification: DSH Order Fulfillment Custody/Completion & Store-Captain Membership HTTP Contracts

**Feature Branch**: `codex/operational-readiness`
**Created**: 2026-12-08
**Status**: Active Implementation
**Issues**: [#7](https://github.com/bthwani2-boop/bthwani-work-tracking/issues/7) (`STORE_CAPTAIN_HANDOFF`, `FINAL_MILE_DELIVERY`, `CUSTOMER_PICKUP`), [#6](https://github.com/bthwani2-boop/bthwani-work-tracking/issues/6) (`STORE_CAPTAIN_MEMBERSHIP`)

## Objective
Expose DSH's canonical SQL baselines `96_fulfillment_custody_completion.sql` and `55_store_captain_membership.sql` over strict, role-separated OpenAPI 3.1 HTTP contracts, Identity browser-owner grants, Go HTTP handlers, and `@bthwani/dsh` TypeScript SDK clients.

## Requirements
1. **Fulfillment Custody & Completion (`order-fulfillment.yaml`)**:
   - `POST /v1/stores/{storeID}/orders/{orderID}/handoff-confirmations` (`confirmMerchantStoreOrderHandoff`, `merchant` role): confirms Store-side handoff for an assigned delivery with `assignmentId`, `operationId`, and `itemCount` (`1..10000`).
   - `POST /v1/captains/me/assignments/{assignmentID}/pickup` (`completeCurrentCaptainOrderPickup`, `captain` role): completes Captain pickup with `operationId` and 64-hex `proofDigest`.
   - `POST /v1/captains/me/assignments/{assignmentID}/delivery-outcome` (`recordCurrentCaptainDeliveryOutcome`, `captain` role): records `DELIVERED` or `FAILED_RETURNED_TO_STORE` with `operationId`, `proofDigest`, and `notes`.
   - `POST /v1/stores/{storeID}/orders/{orderID}/customer-pickup` (`completeMerchantStoreCustomerPickup`, `merchant` role): completes Customer in-store pickup with `customerActorId`, `operationId`, and `proofDigest`.
2. **Store-Affiliated Captain Membership (`store-captain-membership.yaml`)**:
   - `POST /v1/stores/{storeID}/captain-invitations` (`inviteMerchantStoreCaptain`, `merchant` role): invites a Captain to affiliate with a Store.
   - `GET /v1/captains/me/store-invitations` (`listCurrentCaptainStoreInvitations`, `captain` role): lists open unexpired invitations for the verified Captain.
   - `POST /v1/captains/me/store-invitations/{invitationID}/accept` (`acceptCurrentCaptainStoreInvitation`, `captain` role): accepts an open invitation.
   - `POST /v1/captains/me/store-invitations/{invitationID}/decline` (`declineCurrentCaptainStoreInvitation`, `captain` role): declines an open invitation.
   - `GET /v1/captains/me/store-memberships` (`listCurrentCaptainStoreMemberships`, `captain` role): lists active Store memberships for the verified Captain.
   - `POST /v1/captains/me/store-memberships/{storeID}/leave` (`leaveCurrentCaptainStoreMembership`, `captain` role): lets a Captain leave their own Store membership with optimistic version check.
   - `PATCH /v1/stores/{storeID}/captain-memberships/{captainActorId}` (`changeMerchantStoreCaptainMembership`, `merchant` role): lets an authorized Merchant suspend, restore (`ACTIVE`), or remove a Store-affiliated Captain with optimistic version check.
3. **Security & Isolation**:
   - All 11 endpoints require `OpaqueSession` or `BrowserOwnerGrant` and emit `Cache-Control: no-store`.
   - Strict method enforcement (`405` + `Allow`), unknown-field rejection (`400`), SQL `42501` -> `403 FORBIDDEN`, SQL `23505`/`23514` -> `409 FULFILLMENT_CONFLICT` / `MEMBERSHIP_CONFLICT`.
   - Zero `client`/`partner`/`partners` aliases; strictly `Customer`, `Merchant`, `Captain`, `Operator`, and `Store`.
