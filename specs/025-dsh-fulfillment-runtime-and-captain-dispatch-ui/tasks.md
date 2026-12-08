# Tasks: DSH Fulfillment Runtime Mounting & Captain Live Dispatch UI

- [x] T001 Mount dispatch, fulfillment, and storecaptain handlers in `cmd/dsh/fulfillment_routes.go` and `owner_routes.go`
- [x] T002 Add `cmd/dsh/fulfillment_routes_test.go` verifying mounted routes and role boundaries
- [x] T003 Add `createBrowserCaptainDispatch` in `services/dsh/clients/captain-dispatch.ts` and export in `index.ts`
- [x] T004 Implement Captain dispatch access/transport modules and wire live offers UI in `captain-home-screen.tsx`
- [x] T005 Verify Go tests, Captain app tests, `pnpm run check`, and isolated PostgreSQL 18.7 joined HTTP proof; commit and push
