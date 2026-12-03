package wallet

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"io"
	"testing"
)

// Exercise database/sql row handling only; the disposable PostgreSQL owner
// integration independently verifies the actual views and HTTP boundaries.
type ownerRowFixture struct {
	values       []driver.Value
	queryErr     error
	iterationErr error
}

func (f ownerRowFixture) Connect(context.Context) (driver.Conn, error) { return f, nil }
func (f ownerRowFixture) Driver() driver.Driver                        { return f }
func (f ownerRowFixture) Open(string) (driver.Conn, error)             { return f, nil }
func (ownerRowFixture) Prepare(string) (driver.Stmt, error) {
	return nil, errors.New("unexpected prepare")
}
func (f ownerRowFixture) Begin() (driver.Tx, error) { return f, nil }
func (ownerRowFixture) Close() error                { return nil }
func (ownerRowFixture) Commit() error               { return nil }
func (ownerRowFixture) Rollback() error             { return nil }
func (f ownerRowFixture) QueryContext(context.Context, string, []driver.NamedValue) (driver.Rows, error) {
	if f.queryErr != nil {
		return nil, f.queryErr
	}
	return &ownerFixtureRows{values: f.values, iterationErr: f.iterationErr}, nil
}

type ownerFixtureRows struct {
	values       []driver.Value
	iterationErr error
}

func (*ownerFixtureRows) Columns() []string { return []string{"result"} }
func (*ownerFixtureRows) Close() error      { return nil }
func (r *ownerFixtureRows) Next(dest []driver.Value) error {
	if len(r.values) == 0 {
		if r.iterationErr != nil {
			return r.iterationErr
		}
		return io.EOF
	}
	dest[0], r.values = r.values[0], r.values[1:]
	return nil
}

func TestUniqueOwnerRowAdmission(t *testing.T) {
	readFailure := errors.New("owner row stream interrupted")
	for _, tc := range []struct {
		name      string
		fixture   ownerRowFixture
		wantError error
		reject    bool
	}{
		{name: "single", fixture: ownerRowFixture{values: []driver.Value{"confirmed"}}},
		{name: "absent", fixture: ownerRowFixture{}, wantError: sql.ErrNoRows, reject: true},
		{name: "duplicate identical", fixture: ownerRowFixture{values: []driver.Value{"confirmed", "confirmed"}}, reject: true},
		{name: "duplicate conflicting", fixture: ownerRowFixture{values: []driver.Value{"confirmed", "different"}}, reject: true},
		{name: "query failed", fixture: ownerRowFixture{queryErr: readFailure}, wantError: readFailure, reject: true},
		{name: "first row interrupted", fixture: ownerRowFixture{iterationErr: readFailure}, wantError: readFailure, reject: true},
		{name: "tail interrupted", fixture: ownerRowFixture{values: []driver.Value{"confirmed"}, iterationErr: readFailure}, wantError: readFailure, reject: true},
		{name: "scan failed", fixture: ownerRowFixture{values: []driver.Value{nil}}, reject: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			db := sql.OpenDB(tc.fixture)
			defer db.Close()
			tx, err := db.BeginTx(t.Context(), nil)
			if err != nil {
				t.Fatal(err)
			}
			defer tx.Rollback()
			// The replaced native QueryRow path silently returns the first
			// valid row even when a second contradictory result exists.
			if len(tc.fixture.values) == 2 {
				var old string
				if err := tx.QueryRowContext(t.Context(), "fixture").Scan(&old); err != nil || old != "confirmed" {
					t.Fatalf("old path did not reproduce first-row admission: %q, %v", old, err)
				}
			}
			var result string
			err = scanUniqueOwnerRow(t.Context(), tx, "fixture", nil, &result)
			if (err != nil) != tc.reject || (tc.wantError != nil && !errors.Is(err, tc.wantError)) {
				t.Fatalf("unexpected singleton admission: %q, %v", result, err)
			}
			if err == nil && result != "confirmed" {
				t.Fatalf("wrong admitted row: %q", result)
			}
		})
	}
}
