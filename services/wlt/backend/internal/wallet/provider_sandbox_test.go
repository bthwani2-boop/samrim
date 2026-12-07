package wallet

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	_ "github.com/lib/pq"
)

func TestSandboxProviderOriginIsLoopbackOnly(t *testing.T) {
	for _, origin := range []string{
		"http://localhost:3290", "http://0.0.0.0:3290", "http://192.168.0.1:3290",
		"https://127.0.0.1:3290", "http://user@127.0.0.1:3290",
		"http://127.0.0.1:0", "http://127.0.0.1:65536",
		"http://127.0.0.1:3290/path", "http://127.0.0.1:3290?token=1",
		"http://127.0.0.1:3290#state", "http://127.0.0.1:3290/",
	} {
		if validLoopbackOwnerOrigin(origin) {
			t.Errorf("accepted untrusted provider origin %q", origin)
		}
	}
	if !validLoopbackOwnerOrigin("http://127.0.0.1:3290") {
		t.Fatal("rejected valid isolated provider origin")
	}
}

func TestSandboxProviderEvidenceRejectsUnconfirmedOrMismatchedFunding(t *testing.T) {
	const reference, actor, amount = "cash-in-accepted-01", "wallet-one", int64(17)
	valid := `{"reference":"cash-in-accepted-01","actorId":"wallet-one","purpose":"CUSTOMER_BALANCE_FUNDING","amountYer":"17","feeYer":"3","currency":"YER","status":"SUCCEEDED"}`
	for _, tc := range []struct {
		name, body, mediaType string
		code                  int
		allow                 bool
	}{
		{"confirmed", valid, "application/json", 200, true},
		{"zero fee", strings.Replace(valid, `"feeYer":"3"`, `"feeYer":"0"`, 1), "application/json", 200, true},
		{"fee equals gross", strings.Replace(valid, `"feeYer":"3"`, `"feeYer":"17"`, 1), "application/json", 200, true},
		{"missing fee", strings.Replace(valid, `"feeYer":"3",`, "", 1), "application/json", 200, false},
		{"negative fee", strings.Replace(valid, `"feeYer":"3"`, `"feeYer":"-1"`, 1), "application/json", 200, false},
		{"fee exceeds gross", strings.Replace(valid, `"feeYer":"3"`, `"feeYer":"18"`, 1), "application/json", 200, false},
		{"noncanonical fee", strings.Replace(valid, `"feeYer":"3"`, `"feeYer":"03"`, 1), "application/json", 200, false},
		{"numeric fee", strings.Replace(valid, `"feeYer":"3"`, `"feeYer":3`, 1), "application/json", 200, false},
		{"overflow fee", strings.Replace(valid, `"feeYer":"3"`, `"feeYer":"9223372036854775808"`, 1), "application/json", 200, false},
		{"duplicate status", strings.Replace(valid, `"status":"SUCCEEDED"`, `"status":"FAILED","status":"SUCCEEDED"`, 1), "application/json", 200, false},
		{"duplicate amount", strings.Replace(valid, `"amountYer":"17"`, `"amountYer":"99","amountYer":"17"`, 1), "application/json", 200, false},
		{"case variant status", strings.Replace(valid, `"status"`, `"Status"`, 1), "application/json", 200, false},
		{"pending", strings.Replace(valid, "SUCCEEDED", "PENDING", 1), "application/json", 200, false},
		{"failed", strings.Replace(valid, "SUCCEEDED", "FAILED", 1), "application/json", 200, false},
		{"unrecognized", strings.Replace(valid, "SUCCEEDED", "REFUNDED", 1), "application/json", 200, false},
		{"wrong-actor", strings.Replace(valid, "wallet-one", "wallet-two", 1), "application/json", 200, false},
		{"missing purpose", strings.Replace(valid, `"purpose":"CUSTOMER_BALANCE_FUNDING",`, "", 1), "application/json", 200, false},
		{"wrong purpose", strings.Replace(valid, "CUSTOMER_BALANCE_FUNDING", "CAPTAIN_BALANCE_FUNDING", 1), "application/json", 200, false},
		{"empty purpose", strings.Replace(valid, "CUSTOMER_BALANCE_FUNDING", "", 1), "application/json", 200, false},
		{"non-string purpose", strings.Replace(valid, `"CUSTOMER_BALANCE_FUNDING"`, "null", 1), "application/json", 200, false},
		{"duplicate purpose", strings.Replace(valid, `"purpose":"CUSTOMER_BALANCE_FUNDING"`, `"purpose":"CAPTAIN_BALANCE_FUNDING","purpose":"CUSTOMER_BALANCE_FUNDING"`, 1), "application/json", 200, false},
		{"wrong-amount", strings.Replace(valid, "\"17\"", "\"18\"", 1), "application/json", 200, false},
		{"wrong-currency", strings.Replace(valid, "YER", "USD", 1), "application/json", 200, false},
		{"wrong-reference", strings.Replace(valid, reference, "cash-in-other-01", 1), "application/json", 200, false},
		{"float-amount", strings.Replace(valid, "\"17\"", "17", 1), "application/json", 200, false},
		{"extra-provider-field", strings.Replace(valid, "}", `,"overrideActor":"wallet-one"}`, 1), "application/json", 200, false},
		{"trailing-json", valid + `{}`, "application/json", 200, false},
		{"not-json", "pending", "text/plain", 200, false},
		{"oversized", valid + strings.Repeat(" ", 1100), "application/json", 200, false},
		{"redirect", valid, "application/json", 302, false},
		{"not-found", valid, "application/json", 404, false},
		{"provider-error", valid, "application/json", 503, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method != http.MethodGet || r.URL.Path != "/sandbox/v1/funding/"+reference {
					t.Errorf("unexpected provider request: %s %s", r.Method, r.URL.Path)
				}
				w.Header().Set("Content-Type", tc.mediaType)
				w.Header().Set("Cache-Control", "no-store")
				if tc.code == http.StatusFound {
					w.Header().Set("Location", "http://example.invalid/steal")
				}
				w.WriteHeader(tc.code)
				_, _ = fmt.Fprint(w, tc.body)
			}))
			defer provider.Close()
			fee, err := verifySandboxProviderEvidence(t.Context(), provider.URL, reference, actor, amount, "customer")
			if err == nil && tc.allow {
				want := int64(3)
				switch tc.name {
				case "zero fee":
					want = 0
				case "fee equals gross":
					want = 17
				}
				if fee != want {
					t.Fatalf("fee=%d want=%d", fee, want)
				}
			}
			if (err == nil) != tc.allow {
				t.Fatalf("provider allow=%t err=%v", tc.allow, err)
			}
		})
	}
}

