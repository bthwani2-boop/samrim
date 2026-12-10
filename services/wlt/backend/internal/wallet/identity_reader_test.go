package wallet

import (
	"bytes"
	"encoding/base64"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestIdentityReaderAdmitsExactlyOneOriginMode(t *testing.T) {
	for _, tc := range []struct {
		name, origin    string
		container, want bool
	}{
		{"local", "http://127.0.0.1:3302", false, true},
		{"local other port", "http://127.0.0.1:49231", false, true},
		{"container", "http://identity:3302", true, true},
		{"container loopback", "http://127.0.0.1:3302", true, false},
		{"local container", "http://identity:3302", false, false},
		{"container wrong port", "http://identity:3303", true, false},
		{"container TLS mismatch", "https://identity:3302", true, false},
		{"container path", "http://identity:3302/elsewhere", true, false},
		{"container other host", "http://identity.evil:3302", true, false},
		{"container userinfo", "http://user@identity:3302", true, false},
		{"container query", "http://identity:3302?redirect=1", true, false},
		{"local zero port", "http://127.0.0.1:0", false, false},
		{"local overflow port", "http://127.0.0.1:65536", false, false},
		{"local path", "http://127.0.0.1:3302/", false, false},
		{"local userinfo", "http://user@127.0.0.1:3302", false, false},
		{"local query", "http://127.0.0.1:3302?", false, false},
		{"local fragment", "http://127.0.0.1:3302#other", false, false},
		{"local foreign", "http://example.invalid:3302", false, false},
		{"empty local", "", false, false},
		{"empty container", "", true, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			reader, err := newIdentityReader(tc.origin, tc.container)
			if (err == nil) != tc.want {
				t.Fatalf("origin %q container=%t admitted=%t want=%t", tc.origin, tc.container, err == nil, tc.want)
			}
			if tc.want && reader.endpoint != tc.origin+sessionPath {
				t.Fatalf("unexpected endpoint %q", reader.endpoint)
			}
			if !tc.want && reader.endpoint != "" {
				t.Fatal("rejected origin retained endpoint")
			}
		})
	}
}

func TestFinanceRejectsAmbiguousGrantBeforeRead(t *testing.T) {
	const session = `{"actorId":"operator-a","role":"operator","sessionExpiresAt":"2099-01-01T00:00:00Z"}`
	for _, body := range []string{
		`{"actorId":"operator-a","permission":"operations","permission":"finance"}`,
		`{"actorId":"operator-b","actorId":"operator-a","permission":"finance"}`,
		`{"actorId":"operator-a","Permission":"finance"}`,
		`{"actorId":"operator-a","permission":null}`,
		`{"actorId":"operator-a"}`,
	} {
		t.Run(body, func(t *testing.T) {
			owner := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Cache-Control", "no-store")
				w.Header().Set("Content-Type", "application/json")
				if r.URL.Path == "/v1/sessions/current" {
					_, _ = w.Write([]byte(session))
					return
				}
				_, _ = w.Write([]byte(body))
			}))
			defer owner.Close()
			reader, err := newIdentityReader(owner.URL, false)
			if err != nil {
				t.Fatal(err)
			}
			token := "Bearer " + base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{4}, 32))
			if _, status := reader.readOperation(t.Context(), token, "operator", ""); status != 503 {
				t.Fatalf("malformed grant status=%d", status)
			}
		})
	}
}

