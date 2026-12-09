# Tasks: DSH Fulfillment & Store-Captain Membership HTTP Contracts

- [x] T001 Author `order-fulfillment.yaml` and `store-captain-membership.yaml` OpenAPI 3.1 path definitions
- [x] T002 Wire paths into `dsh.openapi.yaml`, `identity.openapi.yaml`, and `generate-openapi-operations.mjs`; regenerate operation tables
- [x] T003 Add `ListOpenInvitationsForCaptain` to `storecaptain/membership.go` and implement `fulfillment/http.go` + `storecaptain/http.go` with unit tests
- [x] T004 Implement `@bthwani/dsh` SDK modules `order-fulfillment.ts` and `store-captain-membership.ts` with tests and `private-owner-request.ts` / `index.ts` exports
- [x] T005 Verify Identity/DSH Go tests, DSH client tests, and full `pnpm run check`; commit and fast-forward push
