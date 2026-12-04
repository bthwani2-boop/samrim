package session

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
)

const standingBearer = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"

const standingDocument = "{\"actorId\":\"fixture-actor\",\"status\":\"APPROVED\",\"version\":1}"

func assertStandingOwnerRequest(t *testing.T, r *http.Request) {
	t.Helper()
	if r.Method != http.MethodGet || r.URL.RequestURI() != "/v1/actors/me/captain-eligibility" {
		t.Errorf("unexpected owner request: %s %s", r.Method, r.URL.RequestURI())
	}
	for name, want := range map[string]string{
		"Authorization":   "Bearer " + standingBearer,
		"Accept":          "application/json",
		"Accept-Encoding": "identity",
		"Cache-Control":   "no-store",
	} {
		values := r.Header.Values(name)
		if len(values) != 1 || values[0] != want {
			t.Errorf("incorrect %s metadata", name)
		}
	}
}

func newStandingFixture(t *testing.T, handle http.HandlerFunc) *CaptainStandingHTTP {
	t.Helper()
	server := httptest.NewServer(handle)
	t.Cleanup(server.Close)
	peer, err := NewCaptainStandingHTTP(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(peer.client.CloseIdleConnections)
	return peer
}

func TestCaptainStandingOwnerRepresentation(t *testing.T) {
	denied, unavailable := ErrCaptainStandingNotApproved, ErrCaptainStandingOwnerUnavailable
	replace := func(old, new string) string { return strings.Replace(standingDocument, old, new, 1) }
	cases := []struct {
		name    string
		body    string
		status  int
		headers http.Header
		want    error
	}{
		{"same actor approved", standingDocument, 200, nil, nil},
		{"utf8 media", standingDocument, 200, http.Header{"Content-Type": {"application/json; charset=UTF-8"}}, nil},
		{"exact byte limit", standingDocument + strings.Repeat(" ", 4096-len(standingDocument)), 200, nil, nil},
		{"foreign actor", replace("fixture-actor", "other-actor"), 200, nil, unavailable},
		{"pending", replace("APPROVED", "PENDING"), 200, nil, unavailable},
		{"suspended", replace("APPROVED", "SUSPENDED"), 200, nil, unavailable},
		{"revoked", replace("APPROVED", "REVOKED"), 200, nil, unavailable},
		{"last active version", replace("\"version\":1", "\"version\":9007199254740989"), 200, nil, nil},
		{"reserved suspension version", replace("\"version\":1", "\"version\":9007199254740990"), 200, nil, unavailable},
		{"reserved revocation version", replace("\"version\":1", "\"version\":9007199254740991"), 200, nil, unavailable},
		{"unsafe version", replace("\"version\":1", "\"version\":9007199254740992"), 200, nil, unavailable},
		{"zero version", replace("\"version\":1", "\"version\":0"), 200, nil, unavailable},
		{"negative version", replace("\"version\":1", "\"version\":-1"), 200, nil, unavailable},
		{"null version", replace("\"version\":1", "\"version\":null"), 200, nil, unavailable},
		{"string version", replace("\"version\":1", "\"version\":\"1\""), 200, nil, unavailable},
		{"overflow version", replace("\"version\":1", "\"version\":9223372036854775808"), 200, nil, unavailable},
		{"missing version", replace(",\"version\":1", ""), 200, nil, unavailable},
		{"duplicate status", replace("\"status\":", "\"status\":\"REVOKED\",\"status\":"), 200, nil, unavailable},
		{"duplicate actor", replace("\"actorId\":", "\"actorId\":\"other-actor\",\"actorId\":"), 200, nil, unavailable},
		{"duplicate version", replace("\"version\":1", "\"version\":0,\"version\":1"), 200, nil, unavailable},
		{"wrong member case", replace("\"actorId\"", "\"ActorId\""), 200, nil, unavailable},
		{"unknown member", strings.TrimSuffix(standingDocument, "}") + ",\"extra\":true}", 200, nil, unavailable},
		{"trailing JSON", standingDocument + "{}", 200, nil, unavailable},
		{"invalid UTF8", standingDocument + string([]byte{0xff}), 200, nil, unavailable},
		{"empty body", "", 200, nil, unavailable},
		{"oversize body", standingDocument + strings.Repeat(" ", 4097-len(standingDocument)), 200, nil, unavailable},
		{"oversize length", standingDocument, 200, http.Header{"Content-Length": {"4097"}}, unavailable},
		{"truncated body", standingDocument, 200, http.Header{"Content-Length": {"100"}}, unavailable},
		{"duplicate media", standingDocument, 200, http.Header{"Content-Type": {"application/json", "application/json"}}, unavailable},
		{"non JSON media", standingDocument, 200, http.Header{"Content-Type": {"text/html"}}, unavailable},
		{"wrong charset", standingDocument, 200, http.Header{"Content-Type": {"application/json; charset=latin1"}}, unavailable},
		{"duplicate charset", standingDocument, 200, http.Header{"Content-Type": {"application/json; charset=utf-8; charset=utf-8"}}, unavailable},
		{"extended charset", standingDocument, 200, http.Header{"Content-Type": {"application/json; charset*=utf-8''utf-8"}}, unavailable},
		{"trailing separator", standingDocument, 200, http.Header{"Content-Type": {"application/json;"}}, unavailable},
		{"ambiguous denial", `{"error":"FORBIDDEN"}`, 403, http.Header{"Content-Type": {"application/json; charset=utf-8; charset=utf-8"}}, unavailable},
		{"unexpected media parameter", standingDocument, 200, http.Header{"Content-Type": {"application/json; boundary=other"}}, unavailable},
		{"missing cache control", standingDocument, 200, http.Header{"Cache-Control": nil}, unavailable},
		{"cacheable", standingDocument, 200, http.Header{"Cache-Control": {"public"}}, unavailable},
		{"ASCII case-insensitive cache", standingDocument, 200, http.Header{"Cache-Control": {"NO-STORE"}}, nil},
		{"Unicode cache case fold", standingDocument, 200, http.Header{"Cache-Control": {"no-\u017ftore"}}, unavailable},
		{"Unicode cache leading whitespace", standingDocument, 200, http.Header{"Cache-Control": {"\u00a0no-store"}}, unavailable},
		{"Unicode cache trailing whitespace", standingDocument, 200, http.Header{"Cache-Control": {"no-store\u2003"}}, unavailable},
		{"Unicode cache denial", `{"error":"FORBIDDEN"}`, 403, http.Header{"Cache-Control": {"no-\u017ftore"}}, unavailable},
		{"Unicode whitespace in denial", `{"error":"CAPTAIN_NOT_ELIGIBLE"}`, 403, http.Header{"Cache-Control": {"no-store\u00a0"}}, unavailable},
		{"directive list outside owner profile", standingDocument, 200, http.Header{"Cache-Control": {"no-store, public"}}, unavailable},
		{"Unicode media whitespace", standingDocument, 200, http.Header{"Content-Type": {"application/json;\u00a0charset=utf-8"}}, unavailable},
		{"duplicate cache control", standingDocument, 200, http.Header{"Cache-Control": {"no-store", "no-store"}}, unavailable},
		{"encoded", standingDocument, 200, http.Header{"Content-Encoding": {"gzip"}}, unavailable},
		{"owner not eligible", `{"error":"CAPTAIN_NOT_ELIGIBLE"}`, 403, nil, denied},
		{"owner forbidden", `{"error":"FORBIDDEN"}`, 403, nil, denied},
		{"malformed owner denial", standingDocument, 403, nil, unavailable},
		{"bare denial", "", 403, nil, unavailable},
		{"wrong denial code", `{"error":"OWNER_UNAVAILABLE"}`, 403, nil, unavailable},
		{"duplicate denial code", `{"error":"FORBIDDEN","error":"FORBIDDEN"}`, 403, nil, unavailable},
		{"extra denial member", `{"error":"FORBIDDEN","extra":true}`, 403, nil, unavailable},
		{"cacheable denial", `{"error":"CAPTAIN_NOT_ELIGIBLE"}`, 403, http.Header{"Cache-Control": {"public"}}, unavailable},
		{"wrong denial media", `{"error":"FORBIDDEN"}`, 403, http.Header{"Content-Type": {"text/plain"}}, unavailable},
		{"owner not found", standingDocument, 404, nil, unavailable},
		{"owner unauthorized", standingDocument, 401, nil, unavailable},
		{"owner outage", standingDocument, 503, nil, unavailable},
		{"redirect refused", standingDocument, 302, http.Header{"Location": {"/redirected"}}, unavailable},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var calls atomic.Int32
			peer := newStandingFixture(t, func(w http.ResponseWriter, r *http.Request) {
				calls.Add(1)
				assertStandingOwnerRequest(t, r)
				w.Header().Set("Cache-Control", "no-store")
				w.Header().Set("Content-Type", "application/json")
				for key, values := range tc.headers {
					w.Header()[key] = values
				}
				w.WriteHeader(tc.status)
				_, _ = io.WriteString(w, tc.body)
			})
			if got := peer.Approved(t.Context(), standingBearer, "fixture-actor"); !errors.Is(got, tc.want) {
				t.Fatalf("approval error = %v; want %v", got, tc.want)
			}
			if calls.Load() != 1 {
				t.Fatalf("expected exactly one request, got %d", calls.Load())
			}
		})
	}
}

