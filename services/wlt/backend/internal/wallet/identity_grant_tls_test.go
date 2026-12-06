package wallet

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"database/sql"
	"database/sql/driver"
	"encoding/base64"
	"encoding/pem"
	"fmt"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func grantVerifierFixture(t *testing.T, dns string) (string, tls.Certificate) {
	t.Helper()
	pub, key, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	ca := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "isolated verifier test CA"}, NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour), IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign}
	caDER, err := x509.CreateCertificate(rand.Reader, ca, ca, pub, key)
	if err != nil {
		t.Fatal(err)
	}
	pubLeaf, keyLeaf, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	leaf := &x509.Certificate{SerialNumber: big.NewInt(2), DNSNames: []string{dns}, NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour), KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}}
	der, err := x509.CreateCertificate(rand.Reader, leaf, ca, pubLeaf, key)
	if err != nil {
		t.Fatal(err)
	}
	return string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: caDER})), tls.Certificate{Certificate: [][]byte{der, caDER}, PrivateKey: keyLeaf}
}

func TestContainerBrowserGrantTrustAdmission(t *testing.T) {
	ca, _ := grantVerifierFixture(t, "identity")
	for _, tc := range []struct {
		name, origin, ca string
		container, want  bool
	}{
		{"container native only", "", "", true, true},
		{"container retired browser origin", "http://localhost:8081", ca, true, false},
		{"container customer without trust", "http://customer.bthwani.localhost:8081", "", true, false},
		{"container merchant without trust", "http://merchant.bthwani.localhost:8082", "", true, false},
		{"container captain without trust", "http://captain.bthwani.localhost:8083", "", true, false},
		{"container Operator without trust", "http://localhost:13000", "", true, false},
		{"container Operator trusted", "http://localhost:13000", ca, true, true},
		{"container trusted aliases", "http://customer.bthwani.localhost:8081,http://merchant.bthwani.localhost:8082,http://captain.bthwani.localhost:8083", ca, true, true},
		{"container malformed trust", "http://customer.bthwani.localhost:8081", "invalid", true, false},
		{"container extra material", "http://customer.bthwani.localhost:8081", ca + ca, true, false},
		{"container prefix material", "http://customer.bthwani.localhost:8081", "junk\n" + ca, true, false},
		{"container noncertificate", "http://customer.bthwani.localhost:8081", strings.ReplaceAll(ca, "CERTIFICATE", "PRIVATE KEY"), true, false},
		{"local grant fixture", "http://customer.bthwani.localhost:8081", "", false, true},
		{"local container trust", "", ca, false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			id, dsh := "http://127.0.0.1:3302", "http://127.0.0.1:8080"
			if tc.container {
				id, dsh = "http://identity:3302", "http://dsh:8080"
			}
			h, err := NewHandler(new(sql.DB), id, dsh, tc.container, tc.origin, tc.ca)
			if (err == nil) != tc.want || (h != nil) != tc.want {
				t.Fatalf("admitted=%t want=%t error=%v", err == nil, tc.want, err)
			}
		})
	}
}

