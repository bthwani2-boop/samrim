# Tasks

- [x] T001 Author `services/wlt/database/schema/50_captain_cod_coverage.sql` with immutable hold/release/collection tables, derived coverage/readback views, transactional commands, and Captain reversal-guard update.
- [x] T002 Add isolated PostgreSQL integration suite `services/wlt/backend/cmd/wlt/cod_coverage_integration_test.go` and wire `50_captain_cod_coverage.sql` into `wallet_integration_test.go` and `services/wlt/backend/README.md`.
- [x] T003 Bootstrap fresh isolated PostgreSQL 18 on Lenovo, rederive exact catalog fingerprints in `services/wlt/backend/internal/wallet/runtime_admission.go`, and prove `TestWalletOwnerPostgresAndIdentity/captain_COD_coverage` + `WLT_RUNTIME_CATALOG_ADMISSION_PASS` PASS.
- [x] T004 Verify `go test ./...`, `pnpm run check`, and deliver via exact-candidate commit and fast-forward push.