func TestCaptainStandingOwnerTrailers(t *testing.T) {
	for _, field := range []string{"Cache-Control", "Content-Type", "Content-Encoding", "X-Owner-Diagnostic"} {
		for _, announced := range []bool{true, false} {
			mode := "unannounced"
			if announced {
				mode = "announced"
			}
			t.Run(field+"/"+mode, func(t *testing.T) {
				peer := newStandingFixture(t, func(w http.ResponseWriter, r *http.Request) {
					assertStandingOwnerRequest(t, r)
					w.Header().Set("Cache-Control", "no-store")
					w.Header().Set("Content-Type", "application/json")
					if announced {
						w.Header().Set("Trailer", field)
					}
					w.WriteHeader(http.StatusOK)
					w.(http.Flusher).Flush()
					_, _ = io.WriteString(w, standingDocument)
					key := field
					if !announced {
						key = http.TrailerPrefix + field
					}
					w.Header().Set(key, "fixture")
				})
				var want error
				if field != "X-Owner-Diagnostic" {
					want = ErrCaptainStandingOwnerUnavailable
				}
				if got := peer.Approved(t.Context(), standingBearer, "fixture-actor"); !errors.Is(got, want) {
					t.Fatalf("approval error = %v; want %v", got, want)
				}
			})
		}
	}
}