func TestAllContainerGrantOperationsUsePrivateTLSWithoutFallback(t *testing.T) {
	grant := "Bearer " + base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{7}, 68))
	delegated := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{8}, 68))
	operations := []struct{ role, operation string }{
		{"customer", "getCurrentCustomerWalletBalance"}, {"customer", "listCurrentCustomerWalletTransactions"}, {"customer", "getCurrentCustomerOrderPaymentAllocation"},
		{"captain", "getCurrentCaptainPersonalFundingBalance"}, {"captain", "listCurrentCaptainPersonalFundingTransactions"},
		{"merchant", string(merchantReview)}, {"merchant", string(merchantDecision)},
		{"operator", string(financeReview)}, {"operator", string(financeProposal)}, {"operator", string(financeDecision)},
	}
	for _, mode := range []string{"trusted", "wrong-dns", "untrusted", "redirect", "revoked", "absent"} {
		t.Run(mode, func(t *testing.T) {
			var calls, nativeCalls atomic.Int32
			native := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				nativeCalls.Add(1)
				http.Error(w, "unexpected native grant", 500)
			}))
			defer native.Close()
			reader, err := newIdentityReader("http://identity:3302", true)
			if err != nil {
				t.Fatal(err)
			}
			// A native listener is present but cannot be used for grant verification.
			reader.endpoint = native.URL + sessionPath
			if mode != "absent" {
				dns := "identity"
				if mode == "wrong-dns" {
					dns = "foreign"
				}
				ca, pair := grantVerifierFixture(t, dns)
				if mode == "untrusted" {
					ca, _ = grantVerifierFixture(t, "identity")
				}
				reader, err = reader.withGrantVerifier(ca, true, true)
				if err != nil {
					t.Fatal(err)
				}
				peer := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					calls.Add(1)
					if r.TLS == nil || r.TLS.Version < tls.VersionTLS12 || r.Method != "GET" || r.Host != "identity:3343" ||
						r.URL.Path != "/v1/internal/browser/owner-session" || r.Header.Get("Authorization") != grant || r.Header.Get("Cookie") != "" || r.Header.Get("Origin") != "" {
						t.Error("incorrect private grant request")
					}
					if mode == "redirect" {
						http.Redirect(w, r, native.URL, 302)
						return
					}
					w.Header().Set("Content-Type", "application/json")
					w.Header().Set("Cache-Control", "no-store")
					if mode == "revoked" {
						w.Header().Set("WWW-Authenticate", "Bearer realm=\"identity\"")
						w.WriteHeader(401)
						fmt.Fprint(w, `{"error":"UNAUTHORIZED"}`)
						return
					}
					for _, op := range operations {
						if op.operation == r.Header.Get("X-Bthwani-Owner-Operation") {
							extra := ""
							if op.role == "merchant" || op.role == "operator" {
								extra = fmt.Sprintf(",\"standingGrant\":%q", delegated)
							}
							if op.role == "operator" {
								extra += `,"permission":"finance"`
							}
							fmt.Fprintf(w, `{"actorId":"actor-a","role":%q,"sessionExpiresAt":%q%s}`, op.role, time.Now().Add(time.Minute).UTC().Format(time.RFC3339Nano), extra)
							return
						}
					}
					t.Error("uncontracted grant operation")
					w.WriteHeader(400)
				}))
				peer.TLS = &tls.Config{MinVersion: tls.VersionTLS12, Certificates: []tls.Certificate{pair}}
				peer.StartTLS()
				defer peer.Close()
				transport := reader.grantClient.Transport.(*http.Transport)
				defer transport.CloseIdleConnections()
				if transport.Proxy != nil || transport.TLSClientConfig.InsecureSkipVerify || transport.TLSClientConfig.ServerName != "identity" || reader.grantEndpoint != "https://identity:3343/v1/internal/browser/owner-session" {
					t.Fatal("unsafe grant transport")
				}
				transport.DialContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
					if addr != "identity:3343" {
						return nil, fmt.Errorf("unexpected dial: %s", addr)
					}
					return (&net.Dialer{}).DialContext(ctx, network, peer.Listener.Addr().String())
				}
			}
			for _, op := range operations {
				var actor principal
				var standing string
				var status int
				switch op.role {
				case "merchant", "operator":
					actor, standing, status = reader.agreementPrincipal(t.Context(), grant, agreementOperation(op.operation))
				default:
					actor, status = reader.readOperation(t.Context(), grant, op.role, op.operation)
				}
				want := http.StatusServiceUnavailable
				if mode == "trusted" {
					want = 200
				}
				if mode == "revoked" {
					want = 401
				}
				if status != want {
					t.Fatalf("%s status %d want %d", op.operation, status, want)
				}
				if want == 200 {
					if actor.ActorID != "actor-a" || actor.Role != op.role {
						t.Fatal("wrong owner principal")
					}
					if (op.role == "merchant" || op.role == "operator") && standing != "Bearer "+delegated {
						t.Fatal("wrong delegated grant")
					}
				} else if actor.ActorID != "" || standing != "" {
					t.Fatal("failed verification disclosed authority")
				}
			}
			expected := int32(0)
			if mode == "trusted" || mode == "redirect" || mode == "revoked" {
				expected = int32(len(operations))
			}
			if calls.Load() != expected || nativeCalls.Load() != 0 {
				t.Fatalf("private=%d want=%d native=%d", calls.Load(), expected, nativeCalls.Load())
			}
		})
	}
}

