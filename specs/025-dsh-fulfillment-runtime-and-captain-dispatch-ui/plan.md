# Implementation Plan: DSH Fulfillment Runtime Mounting & Captain Live Dispatch UI

1. Add `services/dsh/backend/cmd/dsh/fulfillment_routes.go` with canonical `identityaccess` `roleAccessVerifier` and mount dispatch, fulfillment, and store-captain handlers in `owner_routes.go`.
2. Add `services/dsh/backend/cmd/dsh/fulfillment_routes_test.go` covering HTTP mounting, role enforcement, and CORS admission.
3. Add `createBrowserCaptainDispatch` to `services/dsh/clients/captain-dispatch.ts` and export from `services/dsh/clients/index.ts`.
4. Implement `apps/captain/src/features/dispatch/{dispatch-access.ts,dispatch-access.test.mjs,dispatch-native-readers.ts,dispatch-transport.ts,dispatch-transport.web.ts}` and wire `captain-home-screen.tsx`.
5. Verify Go tests, Captain app tests, full `pnpm run check`, and real isolated PostgreSQL 18.7 joined HTTP proof on Lenovo; commit and push.