func TestCaptainStandingInvalidInputsAndOrigins(t *testing.T) {
	var calls atomic.Int32
	peer := newStandingFixture(t, func(http.ResponseWriter, *http.Request) { calls.Add(1) })
	for _, tc := range []struct{ bearer, actor string }{
		{"", "fixture-actor"}, {" fixture-bearer", "fixture-actor"}, {"fixture bearer", "fixture-actor"},
		{"fixture\tbearer", "fixture-actor"}, {"fixture-bearer", "fixture-actor"}, {standingBearer, ""},
	} {
		if err := peer.Approved(t.Context(), tc.bearer, tc.actor); !errors.Is(err, ErrCaptainStandingNotApproved) {
			t.Fatalf("invalid input admitted: %v", err)
		}
	}
	var missing *CaptainStandingHTTP
	if err := missing.Approved(t.Context(), standingBearer, "fixture-actor"); !errors.Is(err, ErrCaptainStandingOwnerUnavailable) {
		t.Fatal(err)
	}
	if calls.Load() != 0 {
		t.Fatal("invalid input reached the owner")
	}
	for _, origin := range []string{
		"", "https://dsh:3344", "http://example.invalid:3344", "http://localhost:0",
		"http://127.0.0.1:65536", "http://127.0.0.1:3344/path", "http://127.0.0.1:3344?",
		"http://127.0.0.1:3344#", "http://fixture@127.0.0.1:3344", "file:///fixture",
	} {
		t.Run(origin, func(t *testing.T) {
			if p, e := NewCaptainStandingHTTP(origin); e == nil || p != nil {
				t.Fatal("unsafe local origin admitted")
			}
		})
	}
}

