package session

import (
	"bytes"
	"context"
	"database/sql"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

// Prove the current-session logout actually waits on the exact fixture's
// database transaction, then refuses the now-expired credential without
// changing its row. Query text is not a concurrency invariant.
func verifyExpiredLogoutLockWait(
	t *testing.T, ctx context.Context, db, independent *sql.DB, reader *PostgresReader,
	schema string, exec func(string, ...any), issue func(string, string) (string, [32]byte),
) {
	t.Helper()
	const actor = "identity-expiring-logout"
	actors, roles, sessions := schema+".actors", schema+".actor_roles", schema+".auth_sessions"
	exec("INSERT INTO "+actors+"(id,status) VALUES($1,'ACTIVE')", actor)
	exec("INSERT INTO "+roles+"(actor_id,role,status) VALUES($1,'customer','ACTIVE')", actor)
	token, digest := issue(actor, "customer")
	server := httptest.NewServer(NewHandler(NewVerifier(reader)))
	defer server.Close()

	exec("UPDATE "+sessions+" SET expires_at=clock_timestamp()+interval '2200 milliseconds' WHERE token_digest=$1", digest[:])
	lockTx, err := independent.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer lockTx.Rollback()
	var lockedDigest []byte
	var blocker int
	if err = lockTx.QueryRowContext(ctx,
		"SELECT token_digest,pg_backend_pid() FROM "+sessions+" WHERE token_digest=$1 FOR UPDATE", digest[:],
	).Scan(&lockedDigest, &blocker); err != nil || !bytes.Equal(lockedDigest, digest[:]) || blocker <= 0 {
		t.Fatalf("cannot establish expiry lock: %v", err)
	}
	type result struct {
		status int
		err    error
	}
	outcome := make(chan result, 1)
	go func() {
		req, e := http.NewRequestWithContext(ctx, http.MethodDelete, server.URL+"/v1/sessions/current", nil)
		if e != nil {
			outcome <- result{err: e}
			return
		}
		req.Header.Set("Authorization", "Bearer "+token)
		response, e := server.Client().Do(req)
		if e != nil {
			outcome <- result{err: e}
			return
		}
		defer response.Body.Close()
		outcome <- result{status: response.StatusCode}
	}()

	// Require a real waiter blocked by this exact backend while the
	// committed credential remains valid. An unrelated lock cannot satisfy it.
	observed := false
	deadline := time.Now().Add(1100 * time.Millisecond)
	for time.Now().Before(deadline) {
		var waiting bool
		err = db.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM pg_catalog.pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND $1=ANY(pg_blocking_pids(pid))) AND EXISTS(SELECT 1 FROM "+sessions+" WHERE token_digest=$2 AND revoked_at IS NULL AND expires_at>clock_timestamp())", blocker, digest[:]).Scan(&waiting)
		if err != nil {
			t.Fatal("cannot observe exact lock wait:", err)
		}
		if waiting {
			observed = true
			break
		}
		select {
		case got := <-outcome:
			t.Fatalf("logout returned before lock release: status=%d err=%v", got.status, got.err)
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		case <-time.After(20 * time.Millisecond):
		}
	}
	if !observed {
		t.Fatal("INVALIDATED: logout was not observed waiting on the exact current session before expiry")
	}
	expired := false
	deadline = time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if err = db.QueryRowContext(ctx, "SELECT clock_timestamp()>=expires_at FROM "+sessions+" WHERE token_digest=$1", digest[:]).Scan(&expired); err != nil {
			t.Fatal("cannot check owner clock:", err)
		}
		if expired {
			break
		}
		select {
		case got := <-outcome:
			t.Fatalf("logout returned while the session remained locked: status=%d err=%v", got.status, got.err)
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		case <-time.After(20 * time.Millisecond):
		}
	}
	if !expired {
		t.Fatal("INVALIDATED: source bearer did not expire while logout waited")
	}
	if err = lockTx.Commit(); err != nil {
		t.Fatal("failed to release exact session lock:", err)
	}
	select {
	case got := <-outcome:
		if got.err != nil || got.status != http.StatusUnauthorized {
			t.Fatalf("expired bearer authorized after lock wait: status=%d err=%v", got.status, got.err)
		}
	case <-ctx.Done():
		t.Fatal("logout did not return after the competing lock was released")
	}
	var unrevoked, stillExpired bool
	if err = independent.QueryRowContext(ctx, "SELECT revoked_at IS NULL,clock_timestamp()>=expires_at FROM "+sessions+" WHERE token_digest=$1", digest[:]).Scan(&unrevoked, &stillExpired); err != nil || !unrevoked || !stillExpired {
		t.Fatalf("expired logout modified durable state: unrevoked=%t expired=%t err=%v", unrevoked, stillExpired, err)
	}
	if _, err = reader.Lookup(ctx, digest); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("expired bearer remained authenticated: %v", err)
	}
}
