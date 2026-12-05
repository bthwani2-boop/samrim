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
			h, err := NewHandler(new(sql.DB), id, dsh, tc.container, nil, tc.origin, tc.ca)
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
				case "merchant":
					actor, standing, status = reader.merchantAgreement(t.Context(), grant, op.operation)
				case "operator":
					actor, standing, status = reader.financeAgreement(t.Context(), grant, agreementOperation(op.operation))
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
