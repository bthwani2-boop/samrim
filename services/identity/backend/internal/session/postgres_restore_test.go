package session

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"testing"
)

// Run only against the two disposable databases created by the owner CI stage.
func verifyIdentityRestore(t *testing.T, ctx context.Context, source, schema, revoked, restricted, active string) {
	t.Helper()
	const sourceDB = identityReadbackDatabase
	const targetDB = identityRestoreDatabase
	password := os.Getenv("BTHWANI_CI_DISPOSABLE_PASSWORD")
	if !regexp.MustCompile("^[a-f0-9]{64}$").MatchString(password) {
		t.Fatal("Identity restore requires a valid ephemeral CI credential")
	}
	prefix := "postgres://" + identityReadbackRole + ":" + password + "@127.0.0.1:5432/"
	const suffix = "?sslmode=disable"
	if source != prefix+sourceDB+suffix || !IsIsolatedTestSchema(schema) {
		t.Fatal("Identity restore requires the isolated CI source and schema")
	}
	db, err := sql.Open("postgres", prefix+targetDB+suffix)
	if err != nil {
		t.Fatal("restore target unavailable")
	}
	defer db.Close()
	var admitted bool
	err = db.QueryRowContext(ctx, "SELECT current_database()=$1 AND current_user=$2 AND session_user=current_user AND EXISTS (SELECT 1 FROM pg_catalog.pg_database WHERE datname=current_database() AND pg_get_userbyid(datdba)=current_user) AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname=$3)", targetDB, identityReadbackRole, schema).Scan(&admitted)
	if err != nil || !admitted {
		t.Fatal("restore target is not an empty disposable namespace")
	}
	archive := filepath.Join(t.TempDir(), "identity-owner.dump")
	run := func(binary string, args ...string) {
		t.Helper()
		connection := []string{"--host=127.0.0.1", "--port=5432", "--username=" + identityReadbackRole, "--no-password"}
		command := exec.CommandContext(ctx, binary, append(connection, args...)...)
		command.Env = []string{"PATH=" + os.Getenv("PATH"), "PGPASSWORD=" + password, "PGSSLMODE=disable", "LC_ALL=C"}
		if err := command.Run(); err != nil {
			t.Fatalf("%s failed: %v", binary, err)
		}
	}
	run("pg_dump", "--format=custom", "--no-owner", "--dbname="+sourceDB, "--schema="+schema, "--file="+archive)
	run("pg_restore", "--no-owner", "--exit-on-error", "--single-transaction", "--dbname="+targetDB, archive)

	reader, err := NewPostgresReader(db, schema)
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(NewHandler(NewVerifier(reader)))
	defer server.Close()
	for _, check := range []struct {
		path, token, actor, permission string
		want                           int
	}{
		{"/v1/sessions/current", revoked, "", "", http.StatusUnauthorized},
		{"/v1/sessions/current", restricted, "identity-operator-a", "", http.StatusOK},
		{"/v1/operators/me/permissions/operations", restricted, "", "", http.StatusForbidden},
		{"/v1/operators/me/permissions/operations", active, "", "", http.StatusForbidden},
		{"/v1/operators/me/permissions/marketing", active, "identity-operator-b", "marketing", http.StatusOK},
	} {
		request, err := http.NewRequestWithContext(ctx, http.MethodGet, server.URL+check.path, nil)
		if err != nil {
			t.Fatal(err)
		}
		request.Header.Set("Authorization", "Bearer "+check.token)
		response, err := server.Client().Do(request)
		if err != nil {
			t.Fatal(err)
		}
		var body struct {
			ActorID    string `json:"actorId"`
			Permission string `json:"permission"`
		}
		decodeErr := json.NewDecoder(response.Body).Decode(&body)
		response.Body.Close()
		if response.StatusCode != check.want || response.Header.Get("Cache-Control") != "no-store" ||
			decodeErr != nil || body.ActorID != check.actor || body.Permission != check.permission {
			t.Fatalf("restored Identity authorization drifted for %s status=%d want=%d", check.path, response.StatusCode, check.want)
		}
	}
}
