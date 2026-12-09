# Tasks

- [x] T001 Author `services/dsh/database/schema/96_fulfillment_custody_completion.sql` and register its exact SHA-256 digest in `services/dsh/backend/internal/ownerbootstrap/fresh_baseline.go`.
- [x] T002 Implement `services/dsh/backend/internal/fulfillment/fulfillment.go`, `fulfillment_test.go`, and `fulfillment_postgres_test.go`.
- [x] T003 Prove fresh isolated PostgreSQL 18.7 bootstrap + `TestFulfillmentCustodyAndCompletionRealPostgres` on Lenovo and run `go test ./...`.
- [x] T004 Commit, fast-forward push exact candidate, and record evidence on Issue #7.
