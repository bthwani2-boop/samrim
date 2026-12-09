# Tasks

- [x] T001 Add `getCurrentCaptainCodCoverage` and `getCurrentCaptainCodHold` to WLT OpenAPI, Identity OpenAPI, and `tools/dev/generate-openapi-operations.mjs`; regenerate Go/TS operation tables and update generator/Identity tests.
- [x] T002 Implement `services/wlt/backend/internal/wallet/cod_coverage_readback.go`, mount both routes in `request_admission.go`, `http.go`, and `serving.go`, and add Go unit, HTTP, browser-transport, TLS-grant, and PostgreSQL 18 integration tests.
- [x] T003 Implement `services/wlt/clients/cod-coverage-readback.ts`, wire native/browser readers in `wallet-read.ts` and `index.ts`, and update WLT client tests.
- [x] T004 Wire Captain COD coverage readback into `apps/captain/src/features/wallet/` (`wallet-native-readers.ts`, `wallet-transport.web.ts`, `wallet-access.ts`, `wallet-screen.tsx`) and update Captain wallet tests.
- [x] T005 Run Go tests, isolated PostgreSQL 18 integration proof, and full `pnpm run check`; commit and fast-forward push exact candidate.
