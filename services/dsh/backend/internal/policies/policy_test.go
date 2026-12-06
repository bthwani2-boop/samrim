package policies

import (
	"database/sql"
	"errors"
	"testing"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/storeaccess"
)

func TestPostgresPolicySourceRejectsMissingDBAndUntrustedSchema(t *testing.T) {
	if _, err := NewPostgresPolicySource(nil, "dsh_test_foo"); !errors.Is(err, storeaccess.ErrInvalidChange) {
		t.Fatalf("nil policy database: %v", err)
	}
	var db *sql.DB = &sql.DB{}
	if _, err := NewPostgresPolicySource(db, "dsh; DROP TABLE stores"); !errors.Is(err, storeaccess.ErrInvalidChange) {
		t.Fatalf("untrusted policy schema: %v", err)
	}
	if _, err := NewPostgresPolicySource(db, "dsh_availability"); !errors.Is(err, storeaccess.ErrInvalidChange) {
		t.Fatalf("non-owner policy schema admitted: %v", err)
	}
	if _, err := NewPostgresPolicySource(db, "dsh_test_availability"); err != nil {
		t.Fatalf("valid policy schema: %v", err)
	}
}