func TestSandboxProviderNetworkAmbiguityFailsClosed(t *testing.T) {
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		<-r.Context().Done()
	}))
	defer provider.Close()
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := verifySandboxProviderEvidence(ctx, provider.URL, "cash-in-accepted-01", "wallet-one", 17, "customer"); err == nil {
		t.Fatal("a cancelled provider query was treated as success")
	}
	if _, err := verifySandboxProviderEvidence(context.Background(), "http://127.0.0.1:0", "cash-in-accepted-01", "wallet-one", 17, "customer"); err == nil {
		t.Fatal("an unavailable provider was treated as success")
	}
}

func TestSandboxProviderFundingRequiresDurableIntentBeforeInquiry(t *testing.T) {
	token := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{4}, 32))
	var reads, inquiries atomic.Int32
	identity := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+token {
			t.Error("unexpected session token")
		}
		reads.Add(1)
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		_ = json.NewEncoder(w).Encode(map[string]string{
			"actorId": "wallet-one", "role": "customer", "sessionExpiresAt": "2099-01-01T00:00:00Z",
		})
	}))
	defer identity.Close()
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		inquiries.Add(1)
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer provider.Close()
	db, err := sql.Open("postgres", "postgres://127.0.0.1:1/bthwani_wlt_dev?sslmode=disable")
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	for _, target := range []*sql.DB{nil, db} {
		state, err := VerifySandboxProviderFunding(t.Context(), target, identity.URL, provider.URL, token, "intent-before-query", 17)
		if state != "" || err == nil || !strings.Contains(err.Error(), "unconfirmed") || inquiries.Load() != 0 {
			t.Fatalf("inquiry escaped without durable intent: state=%q err=%v calls=%d", state, err, inquiries.Load())
		}
	}
	if reads.Load() != 2 {
		t.Fatalf("identity reads=%d", reads.Load())
	}
}