// Readiness proves reachability of the same resolver, including its TLS
// trust and rejection contract. It never obtains a credential or proves a
// user's authority or financial readiness.
func TestGrantReadinessRequiresExactUnauthenticatedDenial(t *testing.T) {
	for _, mode := range []string{"valid", "wrong-dns", "untrusted", "redirect", "success", "missing", "wrong-realm", "extra-field", "cacheable", "encoded-identity", "absent"} {
		t.Run(mode, func(t *testing.T) {
			var nativeCalls atomic.Int32
			native := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				nativeCalls.Add(1)
				w.WriteHeader(200)
			}))
			defer native.Close()
			reader, err := newIdentityReader("http://identity:3302", true)
			if err != nil {
				t.Fatal(err)
			}
			reader.endpoint = native.URL + sessionPath
			if mode != "absent" {
				dns := "identity"
				if mode == "wrong-dns" {
					dns = "foreign"
				}
				ca, pair := grantVerifierFixture(t, dns)
				if mode == "untrusted" {
					ca, _ = grantVerifierFixture(t, "identity")
				}
				reader, err = reader.withGrantVerifier(ca, true, true)
				if err != nil {
					t.Fatal(err)
				}
				peer := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					if r.Method != "GET" || r.URL.Path != "/v1/internal/browser/owner-session" || r.Header.Get("X-Bthwani-Owner-Operation") != "getCurrentCustomerWalletBalance" ||
						r.Header.Get("Authorization") != "" || r.Header.Get("Origin") != "" || r.Header.Get("Cookie") != "" || r.TLS == nil {
						t.Error("readiness sent wrong request or credentials")
					}
					w.Header().Set("Content-Type", "application/json")
					w.Header().Set("Cache-Control", "no-store")
					w.Header().Set("WWW-Authenticate", "Bearer realm=\"identity\"")
					status, body := 401, "{\"error\":\"UNAUTHORIZED\"}"
					switch mode {
					case "redirect":
						http.Redirect(w, r, native.URL, 302)
						return
					case "success":
						status, body = 200, "{}"
					case "missing":
						status, body = 404, "{}"
					case "wrong-realm":
						w.Header().Set("WWW-Authenticate", "Bearer realm=\"other\"")
					case "extra-field":
						body = "{\"error\":\"UNAUTHORIZED\",\"actorId\":\"foreign\"}"
					case "cacheable":
						w.Header().Set("Cache-Control", "public")
					case "encoded-identity":
						w.Header().Set("Content-Encoding", "identity")
					}
					w.WriteHeader(status)
					fmt.Fprint(w, body)
				}))
				peer.TLS = &tls.Config{MinVersion: tls.VersionTLS12, Certificates: []tls.Certificate{pair}}
				peer.StartTLS()
				defer peer.Close()
				transport := reader.grantClient.Transport.(*http.Transport)
				defer transport.CloseIdleConnections()
				transport.DialContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
					if addr != "identity:3343" {
						return nil, fmt.Errorf("unexpected dial %s", addr)
					}
					return (&net.Dialer{}).DialContext(ctx, network, peer.Listener.Addr().String())
				}
			}
			err = reader.checkGrantReadiness(t.Context())
			if (err == nil) != (mode == "valid") {
				t.Fatalf("readiness %s: %v", mode, err)
			}
			if nativeCalls.Load() != 0 {
				t.Fatal("readiness used native fallback")
			}
		})
	}
}

func TestBrowserHealthChecksGrantResolverOnlyWhenConfigured(t *testing.T) {
	for _, mode := range []string{"native-only", "direct-ready", "direct-unavailable", "direct-owner-unavailable"} {
		t.Run(mode, func(t *testing.T) {
			var resolverCalls, healthCalls atomic.Int32
			peer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/health" {
					healthCalls.Add(1)
					if mode == "direct-owner-unavailable" {
						w.WriteHeader(503)
						return
					}
					w.Header().Set("Content-Type", "application/json")
					w.Header().Set("Cache-Control", "no-store")
					fmt.Fprint(w, "{\"status\":\"ok\"}")
					return
				}
				resolverCalls.Add(1)
				if r.URL.Path != "/v1/internal/browser/owner-session" || r.Header.Get("Authorization") != "" {
					t.Error("wrong health resolver request")
				}
				if mode == "direct-unavailable" {
					w.WriteHeader(404)
					return
				}
				w.Header().Set("Content-Type", "application/json")
				w.Header().Set("Cache-Control", "no-store")
				w.Header().Set("WWW-Authenticate", "Bearer realm=\"identity\"")
				w.WriteHeader(401)
				fmt.Fprint(w, "{\"error\":\"UNAUTHORIZED\"}")
			}))
			defer peer.Close()
			origins := "http://customer.bthwani.localhost:8081"
			if mode == "native-only" {
				origins = ""
			}
			dsh := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != "/health" || r.Header.Get("Authorization") != "" {
					t.Error("wrong DSH readiness request")
				}
				w.Header().Set("Content-Type", "application/json")
				w.Header().Set("Cache-Control", "no-store")
				fmt.Fprint(w, "{\"service\":\"dsh\",\"status\":\"ok\"}")
			}))
			defer dsh.Close()
			db := sql.OpenDB(ownerRowFixture{values: []driver.Value{true}})
			defer db.Close()
			h, err := NewHandler(db, peer.URL, dsh.URL, false, origins, "")
			if err != nil {
				t.Fatal(err)
			}
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, httptest.NewRequest("GET", "/health", nil))
			want, wantResolver, wantHealth := 200, 1, 1
			switch mode {
			case "native-only":
				wantResolver = 0
			case "direct-unavailable":
				want, wantHealth = 503, 0
			case "direct-owner-unavailable":
				want = 503
			}
			if rec.Code != want || int(resolverCalls.Load()) != wantResolver || int(healthCalls.Load()) != wantHealth || rec.Header().Get("Cache-Control") != "no-store" {
				t.Fatalf("health status=%d resolver=%d owner=%d", rec.Code, resolverCalls.Load(), healthCalls.Load())
			}
		})
	}
}

