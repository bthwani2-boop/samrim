package captainstanding

import (
	"bytes"
	"database/sql"
	"errors"
	"go/ast"
	"go/format"
	"go/parser"
	"go/token"
	"strings"
	"testing"

	_ "github.com/lib/pq"
)

func TestCaptainStandingPostgresRejectsProtectedOrMalformedOwnerSchemas(t *testing.T) {
	db, err := sql.Open("postgres", "postgres://localhost/no-connect?sslmode=disable")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	constructors := map[string]func(*sql.DB, string) error{
		"standing": func(db *sql.DB, schema string) error { _, err := NewPostgresRepository(db, schema); return err },
		"interest": func(db *sql.DB, schema string) error { _, err := NewPostgresInterestRepository(db, schema); return err },
	}
	for name, construct := range constructors {
		t.Run(name, func(t *testing.T) {
			for _, schema := range []string{"dsh_test_captain_agent02", "dsh_test_" + strings.Repeat("a", 54)} {
				if err := construct(db, schema); err != nil {
					t.Fatalf("isolated schema rejected: %v", err)
				}
			}
			for _, schema := range []string{"", "public", "dsh", "dsh_test_", "identity_test_agent02", "dsh_test_a;DROP SCHEMA public", "dsh_test_a\"x", "dsh_test_a.b", "dsh_test_A", "dsh_test_" + strings.Repeat("a", 55)} {
				if err := construct(db, schema); !errors.Is(err, ErrInvalidChange) {
					t.Errorf("schema %q: expected explicit rejection, got %v", schema, err)
				}
			}
			if err := construct(nil, "dsh_test_captain_agent02"); !errors.Is(err, ErrInvalidChange) {
				t.Fatalf("nil database admitted: %v", err)
			}
		})
	}
}

func TestCaptainStandingRepositoryUsesStaticOwnerSQL(t *testing.T) {
	for _, name := range []string{"postgres.go", "interest_postgres.go"} {
		t.Run(name, func(t *testing.T) {
			file, err := parser.ParseFile(token.NewFileSet(), name, nil, 0)
			if err != nil {
				t.Fatal(err)
			}
			count := 0
			ast.Inspect(file, func(node ast.Node) bool {
				call, ok := node.(*ast.CallExpr)
				if !ok {
					return true
				}
				method, ok := call.Fun.(*ast.SelectorExpr)
				if !ok {
					return true
				}
				switch method.Sel.Name {
				case "QueryRowContext", "QueryContext", "ExecContext":
					count++
					if len(call.Args) < 2 {
						t.Fatal("missing SQL argument")
					}
					{
						var query bytes.Buffer
						if err := format.Node(&query, token.NewFileSet(), call.Args[1]); err != nil {
							t.Fatal(err)
						}
						// The only inserted identifier is the quoted, constructor-validated owner schema.
						expr, ok := call.Args[1].(*ast.BinaryExpr)
						if !ok || expr.Op != token.ADD {
							t.Fatal("expected schema-qualified owner query")
						}
						left, ok := expr.X.(*ast.BinaryExpr)
						if !ok || left.Op != token.ADD {
							t.Fatal("expected fixed SQL prefix and quoted schema")
						}
						prefix, p := left.X.(*ast.BasicLit)
						suffix, s := expr.Y.(*ast.BasicLit)
						var quoted bytes.Buffer
						if !p || !s || prefix.Kind != token.STRING || suffix.Kind != token.STRING ||
							!strings.Contains(suffix.Value, ".captain_") ||
							format.Node(&quoted, token.NewFileSet(), left.Y) != nil ||
							quoted.String() != "pq.QuoteIdentifier(r.schema)" {
							t.Errorf("invalid owner SQL: %s", query.String())
						}
					}
				}
				return true
			})
			if count == 0 {
				t.Fatal("no owner SQL calls inspected")
			}
		})
	}
}
