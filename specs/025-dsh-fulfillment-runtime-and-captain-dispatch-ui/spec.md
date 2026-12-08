# Feature Specification: DSH Fulfillment Runtime Mounting & Captain Live Dispatch UI

**Feature Branch**: `codex/operational-readiness`
**Created**: 2026-12-08
**Status**: Active Implementation
**Issues**: [#2](https://github.com/bthwani2-boop/bthwani-work-tracking/issues/2), [#6](https://github.com/bthwani2-boop/bthwani-work-tracking/issues/6), [#7](https://github.com/bthwani2-boop/bthwani-work-tracking/issues/7)

## Objective
1. Mount `dispatch`, `fulfillment`, and `storecaptain` HTTP handlers into the live DSH server (`services/dsh/backend/cmd/dsh`) behind canonical `identityaccess` bearer and browser-grant verification and CORS admission.
2. Add browser-grant Captain dispatch client support (`createBrowserCaptainDispatch`) in `@bthwani/dsh`.
3. Replace the placeholder "awaiting activation" card in `apps/captain/src/features/dispatch/captain-home-screen.tsx` with real owner-backed Captain dispatch offer listing, accept, and decline bound to `createCaptainAccessLifetime`.
