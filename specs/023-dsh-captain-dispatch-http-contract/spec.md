# Feature Specification: DSH Captain Dispatch HTTP Contract, Owner Handler, and Client SDK

**Status**: Development, issue [#2](https://github.com/bthwani2-boop/bthwani-work-tracking/issues/2)

**Authority**: [Fulfillment — CAPTAIN_DISPATCH](../../governance/fulfillment.md#captain_dispatch--platform-captain-standing-offers-and-assignment), [Architecture](../../governance/architecture.md), and [Platform](../../governance/platform.md).

## User Scenarios & Testing

1. An authenticated Captain calls `GET /v1/captains/me/dispatch-offers` (native bearer or Identity `BrowserOwnerGrant`) and receives only their own unexpired open offers with `coarseDeliveryArea` (never full Customer address or coordinates).
2. An authenticated Captain calls `POST /v1/captains/me/dispatch-offers/{offerID}/accept` with `{ assignmentId, operationId }` and receives `200` with `{ actorId, offerId, assignmentId, state: "ASSIGNED" | "REPLAYED" }`. Competing acceptance, already-resolved offer, or conflicting payload returns `409 DISPATCH_CONFLICT`; wrong Captain returns `403 FORBIDDEN`; expired or ineligible standing returns `409 DISPATCH_CONFLICT` or `403 FORBIDDEN`.
3. An authenticated Captain calls `POST /v1/captains/me/dispatch-offers/{offerID}/decline` with `{ operationId }` and receives `200` with `{ actorId, offerId, state: "DECLINED" | "REPLAYED" }`.
4. Non-Captain roles, unauthenticated callers, invalid offer IDs, unknown JSON keys, and wrong methods are rejected fail-closed (`400`/`401`/`403`/`405`).

## Requirements

- Define `listCurrentCaptainDispatchOffers`, `acceptCurrentCaptainDispatchOffer`, and `declineCurrentCaptainDispatchOffer` in `services/dsh/contracts/openapi/paths/captain-dispatch.yaml` and `dsh.openapi.yaml`.
- Admit all three operations for `captain` / destination `dsh` in `services/identity/contracts/openapi/identity.openapi.yaml` and `tools/dev/generate-openapi-operations.mjs`; regenerate Go/TS operation tables.
- Implement `services/dsh/backend/internal/dispatch/http.go` and `http_test.go` using strict `jsonwire` framing and `identityaccess` Captain verification.
- Implement `services/dsh/clients/captain-dispatch.ts` and `captain-dispatch.test.mjs`, wire into `private-owner-request.ts` and `index.ts`.