func TestFinanceOwnerDecisionAndRecovery(t *testing.T) {
	const session = `{"actorId":"operator-a","role":"operator","sessionExpiresAt":"2099-01-01T00:00:00Z"}`
	token := "Bearer " + base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{4}, 32))
	for _, tc := range []struct {
		name                             string
		sessionStatus, grantStatus, want int
		grant                            string
	}{
		{"valid", 200, 200, 200, `{"actorId":"operator-a","permission":"finance"}`},
		{"revoked session", 401, 200, 401, ""},
		{"revoked permission", 200, 403, 403, ""},
		{"foreign actor", 200, 200, 403, `{"actorId":"other","permission":"finance"}`},
		{"unregistered permission", 200, 200, 503, `{"actorId":"operator-a","permission":"administrator"}`},
		{"empty permission", 200, 200, 503, `{"actorId":"operator-a","permission":""}`},
		{"invalid grant actor", 200, 200, 503, `{"actorId":"","permission":"finance"}`},
		{"wrong permission", 200, 200, 403, `{"actorId":"operator-a","permission":"operations"}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			owner := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Cache-Control", "no-store")
				w.Header().Set("Content-Type", "application/json")
				if r.URL.Path == sessionPath {
					if writeIdentityRejectionFixture(w, tc.sessionStatus) {
						return
					}
					w.WriteHeader(tc.sessionStatus)
					_, _ = w.Write([]byte(session))
					return
				}
				if r.URL.Path != financePermissionPath {
					t.Error("unexpected permission path")
				}
				if writeIdentityRejectionFixture(w, tc.grantStatus) {
					return
				}
				w.WriteHeader(tc.grantStatus)
				_, _ = w.Write([]byte(tc.grant))
			}))
			defer owner.Close()
			reader, err := newIdentityReader(owner.URL, false)
			if err != nil {
				t.Fatal(err)
			}
			actor, status := reader.readOperation(t.Context(), token, "operator", "")
			if status != tc.want || (status == 200 && actor.ActorID != "operator-a") || (status != 200 && actor.ActorID != "") {
				t.Fatalf("incorrect finance decision: status=%d actor=%+v", status, actor)
			}
		})
	}
}

func TestFinanceObservationRejectsSessionChangeDuringGrant(t *testing.T) {
	token := "Bearer " + base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{4}, 32))
	for _, tc := range []struct {
		name, successor string
		status, want    int
	}{
		{"revoked", "", 401, 401},
		{"different actor", `{"actorId":"operator-b","role":"operator","sessionExpiresAt":"2099-01-01T00:00:00Z"}`, 200, 401},
		{"different role", `{"actorId":"operator-a","role":"customer","sessionExpiresAt":"2099-01-01T00:00:00Z"}`, 200, 403},
		{"expired", `{"actorId":"operator-a","role":"operator","sessionExpiresAt":"2000-01-01T00:00:00Z"}`, 200, 503},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var grants atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Cache-Control", "no-store")
				w.Header().Set("Content-Type", "application/json")
				switch r.URL.Path {
				case sessionPath:
					if grants.Load() > 0 {
						if writeIdentityRejectionFixture(w, tc.status) {
							return
						}
						w.WriteHeader(tc.status)
						_, _ = w.Write([]byte(tc.successor))
						return
					}
					_, _ = w.Write([]byte(`{"actorId":"operator-a","role":"operator","sessionExpiresAt":"2099-01-01T00:00:00Z"}`))
				case financePermissionPath:
					grants.Add(1)
					_, _ = w.Write([]byte(`{"actorId":"operator-a","permission":"finance"}`))
				default:
					t.Errorf("unexpected path %s", r.URL.Path)
					w.WriteHeader(404)
				}
			}))
			defer server.Close()
			reader, err := newIdentityReader(server.URL, false)
			if err != nil {
				t.Fatal(err)
			}
			actor, status := reader.readOperation(t.Context(), token, "operator", "")
			if status != tc.want || actor.ActorID != "" {
				t.Errorf("stale finance proof admitted: status=%d actor=%q", status, actor.ActorID)
			}
		})
	}
}

func TestFinancialActorRepresentationMatchesIdentity(t *testing.T) {
	token := "Bearer " + base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{4}, 32))
	for _, tc := range []struct {
		name, actor string
		admitted    bool
	}{
		{"ascii127", strings.Repeat("a", 127), true},
		{"ascii128", strings.Repeat("a", 128), true},
		{"ascii129", strings.Repeat("a", 129), false},
		{"arabic64", strings.Repeat("\u0639", 64), true},
		{"arabic65", strings.Repeat("\u0639", 65), false},
		{"astral32", strings.Repeat("\U0001f600", 32), true},
		{"astral33", strings.Repeat("\U0001f600", 33), false},
		{"bom", "\ufeffactor", true},
		{"edge whitespace", "actor\u00a0", false},
		{"control", "a\u0085b", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			owner := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				w.Header().Set("Cache-Control", "no-store")
				if r.URL.Path == sessionPath {
					fmt.Fprintf(w, "{\"actorId\":%q,\"role\":\"operator\",\"sessionExpiresAt\":%q}", tc.actor, time.Now().Add(time.Hour).UTC().Format(time.RFC3339))
				} else {
					fmt.Fprintf(w, "{\"actorId\":\"operator-a\",\"storeId\":\"store-a\",\"relation\":\"DIRECT\",\"ownerActorId\":%q}", tc.actor)
				}
			}))
			defer owner.Close()
			reader, err := newIdentityReader(owner.URL, false)
			if err != nil {
				t.Fatal(err)
			}
			want := http.StatusServiceUnavailable
			if tc.admitted {
				want = http.StatusOK
			}
			actor, status := reader.readNativePrincipal(t.Context(), token, "operator")
			if status != want || (tc.admitted && actor.ActorID != tc.actor) || (!tc.admitted && actor.ActorID != "") {
				t.Errorf("Identity admission status=%d want=%d", status, want)
			}
			standing, status := financeStoreStanding(t.Context(), reader.client, owner.URL, token, "operator-a", "store-a", false)
			if status != want || (tc.admitted && standing.OwnerActorID != tc.actor) || (!tc.admitted && standing != (financialStanding{})) {
				t.Errorf("DSH standing admission status=%d want=%d", status, want)
			}
		})
	}
}

// Mirror the actual Identity response contract in synthetic HTTP fixtures.
func TestIdentityDenialChallenge(t *testing.T) {
	const challenge = "Bearer realm=\"identity\""
	token := "Bearer " + base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{4}, 32))
	for _, tc := range []struct {
		name       string
		challenges []string
		trailer    bool
		want       int
	}{
		{"canonical", []string{challenge}, false, 401},
		{"missing", nil, false, 503},
		{"wrong", []string{"Basic"}, false, 503},
		{"duplicate", []string{challenge, challenge}, false, 503},
		{"late challenge", []string{challenge}, true, 503},
	} {
		t.Run(tc.name, func(t *testing.T) {
			owner := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Cache-Control", "no-store")
				w.Header().Set("Content-Type", "application/json")
				for _, value := range tc.challenges {
					w.Header().Add("WWW-Authenticate", value)
				}
				if tc.trailer {
					w.Header().Set("Trailer", "WWW-Authenticate")
				}
				w.WriteHeader(401)
				if tc.trailer {
					w.(http.Flusher).Flush()
				}
				_, _ = io.WriteString(w, "{\"error\":\"UNAUTHORIZED\"}")
				if tc.trailer {
					w.Header().Set("WWW-Authenticate", "Basic")
				}
			}))
			defer owner.Close()
			reader, err := newIdentityReader(owner.URL, false)
			if err != nil {
				t.Fatal(err)
			}
			actor, got := reader.readNativePrincipal(t.Context(), token, "operator")
			if got != tc.want || actor != (principal{}) {
				t.Fatalf("classification=%d want=%d actor=%v", got, tc.want, actor)
			}
		})
	}
}

func writeIdentityRejectionFixture(w http.ResponseWriter, status int) bool {
	code := ""
	switch status {
	case http.StatusUnauthorized:
		code = "UNAUTHORIZED"
		w.Header().Set("WWW-Authenticate", "Bearer realm=\"identity\"")
	case http.StatusForbidden:
		code = "FORBIDDEN"
	default:
		return false
	}
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_, _ = fmt.Fprintf(w, "{\"error\":%q}", code)
	return true
}

func TestLoopbackOwnerConfigurationRequiresCanonicalPort(t *testing.T) {
	for _, tc := range []struct {
		origin string
		valid  bool
	}{
		{"http://127.0.0.1:1", true},
		{"http://127.0.0.1:80", true},
		{"http://127.0.0.1:65535", true},
		{"http://127.0.0.1:03302", false},
		{"http://127.0.0.1:00080", false},
		{"http://127.0.0.1:00000001", false},
		{"http://127.0.0.1:0", false},
		{"http://127.0.0.1:65536", false},
		{"http://127.0.0.1:3302#", false},
	} {
		t.Run(tc.origin, func(t *testing.T) {
			_, identityErr := newIdentityReader(tc.origin, false)
			dshErr := validateDSHOrigin(tc.origin, false)
			if validLoopbackOwnerOrigin(tc.origin) != tc.valid ||
				(identityErr == nil) != tc.valid || (dshErr == nil) != tc.valid {
				t.Fatalf("direct owner configuration disagrees with canonical origin %q: Identity=%v DSH=%v", tc.origin, identityErr, dshErr)
			}
		})
	}
}

func TestIdentitySessionPrecisionMatchesOwnerReceipt(t *testing.T) {
	cases := []struct {
		stamp string
		valid bool
	}{
		{"2099-01-01T00:00:00.123456789Z", true},
		{"2099-01-01T03:00:00.123456789+03:00", true},
		{"2099-01-01T00:00:00.1234567891Z", false},
		{"2099-01-01T00:00:00.1234567890Z", false},
		{"2099-01-01T00:00:00,1234567891Z", false},
		{"2099-01-01T00:00:00,1Z", false},
		{"2099-01-01T0:00:00Z", false},
		{"2099-01-01T00:00:00+24:00", false},
		{"2099-01-01T00:00:00+00:60", false},
		{"2099-02-29T00:00:00Z", false},
		{"2099-01-01T24:00:00Z", false},
		{"2099-01-01T00:00:60Z", false},
		{"2099-01-01T00:00:00.1-03:30", true},
		{"2099-01-01T00:00:00Z", true},
	}
	for _, tc := range cases {
		t.Run(tc.stamp, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Cache-Control", "no-store")
				w.Header().Set("Content-Type", "application/json")
				fmt.Fprintf(w, `{"actorId":"actor-a","role":"customer","sessionExpiresAt":%q}`, tc.stamp)
			}))
			defer server.Close()
			reader, err := newIdentityReader(server.URL, false)
			if err != nil {
				t.Fatal(err)
			}
			for _, token := range []string{strings.Repeat("A", 43), strings.Repeat("A", 91)} {
				actor, status := reader.readOperation(t.Context(), "Bearer "+token, "customer", "getCurrentCustomerWalletBalance")
				if tc.valid {
					expected, parseErr := time.Parse(time.RFC3339Nano, tc.stamp)
					if parseErr != nil || status != 200 || actor.ActorID != "actor-a" || !actor.Expires.Equal(expected) {
						t.Fatalf("valid expiry rejected: %+v %d", actor, status)
					}
				} else if status != 503 || actor != (principal{}) {
					t.Errorf("unrepresentable owner expiry admitted: %+v %d", actor, status)
				}
			}
		})
	}
	for _, op := range []agreementOperation{merchantReview, merchantDecision, financeReview, financeProposal, financeDecision} {
		stage, _ := op.stage()
		role := "merchant"
		if stage == financeStage {
			role = "operator"
		}
		for _, tc := range cases {
			t.Run(string(op)+"/"+tc.stamp, func(t *testing.T) {
				server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					w.Header().Set("Cache-Control", "no-store")
					w.Header().Set("Content-Type", "application/json")
					extra := ""
					if stage == financeStage {
						extra = `,"permission":"finance"`
					}
					fmt.Fprintf(w, `{"actorId":"actor-a","role":%q,"sessionExpiresAt":%q,"standingGrant":%q%s}`, role, tc.stamp, base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{8}, 68)), extra)
				}))
				defer server.Close()
				reader, err := newIdentityReader(server.URL, false)
				if err != nil {
					t.Fatal(err)
				}
				actor, standing, status := reader.agreementPrincipal(t.Context(), "Bearer "+strings.Repeat("A", 91), op)
				if !tc.valid {
					if status != 503 || actor != (principal{}) || standing != "" {
						t.Fatalf("invalid agreement evidence: %+v %d", actor, status)
					}
				} else if expected, parseErr := time.Parse(time.RFC3339Nano, tc.stamp); parseErr != nil || status != 200 || actor.ActorID != "actor-a" || standing == "" || !actor.Expires.Equal(expected) {
					t.Fatalf("valid agreement evidence rejected: %+v %d", actor, status)
				}
			})
		}
	}
}

func TestWLTFinanceOperationAuthority(t *testing.T) {
	native := "Bearer " + base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{4}, 32))
	browser := "Bearer " + base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{5}, 68))
	standing := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{6}, 68))
	const session = `{"actorId":"operator-a","role":"operator","sessionExpiresAt":"2099-01-01T00:00:00Z"}`
	for _, op := range []string{
		"getOperatorCustomerManualWithdrawal", "recordOperatorCustomerManualWithdrawalEvent",
		"listOperatorOrderRefundCompensations", "recordOperatorOrderRefundCompensation",
		"getOperatorBeneficiaryDestination", "recordOperatorBeneficiaryDestination",
	} {
		for _, tc := range []struct {
			name, auth, receipt    string
			permissionStatus, want int
		}{
			{"native-without-finance", native, "", 403, 403},
			{"native-finance", native, "", 200, 200},
			{"browser-finance", browser, fmt.Sprintf(`{"actorId":"operator-a","role":"operator","sessionExpiresAt":"2099-01-01T00:00:00Z","permission":"finance","standingGrant":%q}`, standing), 200, 200},
			{"browser-without-finance", browser, session, 200, 503},
			{"browser-wrong-permission", browser, fmt.Sprintf(`{"actorId":"operator-a","role":"operator","sessionExpiresAt":"2099-01-01T00:00:00Z","permission":"operations","standingGrant":%q}`, standing), 200, 503},
			{"browser-missing-standing", browser, `{"actorId":"operator-a","role":"operator","sessionExpiresAt":"2099-01-01T00:00:00Z","permission":"finance"}`, 200, 503},
		} {
			t.Run(op+"/"+tc.name, func(t *testing.T) {
				owner := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					w.Header().Set("Content-Type", "application/json")
					w.Header().Set("Cache-Control", "no-store")
					if r.Header.Get("Authorization") != tc.auth {
						t.Error("unexpected credential")
					}
					switch r.URL.Path {
					case sessionPath:
						if tc.auth != native {
							t.Error("browser credential used on native endpoint")
						}
						_, _ = io.WriteString(w, session)
					case financePermissionPath:
						if tc.auth != native {
							t.Error("browser credential used on native permission endpoint")
						}
						if !writeIdentityRejectionFixture(w, tc.permissionStatus) {
							_, _ = io.WriteString(w, `{"actorId":"operator-a","permission":"finance"}`)
						}
					case "/v1/internal/browser/owner-session":
						if tc.auth != browser || r.Header.Get("X-Bthwani-Owner-Operation") != op {
							t.Error("wrong grant operation or credential")
						}
						_, _ = io.WriteString(w, tc.receipt)
					default:
						t.Error("unexpected Identity endpoint")
						w.WriteHeader(404)
					}
				}))
				defer owner.Close()
				reader, err := newIdentityReader(owner.URL, false)
				if err != nil {
					t.Fatal(err)
				}
				actor, status := reader.readOperation(t.Context(), tc.auth, "operator", op)
				if status != tc.want || (status == 200 && actor.ActorID != "operator-a") || (status != 200 && actor != (principal{})) {
					t.Fatalf("status=%d want=%d actor=%+v", status, tc.want, actor)
				}
			})
		}
	}
}