func TestSandboxProviderFundingRejectsBeforeDatabase(t *testing.T) {
	token := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{4}, 32))
	owner := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		_, _ = fmt.Fprint(w, `{"actorId":"wallet-one","role":"customer","sessionExpiresAt":"2099-01-01T00:00:00Z"}`)
	}))
	defer owner.Close()
	for _, tc := range []struct {
		name, identity, provider string
		amount                   int64
	}{
		{"invalid amount", owner.URL, "", 0},
		{"invalid identity", "http://localhost:1234", "", 17},
		{"unavailable identity", "http://127.0.0.1:1", "", 17},
		{"invalid provider", owner.URL, "", 17},
	} {
		t.Run(tc.name, func(t *testing.T) {
			// nil deliberately: any SQL access before rejection would panic.
			if state, err := VerifySandboxProviderFunding(t.Context(), nil, tc.identity, tc.provider, token, "cash-in-accepted-01", tc.amount); state != "" || err == nil {
				t.Fatalf("unconfirmed funding admitted %q %v", state, err)
			}
		})
	}
}

func TestSandboxProviderRejectsUnrecognizedEncoding(t *testing.T) {
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Encoding", "unknown")
		_, _ = fmt.Fprint(w, `{"reference":"cash-in-accepted-01","actorId":"wallet-one","purpose":"CUSTOMER_BALANCE_FUNDING","amountYer":"17","feeYer":"3","currency":"YER","status":"SUCCEEDED"}`)
	}))
	defer provider.Close()
	if _, err := verifySandboxProviderEvidence(t.Context(), provider.URL, "cash-in-accepted-01", "wallet-one", 17, "customer"); err == nil {
		t.Fatal("provider admitted an unsupported content representation")
	}
}

func TestSandboxCommandAdmissionAndOutcomeDomain(t *testing.T) {
	const reference = "synthetic-reference"
	for _, c := range []sandboxFundingCommand{
		{}, {kind: sandboxSyntheticPost, role: "merchant", reference: reference, amount: 1},
		{kind: sandboxProviderPost, role: "captain", reference: reference, amount: 1, providerOrigin: "http://127.0.0.1:1"},
		{kind: sandboxProviderPrepare, role: "customer", reference: reference, amount: 1, providerOrigin: "http://127.0.0.1:1"},
		{kind: sandboxSyntheticPost, role: "customer", reference: reference, amount: 0},
		{kind: sandboxReverse, role: "customer", reference: reference, amount: 1},
		{kind: sandboxStatus, role: "merchant", reference: reference, amount: 1, evidenceKind: "PROVIDER"},
		{kind: sandboxStatus, role: "customer", reference: reference, amount: 1},
		{kind: sandboxStatus, role: "captain", reference: reference, amount: 0, evidenceKind: "SYNTHETIC"},
		{kind: sandboxStatus, role: "customer", reference: reference, amount: 1, evidenceKind: "PROVIDER", providerOrigin: "http://127.0.0.1:1"},
		{kind: sandboxReverse, role: "customer", reference: reference, providerOrigin: "http://127.0.0.1:1"},
		{kind: sandboxProviderPost, role: "customer", reference: reference, amount: 1, providerOrigin: "http://example.invalid"},
		{kind: sandboxSyntheticPost, role: "customer", reference: reference, amount: 1, providerOrigin: "http://127.0.0.1:1"},
	} {
		if c.valid() {
			t.Errorf("invalid sandbox command admitted: %+v", c)
		}
	}
	for _, c := range []sandboxFundingCommand{
		{kind: sandboxSyntheticPost, role: "customer", reference: reference, amount: 1},
		{kind: sandboxProviderPost, role: "customer", reference: reference, amount: 1, providerOrigin: "http://127.0.0.1:1"},
		{kind: sandboxReverse, role: "customer", reference: reference},
		{kind: sandboxSyntheticPost, role: "captain", reference: reference, amount: 1},
		{kind: sandboxReverse, role: "captain", reference: reference},
		{kind: sandboxStatus, role: "customer", reference: reference, amount: 1, evidenceKind: "PROVIDER"},
		{kind: sandboxStatus, role: "captain", reference: reference, amount: 1, evidenceKind: "SYNTHETIC"},
	} {
		if !c.valid() {
			t.Fatalf("valid sandbox command denied: %+v", c)
		}
		for _, state := range []string{"PREPARED", "POSTED", "REVERSED", "REPLAYED", "CONFLICT", "UNAVAILABLE", "UNCONFIRMED", "", "unexpected"} {
			var allowed bool
			switch c.kind {
			case sandboxStatus:
				allowed = state == "POSTED" || state == "REVERSED" || state == "UNAVAILABLE" || state == "UNCONFIRMED"
			case sandboxReverse:
				allowed = state == "REVERSED" || state == "REPLAYED"
			default:
				allowed = state == "POSTED" || state == "REPLAYED"
			}
			if (admitSandboxOutcome(c.kind, state) == nil) != allowed {
				t.Errorf("kind=%d state=%q allowed=%t", c.kind, state, allowed)
			}
		}
	}
}