func TestCaptainStandingOwnerTLS(t *testing.T) {
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		assertStandingOwnerRequest(t, r)
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, standingDocument)
	}))
	t.Cleanup(server.Close)
	anchor := filepath.Join(t.TempDir(), "owner-ca.pem")
	if err := os.WriteFile(anchor, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: server.Certificate().Raw}), 0600); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ origin, ca string }{
		{"https://dsh:3344", ""}, {"https://dsh:3344", anchor + ".absent"},
		{"http://dsh:3344", anchor}, {"https://dsh:443", anchor},
		{"https://dsh:3344/path", anchor}, {"https://other.invalid:3344", anchor},
	} {
		if p, e := NewContainerCaptainStandingHTTP(tc.origin, tc.ca); e == nil || p != nil {
			t.Fatal("unsafe private owner configuration admitted")
		}
	}
	owner, err := NewContainerCaptainStandingHTTP("https://dsh:3344", anchor)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(owner.client.CloseIdleConnections)
	transport, ok := owner.client.Transport.(*http.Transport)
	if !ok || transport.Proxy != nil || !transport.DisableCompression || transport.TLSClientConfig == nil ||
		transport.TLSClientConfig.InsecureSkipVerify || transport.TLSClientConfig.MinVersion < tls.VersionTLS12 ||
		transport.TLSClientConfig.RootCAs == nil || owner.endpoint != "https://dsh:3344/v1/actors/me/captain-eligibility" {
		t.Fatal("private owner trust boundary is not explicit")
	}
	for _, name := range []string{"trusted", "wrong root", "wrong hostname"} {
		t.Run(name, func(t *testing.T) {
			config := transport.TLSClientConfig.Clone()
			var want error
			switch name {
			case "wrong root":
				config.RootCAs = x509.NewCertPool()
				want = ErrCaptainStandingOwnerUnavailable
			case "wrong hostname":
				config.ServerName = "wrong.invalid"
				want = ErrCaptainStandingOwnerUnavailable
			}
			p, e := newCaptainStandingHTTP(server.URL, config)
			if e != nil {
				t.Fatal(e)
			}
			t.Cleanup(p.client.CloseIdleConnections)
			if e = p.Approved(t.Context(), standingBearer, "fixture-actor"); !errors.Is(e, want) {
				t.Fatalf("TLS approval error = %v; want %v", e, want)
			}
		})
	}
}

func TestCaptainStandingOwnerCancellationAndDisconnect(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { t.Error("cancelled request reached owner") }))
	peer, err := NewCaptainStandingHTTP(server.URL)
	if err != nil {
		server.Close()
		t.Fatal(err)
	}
	t.Cleanup(peer.client.CloseIdleConnections)
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if got := peer.Approved(ctx, standingBearer, "fixture-actor"); !errors.Is(got, ErrCaptainStandingOwnerUnavailable) {
		t.Fatalf("cancelled owner read = %v", got)
	}
	server.Close()
	if got := peer.Approved(t.Context(), standingBearer, "fixture-actor"); !errors.Is(got, ErrCaptainStandingOwnerUnavailable) {
		t.Fatalf("disconnected owner read = %v", got)
	}
}
