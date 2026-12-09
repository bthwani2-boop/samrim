# Tasks: WLT Merchant Commission Receivables Baseline & Operator Readback

- [x] T001 Author `services/wlt/database/schema/60_merchant_commission_receivables.sql` with immutable tables, derived balance view, and advisory-locked owner functions
- [x] T002 Add OpenAPI contracts (`commission-receivables.yaml`, `wlt.openapi.yaml`, `identity.openapi.yaml`) and regenerate operations via `tools/dev/generate-openapi-operations.mjs`
- [x] T003 Derive PostgreSQL 18 catalog fingerprints from fresh disposable bootstrap and update `services/wlt/backend/internal/wallet/runtime_admission.go`
- [x] T004 Implement WLT Go readback & HTTP routes (`commission_receivables.go`, `http.go`, `serving.go`) + unit and PostgreSQL 18 concurrency integration tests
- [x] T005 Implement WLT TS SDK (`commission-receivables.ts`) and Operator Finance UI (`merchant-commission-receivables/page.tsx`) replacing `reason="not-enabled"`
- [x] T006 Run full verification (`pnpm run check:contracts`, Go tests, disposable Postgres 18 proof, Operator build/tests, boundaries, lint, Knip) and commit/push
