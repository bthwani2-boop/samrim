# Implementation Plan: DSH Captain Dispatch HTTP Contract, Owner Handler, and Client SDK

- **Contracts**: `services/dsh/contracts/openapi/paths/captain-dispatch.yaml`, `dsh.openapi.yaml`, `identity.openapi.yaml`, `tools/dev/generate-openapi-operations.mjs` + regenerated Go/TS outputs.
- **DSH Owner HTTP**: `services/dsh/backend/internal/dispatch/http.go` + `http_test.go`.
- **DSH Client SDK**: `services/dsh/clients/captain-dispatch.ts` + `captain-dispatch.test.mjs`, `private-owner-request.ts`, `index.ts`.
- **Verification**: `pnpm run check:contracts`, Go tests (`identity`, `dsh`), Node client tests, and full `pnpm run check`.