func TestSandboxPreparedOutcomeCannotBecomePostingReceipt(t *testing.T) {
	prepare := sandboxFundingCommand{kind: sandboxProviderPrepare}
	for _, state := range []string{"PREPARED", "POSTED", "REPLAYED", "REVERSED", "CONFLICT", "UNAVAILABLE", ""} {
		if (admitSandboxOutcome(prepare.kind, state) == nil) != (state == "PREPARED") {
			t.Fatalf("prepare admitted %q", state)
		}
	}
}

func TestSandboxProviderRequiresCurrentUncachedEvidence(t *testing.T) {
	const reference = "cash-in-accepted-01"
	for _, tc := range []struct {
		name  string
		cache []string
		allow bool
	}{
		{"canonical", []string{"no-store"}, true},
		{"case-insensitive", []string{"NO-STORE"}, true},
		{"absent", nil, false},
		{"public", []string{"public, max-age=600"}, false},
		{"private", []string{"private"}, false},
		{"duplicate", []string{"no-store", "no-store"}, false},
		{"contradictory", []string{"no-store", "public"}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				for _, value := range tc.cache {
					w.Header().Add("Cache-Control", value)
				}
				_, _ = fmt.Fprint(w, "{\"reference\":\"cash-in-accepted-01\",\"actorId\":\"wallet-one\",\"purpose\":\"CUSTOMER_BALANCE_FUNDING\",\"amountYer\":\"17\",\"feeYer\":\"3\",\"currency\":\"YER\",\"status\":\"SUCCEEDED\"}")
			}))
			defer provider.Close()
			fee, err := verifySandboxProviderEvidence(t.Context(), provider.URL, reference, "wallet-one", 17, "customer")
			if (err == nil) != tc.allow || (tc.allow && fee != 3) || (!tc.allow && fee != 0) {
				t.Fatalf("provider cache evidence allow=%t fee=%d err=%v", tc.allow, fee, err)
			}
		})
	}
}

