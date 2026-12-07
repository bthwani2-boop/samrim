package session

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

type captainStandingFixture struct {
	actor    string
	token    string
	approved bool
	ownerDB  *sql.DB
}

func (f *captainStandingFixture) Approved(ctx context.Context, bearer, actorID string) error {
	if f.ownerDB != nil {
		// The real DSH owner may require a second DB connection. Holding the
		// Identity write transaction open can deadlock when the pool is size one.
		probeCtx, cancel := context.WithTimeout(ctx, 400*time.Millisecond)
		defer cancel()
		var probe int
		if err := f.ownerDB.QueryRowContext(probeCtx, "SELECT 1").Scan(&probe); err != nil {
			return err
		}
		if probe != 1 {
			return errors.New("unexpected owner database probe result")
		}
	}
	if f.approved && actorID == f.actor && bearer == f.token {
		return nil
	}
	return ErrCaptainStandingNotApproved
}

// Exercises real Identity PostgreSQL persistence, verified Customer lock, role
// creation, independent 256-bit opaque sessions, no self-recovery from suspension,
// and independently committed readback. DSH persistence is tested separately
// against a real DSH-owned synthetic schema on the same disposable container.
func TestCaptainIdentityVerifiedAdmissionRealPostgres(t *testing.T) {
	db, ctx, schema, rawDSN := freshIdentityFixture(t, identityCaptainFixture)
	db.SetMaxOpenConns(1)
	var err error
	actors := schema + ".actors"
	roles := schema + ".actor_roles"
	sessions := schema + ".auth_sessions"
	actor := "captain-identity-s02"
	if _, err = db.ExecContext(ctx, "INSERT INTO "+actors+
		"(id,status,verified_at) VALUES($1,'ACTIVE',clock_timestamp()-interval '1 hour')", actor); err != nil {
		t.Fatal(err)
	}
	if _, err = db.ExecContext(ctx, "INSERT INTO "+roles+"(actor_id,role,status) VALUES($1,'customer','ACTIVE')", actor); err != nil {
		t.Fatal(err)
	}
	secret := make([]byte, 32)
	if _, err = rand.Read(secret); err != nil {
		t.Fatal(err)
	}
	customerBearer := base64.RawURLEncoding.EncodeToString(secret)
	digest := sha256.Sum256(secret)
	_, err = db.ExecContext(ctx, "INSERT INTO "+sessions+
		"(token_digest,actor_id,role,actor_version,role_version,issued_at,expires_at) VALUES($1,$2,'customer',1,1,clock_timestamp()-interval '1 minute',clock_timestamp()+interval '30 minutes')", digest[:], actor)
	if err != nil {
		t.Fatal(err)
	}
	reader, err := NewPostgresReader(db, schema)
	if err != nil {
		t.Fatal(err)
	}
	standing := &captainStandingFixture{actor: actor, token: customerBearer, ownerDB: db}
	service := NewCaptainAdmission(reader, standing)
	if _, err = service.Admit(ctx, "Bearer "+customerBearer); !errors.Is(err, ErrCaptainStandingNotApproved) {
		t.Fatalf("unapproved DSH standing granted Captain role: %v", err)
	}
	var roleCount int
	if err = db.QueryRowContext(ctx, "SELECT count(*) FROM "+roles+" WHERE actor_id=$1 AND role='captain'", actor).Scan(&roleCount); err != nil || roleCount != 0 {
		t.Fatalf("approval bypass persisted %d roles err=%v", roleCount, err)
	}
	standing.approved = true
	handler := NewCaptainHandler(service)
	invoke := func(path string) (*httptest.ResponseRecorder, IssuedRoleSession) {
		t.Helper()
		req := httptest.NewRequest(http.MethodPost, path, nil)
		req.Header.Set("Authorization", "Bearer "+customerBearer)
		req.Header.Set("X-Actor-ID", "another-captain")
		req.Header.Set("X-Role", "operator")
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, req)
		var issued IssuedRoleSession
		if w.Code == http.StatusCreated || w.Code == http.StatusOK {
			if err := json.Unmarshal(w.Body.Bytes(), &issued); err != nil {
				t.Fatal(err)
			}
		}
		return w, issued
	}
	admitted, first := invoke(CaptainAdmitPath)
	if admitted.Code != http.StatusCreated || first.AccessToken == "" ||
		admitted.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("approved Customer not admitted: status=%d", admitted.Code)
	}
	verify := NewVerifier(reader)
	if actual, err := verify.Verify(ctx, "Bearer "+first.AccessToken); err != nil || actual.ActorID != actor || actual.Role != "captain" {
		t.Fatalf("initial Captain role session not owner-backed: %+v %v", actual, err)
	}
	if duplicate, _ := invoke(CaptainAdmitPath); duplicate.Code != http.StatusConflict {
		t.Fatalf("duplicate self-provisioning accepted: %d", duplicate.Code)
	}
	reentry, second := invoke(CaptainReentryPath)
	if reentry.Code != http.StatusOK || second.AccessToken == "" || second.AccessToken == first.AccessToken {
		t.Fatalf("Captain reentry did not issue a distinct session: %d", reentry.Code)
	}
	if actual, err := verify.Verify(ctx, "Bearer "+first.AccessToken); err != nil || actual.ActorID != actor || actual.Role != "captain" {
		t.Fatalf("ordinary reentry invalidated the independent Captain credential: %+v %v", actual, err)
	}
	if actual, err := verify.Verify(ctx, "Bearer "+second.AccessToken); err != nil || actual.ActorID != actor || actual.Role != "captain" {
		t.Fatalf("new Captain credential was not valid: %+v %v", actual, err)
	}
	if actual, err := verify.Verify(ctx, "Bearer "+customerBearer); err != nil || actual.ActorID != actor || actual.Role != "customer" {
		t.Fatalf("Customer source credential unexpectedly revoked: %+v %v", actual, err)
	}
	// Concurrent ordinary re-entry must mint independent sessions rather than
	// silently revoking the other successful request's credential.
	type reentryResult struct {
		issued IssuedRoleSession
		err    error
	}
	results := make(chan reentryResult, 2)
	for range 2 {
		go func() {
			issued, err := service.Resume(ctx, "Bearer "+customerBearer)
			results <- reentryResult{issued, err}
		}()
	}
	issuedSessions := []IssuedRoleSession{first, second}
	seen := map[string]bool{first.AccessToken: true, second.AccessToken: true}
	for range 2 {
		result := <-results
		if result.err != nil || result.issued.AccessToken == "" || seen[result.issued.AccessToken] {
			t.Fatalf("concurrent Captain reentry did not issue an independent credential: %v", result.err)
		}
		seen[result.issued.AccessToken] = true
		issuedSessions = append(issuedSessions, result.issued)
	}
	for _, issued := range issuedSessions {
		if p, err := verify.Verify(ctx, "Bearer "+issued.AccessToken); err != nil || p.ActorID != actor || p.Role != "captain" {
			t.Fatalf("concurrent reentry invalidated an independent Captain credential: %+v %v", p, err)
		}
	}
	standing.approved = false
	if denied, _ := invoke(CaptainReentryPath); denied.Code != http.StatusForbidden {
		t.Fatalf("new Captain session granted after DSH denial: %d", denied.Code)
	}
	if _, err = db.ExecContext(ctx, "UPDATE "+roles+" SET status='SUSPENDED' WHERE actor_id=$1 AND role='captain'", actor); err != nil {
		t.Fatal(err)
	}
	standing.approved = true
	if denied, _ := invoke(CaptainReentryPath); denied.Code != http.StatusForbidden {
		t.Fatalf("suspended Captain self-reactivated: %d", denied.Code)
	}
	for _, issued := range issuedSessions {
		if _, err := verify.Verify(ctx, "Bearer "+issued.AccessToken); !errors.Is(err, ErrUnauthorized) {
			t.Fatal("suspended Captain retained an authorized session")
		}
	}
	other, err := sql.Open("postgres", rawDSN)
	if err != nil {
		t.Fatal(err)
	}
	defer other.Close()
	var status string
	if err = other.QueryRowContext(ctx, "SELECT status FROM "+roles+
		" WHERE actor_id=$1 AND role='captain'", actor).Scan(&status); err != nil || status != "SUSPENDED" {
		t.Fatalf("separate DB connection observed wrong role: %s err=%v", status, err)
	}
	var roleSessions int
	if err = other.QueryRowContext(ctx, "SELECT count(*) FROM "+sessions+
		" WHERE actor_id=$1 AND role='captain'", actor).Scan(&roleSessions); err != nil || roleSessions != len(issuedSessions) {
		t.Fatalf("Captain must have exactly the successful recorded issuance events: count=%d err=%v", roleSessions, err)
	}
}
