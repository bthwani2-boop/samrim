# Tasks: WLT Store Commission Remittance Command

- [x] T001 Update `60_merchant_commission_receivables.sql` (`SECURITY DEFINER` + `GRANT EXECUTE TO bthwani_wlt_runtime`) and derive fresh Postgres 18 fingerprint in `runtime_admission.go`
- [x] T002 Add OpenAPI `POST /v1/operators/stores/{storeID}/commission-receivables/remittances` and regenerate operations
- [x] T003 Implement WLT Go `recordStoreCommissionRemittance` command + HTTP handler + unit tests
- [x] T004 Implement WLT TS SDK `recordRemittance` + unit tests + Operator Finance remittance form UI
- [x] T005 Run full verification (`check:contracts`, Go tests, WLT/Operator typecheck/build/tests, boundaries, Knip, Biome) and push
