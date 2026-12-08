# Tasks

- [x] T001 Author `services/dsh/database/schema/95_fulfillment_dispatch.sql` and register its exact SHA-256 digest in `services/dsh/backend/internal/ownerbootstrap/fresh_baseline.go`.
- [x] T002 Implement `services/dsh/backend/internal/dispatch/dispatch.go`, `dispatch_test.go`, and `dispatch_postgres_test.go`.
- [x] T003 Prove fresh isolated PostgreSQL 18.7 bootstrap + `TestCaptainDispatchRealPostgres` on Lenovo and run `go test ./...` + `pnpm run check`.
- [x] T004 Commit, fast-forward push exact candidate, and record evidence on Issue #2.