func TestAgreementPrincipalOperationAndReceiptAdmission(t *testing.T) {
	native := "Bearer " + base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{4}, 32))
	grant := "Bearer " + base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{7}, 68))
	delegated := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{8}, 68))
	for _, op := range []agreementOperation{merchantReview, merchantDecision, financeReview, financeProposal, financeDecision} {
		stage, _ := op.stage()
		role := "merchant"
		if stage == financeStage {
			role = "operator"
		}
		for _, mode := range []string{"native", "grant", "foreign-role", "same-grant", "missing-standing", "expired", "wrong-permission", "invalid-operation-native", "invalid-operation-grant"} {
			t.Run(string(op)+"/"+mode, func(t *testing.T) {
				var calls atomic.Int32
				peer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					calls.Add(1)
					w.Header().Set("Cache-Control", "no-store")
					w.Header().Set("Content-Type", "application/json")
					actorRole := role
					if mode == "foreign-role" {
						actorRole = "captain"
					}
					expiry := time.Now().Add(time.Minute)
					if mode == "expired" {
						expiry = time.Now().Add(-time.Minute)
					}
					if r.URL.Path == financePermissionPath && mode == "native" && role == "operator" {
						fmt.Fprint(w, `{"actorId":"actor-a","permission":"finance"}`)
						return
					}
					if r.URL.Path == sessionPath && mode == "native" {
						fmt.Fprintf(w, `{"actorId":"actor-a","role":%q,"sessionExpiresAt":%q}`, actorRole, expiry.UTC().Format(time.RFC3339Nano))
						return
					}
					if r.URL.Path != "/v1/internal/browser/owner-session" || r.Header.Get("X-Bthwani-Owner-Operation") != string(op) {
						t.Error("unexpected owner dispatch")
						w.WriteHeader(500)
						return
					}
					extra := ""
					if mode != "missing-standing" {
						value := delegated
						if mode == "same-grant" {
							value = strings.TrimPrefix(grant, "Bearer ")
						}
						extra += fmt.Sprintf(",\"standingGrant\":%q", value)
					}
					if mode == "wrong-permission" {
						extra += `,"permission":"hr"`
					} else if role == "operator" {
						extra += `,"permission":"finance"`
					}
					fmt.Fprintf(w, `{"actorId":"actor-a","role":%q,"sessionExpiresAt":%q%s}`, actorRole, expiry.UTC().Format(time.RFC3339Nano), extra)
				}))
				defer peer.Close()
				reader, err := newIdentityReader(peer.URL, false)
				if err != nil {
					t.Fatal(err)
				}
				auth, operation := grant, op
				want, wantCalls := http.StatusServiceUnavailable, int32(1)
				switch mode {
				case "native":
					auth, want = native, http.StatusOK
					if stage == financeStage {
						wantCalls = 3
					}
				case "grant":
					want = http.StatusOK
				case "invalid-operation-native":
					auth = native
					fallthrough
				case "invalid-operation-grant":
					operation, want, wantCalls = agreementOperation("uncontracted"), http.StatusUnauthorized, 0
				}
				actor, standing, status := reader.agreementPrincipal(t.Context(), auth, operation)
				if status != want || calls.Load() != wantCalls {
					t.Fatalf("status=%d calls=%d want=%d/%d", status, calls.Load(), want, wantCalls)
				}
				if status == http.StatusOK {
					expected := auth
					if mode == "grant" {
						expected = "Bearer " + delegated
					}
					if actor.ActorID != "actor-a" || actor.Role != role || standing != expected {
						t.Fatal("incorrect admitted owner scope")
					}
				} else if actor != (principal{}) || standing != "" {
					t.Fatal("denied operation exposed authority")
				}
			})
		}
	}
}
