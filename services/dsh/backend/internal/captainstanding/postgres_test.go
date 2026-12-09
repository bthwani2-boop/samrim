package captainstanding

import (
	"database/sql"
	"errors"
	"go/ast"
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
	for name, want := range map[string]int{"postgres.go": 10, "interest_postgres.go": 3} {
		t.Run(name, func(t *testing.T) {
			file, err := parser.ParseFile(token.NewFileSet(), name, nil, 0)
			if err != nil {
				t.Fatal(err)
			}
			count := 0
			for _, declaration := range file.Decls {
				fn, ok := declaration.(*ast.FuncDecl)
				if !ok || fn.Body == nil {
					continue
				}
				bound := false
				ast.Inspect(fn.Body, func(node ast.Node) bool {
					call, ok := node.(*ast.CallExpr)
					if !ok {
						return true
					}
					method, ok := call.Fun.(*ast.SelectorExpr)
					if !ok {
						return true
					}
					receiver, isIdent := method.X.(*ast.Ident)
					if method.Sel.Name == "BeginTransaction" && isIdent && receiver.Name == "ownerschema" {
						bound = true
					}
					switch method.Sel.Name {
					case "QueryRowContext", "QueryContext", "ExecContext":
						count++
						if !bound || !isIdent || receiver.Name != "tx" || len(call.Args) < 2 {
							t.Fatalf("%s: SQL must use the admitted owner transaction", fn.Name.Name)
						}
						literal, ok := call.Args[1].(*ast.BasicLit)
						if !ok || literal.Kind != token.STRING || !strings.Contains(literal.Value, "captain_") {
							t.Fatalf("%s: SQL statement is not a complete static owner statement", fn.Name.Name)
						}
					}
					return true
				})
			}
			if count != want {
				t.Fatalf("inspected %d owner SQL calls; expected %d", count, want)
			}
		})
	}
}