func TestSandboxCaptainStandingRevalidatesIdentityAfterOwnerObservation(t *testing.T) {
	auth := "Bearer " + base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{4}, 32))
	for _, mode := range []string{"current", "revoked", "replaced", "shortened", "wrong-role", "standing-changed", "expired-before-read"} {
		t.Run(mode, func(t *testing.T) {
			var observed atomic.Bool
			var identityReads, standingReads atomic.Int32
			initial := time.Now().UTC().Add(time.Minute)
			shorter := initial.Add(-20 * time.Second)
			identityPeer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				identityReads.Add(1)
				w.Header().Set("Cache-Control", "no-store")
				w.Header().Set("Content-Type", "application/json")
				if r.URL.Path != sessionPath || r.Header.Get("Authorization") != auth {
					t.Error("wrong session observation")
				}
				actor, role, expiry := "captain-a", "captain", initial
				if observed.Load() {
					switch mode {
					case "revoked":
						w.Header().Set("WWW-Authenticate", `Bearer realm="identity"`)
						w.WriteHeader(401)
						fmt.Fprint(w, `{"error":"UNAUTHORIZED"}`)
						return
					case "replaced":
						actor = "captain-b"
					case "shortened":
						expiry = shorter
					case "wrong-role":
						role = "customer"
					}
				}
				fmt.Fprintf(w, `{"actorId":%q,"role":%q,"sessionExpiresAt":%q}`, actor, role, expiry.Format(time.RFC3339Nano))
			}))
			defer identityPeer.Close()
			dsh := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				standingReads.Add(1)
				if r.URL.Path != "/v1/captains/me/standing" || r.Header.Get("Authorization") != auth {
					t.Error("wrong standing observation")
				}
				observed.Store(true)
				w.Header().Set("Cache-Control", "no-store")
				w.Header().Set("Content-Type", "application/json")
				version := 7
				if mode == "standing-changed" {
					version++
				}
				fmt.Fprintf(w, `{"actorId":"captain-a","status":"APPROVED","version":%d}`, version)
			}))
			defer dsh.Close()
			identity, err := newIdentityReader(identityPeer.URL, false)
			if err != nil {
				t.Fatal(err)
			}
			before := principal{ActorID: "captain-a", Role: "captain", Expires: initial}
			if mode == "expired-before-read" {
				before.Expires = time.Now().Add(-time.Second)
				p, v, err := observeSandboxCaptainStanding(t.Context(), identity, auth, before, dsh.URL)
				if err == nil || p != (principal{}) || v != 0 || standingReads.Load() != 0 || identityReads.Load() != 0 {
					t.Fatal("expired scope escaped")
				}
				return
			}
			commands := []sandboxCommand{
				sandboxFundingCommand{kind: sandboxProviderPost, role: "captain", dshOrigin: dsh.URL, standingVersion: 7},
				sandboxRelationshipDecision{action: "ACCEPT", actor: "captain-a", dshOrigin: dsh.URL, standingVersion: 7},
			}
			for _, command := range commands {
				observed.Store(false)
				identityReads.Store(0)
				standingReads.Store(0)
				current, err := command.confirm(t.Context(), identity, auth, before)
				allowed := mode == "current" || mode == "shortened"
				if identityReads.Load() != 2 || standingReads.Load() != 1 || (err == nil) != allowed {
					t.Fatalf("%T mode=%s identity=%d standing=%d error=%v", command, mode, identityReads.Load(), standingReads.Load(), err)
				}
				if allowed {
					want := initial
					if mode == "shortened" {
						want = shorter
					}
					if current.ActorID != before.ActorID || !current.Expires.Equal(want) {
						t.Fatal("session observation widened or changed authority")
					}
				} else if current != (principal{}) {
					t.Fatal("denial exposed authority")
				}
			}
		})
	}
}

func TestSandboxRelationshipOutcomeRequiresExactOwnerEvidence(t *testing.T) {
	for _, state := range []string{"", "UNKNOWN", "UNCONFIRMED", "UNAVAILABLE", "POSTED", "PREPARED", "REVERSED", "recorded", "CONFLICT ", "RECORDED", "REPLAYED", "CONFLICT"} {
		t.Run(state, func(t *testing.T) {
			err := admitSandboxOutcome(sandboxRelationship, state)
			switch state {
			case "RECORDED", "REPLAYED":
				if err != nil {
					t.Fatalf("valid relationship receipt denied: %v", err)
				}
			case "CONFLICT":
				if err == nil || errors.Is(err, errSandboxUnconfirmed) {
					t.Fatalf("exact conflict lost: %v", err)
				}
			default:
				if !errors.Is(err, errSandboxUnconfirmed) {
					t.Fatalf("unrecognized result classified as definitive conflict: %v", err)
				}
			}
		})
	}
}
