package wallet

import (
	"bytes"
	"compress/gzip"
	"context"
	"database/sql"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestOwnerTransportRejectsAmbientProxy(t *testing.T) {
	// Start a fresh test process because Go caches the ambient proxy config.
	const child = "BTHWANI_TEST_OWNER_PROXY_CHILD"
	if os.Getenv(child) != "1" {
		cmd := exec.CommandContext(t.Context(), os.Args[0], "-test.run=^TestOwnerTransportRejectsAmbientProxy$", "-test.v")
		cmd.Env = append(os.Environ(), child+"=1")
		if output, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("isolated owner transport failed: %v\n%s", err, output)
		}
		return
	}
	var proxied atomic.Int32
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		proxied.Add(1)
		w.WriteHeader(http.StatusBadGateway)
	}))
	defer proxy.Close()
	t.Setenv("HTTP_PROXY", proxy.URL)
	t.Setenv("http_proxy", proxy.URL)
	t.Setenv("NO_PROXY", "")
	t.Setenv("no_proxy", "")
	t.Setenv("REQUEST_METHOD", "")
	const session = `{"actorId":"merchant-one","role":"merchant","sessionExpiresAt":"2099-01-01T00:00:00Z"}`
	const standing = `{"actorId":"merchant-one","stores":[{"id":"store-a","name":"Shop","relation":"DIRECT","published":true}]}`
	token := "Bearer " + base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{6}, 32))
	var ownerCalls atomic.Int32
	owner := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != token {
			t.Error("missing synthetic session")
		}
		ownerCalls.Add(1)
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		switch r.URL.Path {
		case "/v1/sessions/current":
			_, _ = w.Write([]byte(session))
		case "/v1/stores/mine":
			_, _ = w.Write([]byte(standing))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer owner.Close()
	reader, err := newIdentityReader("http://identity:3302", true)
	if err != nil {
		t.Fatal(err)
	}
	transport := reader.client.Transport
	if transport == nil {
		transport = http.DefaultTransport
	}
	tr, ok := transport.(*http.Transport)
	if !ok {
		t.Fatal("expected native HTTP transport")
	}
	// Map only the admitted container hostnames to a real local socket.
	// Keep the actual transport's proxy decision, but prevent external DNS/dials.
	tr = tr.Clone()
	defer tr.CloseIdleConnections()
	ownerAddr := strings.TrimPrefix(owner.URL, "http://")
	proxyAddr := strings.TrimPrefix(proxy.URL, "http://")
	tr.DialContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
		switch addr {
		case "identity:3302", "dsh:8080":
			addr = ownerAddr
		case proxyAddr:
		default:
			return nil, &net.AddrError{Err: "unexpected isolated destination", Addr: addr}
		}
		return (&net.Dialer{}).DialContext(ctx, network, addr)
	}
	reader.client = &http.Client{Transport: tr, Timeout: reader.client.Timeout, CheckRedirect: reader.client.CheckRedirect}
	actor, status := reader.readOperation(t.Context(), token, "merchant", "")
	relation, standingStatus := ownedStoreRelation(t.Context(), reader.client, "http://dsh:8080", token, "merchant-one", "store-a", true)
	if status != http.StatusOK || actor.ActorID != "merchant-one" ||
		standingStatus != http.StatusOK || relation != "DIRECT" || ownerCalls.Load() != 2 || proxied.Load() != 0 {
		t.Fatalf("owner transport escaped direct routing: session=%d standing=%d direct=%d proxied=%d", status, standingStatus, ownerCalls.Load(), proxied.Load())
	}
}

func TestOwnerReadRejectsInvalidTransportInputs(t *testing.T) {
	token := "Bearer " + base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{4}, 32))
	if _, status := (identityReader{}).readOperation(t.Context(), token, "customer", ""); status != 503 {
		t.Fatal(status)
	}
	if _, status := (identityReader{}).readOperation(t.Context(), "invalid", "customer", ""); status != 401 {
		t.Fatal(status)
	}
	reader, err := newIdentityReader("http://127.0.0.1:1", false)
	if err != nil {
		t.Fatal(err)
	}
	reader.endpoint = "http://["
	if _, status := reader.readOperation(t.Context(), token, "customer", ""); status != 503 {
		t.Fatal(status)
	}
	for _, tc := range []struct {
		name, body string
		stream     bool
	}{
		{"oversize advertised", strings.Repeat("a", 4097), false},
		{"oversize streamed", strings.Repeat("a", 4097), true},
		{"invalid unicode", `{"actorId":"operator-\ud800","role":"customer","sessionExpiresAt":"2099-01-01T00:00:00Z"}`, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			owner := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Cache-Control", "no-store")
				w.Header().Set("Content-Type", "application/json")
				if tc.stream {
					w.(http.Flusher).Flush()
				}
				_, _ = w.Write([]byte(tc.body))
			}))
			defer owner.Close()
			reader, err := newIdentityReader(owner.URL, false)
			if err != nil {
				t.Fatal(err)
			}
			if actor, status := reader.readOperation(t.Context(), token, "customer", ""); status != 503 || actor.ActorID != "" {
				t.Fatalf("invalid response admitted %v %d", actor, status)
			}
		})
	}
}

func TestOwnerJSONWireAdmission(t *testing.T) {
	const body = `{"actorId":"wallet-one","role":"customer","sessionExpiresAt":"2099-01-01T00:00:00Z"}`
	token := "Bearer " + base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{4}, 32))
	for _, encoding := range []string{"", "identity", "IDENTITY", "unknown", "gzip", "identity, unknown"} {
		t.Run("encoding="+encoding, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				w.Header().Set("Cache-Control", "no-store")
				if encoding != "" {
					w.Header().Set("Content-Encoding", encoding)
				}
				_, _ = w.Write([]byte(body))
			}))
			defer server.Close()
			reader, err := newIdentityReader(server.URL, false)
			if err != nil {
				t.Fatal(err)
			}
			_, status := reader.readOperation(t.Context(), token, "customer", "")
			want := http.StatusServiceUnavailable
			if encoding == "" {
				want = http.StatusOK
			}
			if status != want {
				t.Fatalf("encoding %q: status=%d want=%d", encoding, status, want)
			}
		})
	}
}

func TestOwnerJSONMediaAdmission(t *testing.T) {
	const body = `{"actorId":"wallet-one","role":"customer","sessionExpiresAt":"2099-01-01T00:00:00Z"}`
	token := "Bearer " + base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{4}, 32))
	for _, tc := range []struct {
		name, media string
		want        int
	}{
		{"plain", "application/json", 200},
		{"quoted utf8", "Application/JSON; Charset=\"UTF-8\"", 200},
		{"duplicate charset", "application/json; charset=utf-8; charset=utf-8", 503},
		{"extended charset", "application/json; charset*=utf-8''utf-8", 503},
		{"trailing separator", "application/json;", 503},
		{"non HTTP whitespace", "\u00a0application/json", 503},
		{"Unicode whitespace after equals", "application/json; charset=\u00a0utf-8", 503},
		{"Unicode whitespace at end", "application/json; charset=utf-8\u00a0", 503},
		{"ASCII OWS", "Application/JSON \t;\tCharset \t=\t\"UTF-8\" ", 200},
	} {
		t.Run(tc.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Content-Type", tc.media)
				w.Header().Set("Cache-Control", "no-store")
				_, _ = io.WriteString(w, body)
			}))
			defer server.Close()
			reader, err := newIdentityReader(server.URL, false)
			if err != nil {
				t.Fatal(err)
			}
			_, status := reader.readOperation(t.Context(), token, "customer", "")
			if status != tc.want {
				t.Fatalf("status=%d want=%d", status, tc.want)
			}
		})
	}
}

func TestOwnerJSONNormalizedFrame(t *testing.T) {
	const body = "{}"
	for _, tc := range []struct {
		name, payload string
		length        int64
		transfer      []string
		uncompressed  bool
		want          bool
	}{
		{"exact", body, 2, nil, false, true},
		{"unknown", body, -1, nil, false, true},
		{"chunked", body, -1, []string{"chunked"}, false, true},
		{"zero", body, 0, nil, false, false},
		{"short", body, 1, nil, false, false},
		{"long", body, 3, nil, false, false},
		{"contradictory", body, 2, []string{"chunked"}, false, false},
		{"unsupported transfer", body, -1, []string{"gzip"}, false, false},
		{"decoded", body, -1, nil, true, false},
		{"null", "null", 4, nil, false, false},
		{"array", "[]", 2, nil, false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			response := &http.Response{
				Header:        http.Header{"Content-Type": []string{"application/json"}, "Cache-Control": []string{"no-store"}},
				Body:          io.NopCloser(strings.NewReader(tc.payload)),
				ContentLength: tc.length, TransferEncoding: tc.transfer, Uncompressed: tc.uncompressed,
			}
			defer response.Body.Close()
			var dst struct{}
			if err := decodeBoundedOwnerReply(response, &dst, 8); (err == nil) != tc.want {
				t.Fatalf("frame acceptance=%t want=%t err=%v", err == nil, tc.want, err)
			}
		})
	}
}

func TestOwnerJSONRejectsActualCompressedHTTPAndRecovers(t *testing.T) {
	const body = `{"actorId":"wallet-one","role":"customer","sessionExpiresAt":"2099-01-01T00:00:00Z"}`
	token := "Bearer " + base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{4}, 32))
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Accept-Encoding") != "identity" || r.Header.Get("Cache-Control") != "no-store" || r.Header.Get("Authorization") != token {
			t.Error("unexpected authority transport metadata")
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		if calls.Add(1) == 1 {
			w.Header().Set("Content-Encoding", "gzip")
			writer := gzip.NewWriter(w)
			_, _ = writer.Write([]byte(body))
			_ = writer.Close()
			return
		}
		_, _ = w.Write([]byte(body))
	}))
	defer server.Close()
	reader, err := newIdentityReader(server.URL, false)
	if err != nil {
		t.Fatal(err)
	}
	if _, status := reader.readOperation(t.Context(), token, "customer", ""); status != http.StatusServiceUnavailable {
		t.Fatalf("compressed owner accepted: %d", status)
	}
	if actor, status := reader.readOperation(t.Context(), token, "customer", ""); status != http.StatusOK || actor.ActorID != "wallet-one" {
		t.Fatalf("plain recovery failed: %d", status)
	}
}

func TestOwnerRepresentationTrailers(t *testing.T) {
	token := "Bearer " + base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{4}, 32))
	for _, tc := range []struct {
		name, field, value string
		announced, reject  bool
	}{
		{"no trailers", "", "", false, false},
		{"optional metrics", "Server-Timing", "db;dur=1", true, false},
		{"announced media", "Content-Type", "text/plain", true, true},
		{"announced cache", "Cache-Control", "public", true, true},
		{"announced encoding", "Content-Encoding", "gzip", true, true},
		{"unannounced media", "Content-Type", "text/plain", false, true},
		{"unannounced cache", "Cache-Control", "public", false, true},
		{"unannounced encoding", "Content-Encoding", "gzip", false, true},
		{"announced challenge", "WWW-Authenticate", "Basic", true, true},
		{"unannounced challenge", "WWW-Authenticate", "Basic", false, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			// Exercise each boundary independently. In particular, a malformed
			// grant must fail even when both session observations are valid.
			for _, target := range []string{sessionPath, financePermissionPath, "/health", "/sandbox/v1/funding/cash-in-accepted-01"} {
				t.Run(target, func(t *testing.T) {
					owner := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
						w.Header().Set("Cache-Control", "no-store")
						w.Header().Set("Content-Type", "application/json")
						hasTrailer := r.URL.Path == target && tc.field != ""
						if hasTrailer && tc.announced {
							w.Header().Set("Trailer", tc.field)
						}
						var body string
						switch r.URL.Path {
						case sessionPath:
							body = "{\"actorId\":\"wallet-one\",\"role\":\"operator\",\"sessionExpiresAt\":\"2099-01-01T00:00:00Z\"}"
						case financePermissionPath:
							body = "{\"actorId\":\"wallet-one\",\"permission\":\"finance\"}"
						case "/health":
							body = "{\"status\":\"ok\"}"
						case "/sandbox/v1/funding/cash-in-accepted-01":
							body = "{\"reference\":\"cash-in-accepted-01\",\"actorId\":\"wallet-one\",\"purpose\":\"CUSTOMER_BALANCE_FUNDING\",\"amountYer\":\"17\",\"feeYer\":\"3\",\"currency\":\"YER\",\"status\":\"SUCCEEDED\"}"
						default:
							t.Errorf("unexpected route %s", r.URL.Path)
							w.WriteHeader(404)
							return
						}
						if hasTrailer {
							w.(http.Flusher).Flush()
						}
						_, _ = w.Write([]byte(body))
						if hasTrailer {
							field := tc.field
							if !tc.announced {
								field = http.TrailerPrefix + field
							}
							w.Header().Set(field, tc.value)
						}
					}))
					defer owner.Close()
					reader, err := newIdentityReader(owner.URL, false)
					if err != nil {
						t.Fatal(err)
					}
					wantStatus := http.StatusOK
					if tc.reject {
						wantStatus = http.StatusServiceUnavailable
					}
					switch target {
					case sessionPath:
						actor, status := reader.readNativePrincipal(t.Context(), token, "operator")
						if status != wantStatus || (tc.reject && actor.ActorID != "") || (!tc.reject && actor.ActorID != "wallet-one") {
							t.Fatalf("session status=%d actor=%+v", status, actor)
						}
					case financePermissionPath:
						actor, status := reader.readOperation(t.Context(), token, "operator", "")
						if status != wantStatus || (tc.reject && actor.ActorID != "") || (!tc.reject && actor.ActorID != "wallet-one") {
							t.Fatalf("grant status=%d actor=%+v", status, actor)
						}
					case "/health":
						if err := reader.checkHealth(t.Context()); (err != nil) != tc.reject {
							t.Fatalf("health rejection=%t err=%v", tc.reject, err)
						}
					default:
						if _, err := verifySandboxProviderEvidence(t.Context(), owner.URL, "cash-in-accepted-01", "wallet-one", 17, "customer"); (err != nil) != tc.reject {
							t.Fatalf("provider rejection=%t err=%v", tc.reject, err)
						}
					}
				})
			}
		})
	}
}

func TestOwnerTransportRejectsRedirectAndCancellation(t *testing.T) {
	token := "Bearer " + base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{4}, 32))
	var calls, redirected atomic.Int32
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		redirected.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer target.Close()
	owner := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		http.Redirect(w, r, target.URL, http.StatusTemporaryRedirect)
	}))
	reader, err := newIdentityReader(owner.URL, false)
	if err != nil {
		owner.Close()
		t.Fatal(err)
	}
	defer owner.Close()
	if p, status := reader.readOperation(t.Context(), token, "customer", ""); status != 503 || p.ActorID != "" || calls.Load() != 1 || redirected.Load() != 0 {
		t.Fatal("redirect escaped the direct owner boundary")
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if p, status := reader.readOperation(ctx, token, "customer", ""); status != 503 || p.ActorID != "" || calls.Load() != 1 {
		t.Fatal("cancelled owner read admitted or reached network")
	}
}

func TestOwnerDenialRepresentation(t *testing.T) {
	token := "Bearer " + base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{4}, 32))
	const session = "{\"actorId\":\"operator-a\",\"role\":\"operator\",\"sessionExpiresAt\":\"2099-01-01T00:00:00Z\"}"
	const challenge = "Bearer realm=\"identity\""
	for _, boundary := range []struct {
		name, path, field, unauthorized, forbidden string
		identity                                   bool
	}{
		{"session", sessionPath, "error", "UNAUTHORIZED", "", true},
		{"permission", financePermissionPath, "error", "UNAUTHORIZED", "FORBIDDEN", true},
		{"merchant standing", "/v1/stores/mine", "code", "UNAUTHENTICATED", "STORE_OPERATION_FORBIDDEN", false},
		{"financial standing", "/v1/operators/stores/store-a/financial-standing", "code", "UNAUTHENTICATED", "STORE_OPERATION_FORBIDDEN", false},
	} {
		for _, status := range []int{401, 403} {
			code := boundary.unauthorized
			if status == 403 {
				code = boundary.forbidden
			}
			body := fmt.Sprintf("{%q:%q}", boundary.field, code)
			validChallenge := ""
			if boundary.identity && status == 401 {
				validChallenge = challenge
			}
			want := status
			if code == "" {
				want = 503
			}
			for _, tc := range []struct {
				name, body, cache, media, encoding, challenge string
				want                                          int
			}{
				{"canonical", body, "no-store", "application/json; charset=utf-8", "", validChallenge, want},
				{"empty", "", "no-store", "application/json", "", validChallenge, 503},
				{"wrong code", fmt.Sprintf("{%q:%q}", boundary.field, "OWNER_UNAVAILABLE"), "no-store", "application/json", "", validChallenge, 503},
				{"wrong field", "{\"unexpected\":\"UNAUTHORIZED\"}", "no-store", "application/json", "", validChallenge, 503},
				{"unknown member", strings.TrimSuffix(body, "}") + ",\"detail\":\"unexpected\"}", "no-store", "application/json", "", validChallenge, 503},
				{"duplicate field", strings.TrimSuffix(body, "}") + fmt.Sprintf(",%q:%q}", boundary.field, code), "no-store", "application/json", "", validChallenge, 503},
				{"null", fmt.Sprintf("{%q:null}", boundary.field), "no-store", "application/json", "", validChallenge, 503},
				{"trailing body", body + " {}", "no-store", "application/json", "", validChallenge, 503},
				{"cached", body, "public", "application/json", "", validChallenge, 503},
				{"wrong media", body, "no-store", "text/html", "", validChallenge, 503},
				{"wrong charset", body, "no-store", "application/json; charset=iso-8859-1", "", validChallenge, 503},
				{"duplicate charset", body, "no-store", "application/json; charset=utf-8; charset=utf-8", "", validChallenge, 503},
				{"extended charset", body, "no-store", "application/json; charset*=utf-8''utf-8", "", validChallenge, 503},
				{"trailing separator", body, "no-store", "application/json;", "", validChallenge, 503},
				{"unknown media parameter", body, "no-store", "application/json; profile=unknown", "", validChallenge, 503},
				{"wrong encoding", body, "no-store", "application/json", "gzip", validChallenge, 503},
				{"reserved identity encoding", body, "no-store", "application/json", "identity", validChallenge, 503},
				{"oversize", strings.Repeat(" ", int(maxOwnerReplyLimit)) + body, "no-store", "application/json", "", validChallenge, 503},
			} {
				t.Run(fmt.Sprintf("%s/%d/%s", boundary.name, status, tc.name), func(t *testing.T) {
					owner := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
						w.Header().Set("Cache-Control", "no-store")
						w.Header().Set("Content-Type", "application/json")
						if boundary.path != sessionPath && r.URL.Path == sessionPath {
							_, _ = io.WriteString(w, session)
							return
						}
						if r.URL.Path != boundary.path {
							t.Errorf("unexpected path %s", r.URL.Path)
						}
						w.Header().Set("Cache-Control", tc.cache)
						w.Header().Set("Content-Type", tc.media)
						if tc.encoding != "" {
							w.Header().Set("Content-Encoding", tc.encoding)
						}
						if tc.challenge != "" {
							w.Header().Set("WWW-Authenticate", tc.challenge)
						}
						w.WriteHeader(status)
						_, _ = io.WriteString(w, tc.body)
					}))
					defer owner.Close()
					reader, err := newIdentityReader(owner.URL, false)
					if err != nil {
						t.Fatal(err)
					}
					var got int
					switch boundary.name {
					case "session":
						actor, result := reader.readNativePrincipal(t.Context(), token, "operator")
						got = result
						if actor != (principal{}) {
							t.Fatal("rejection disclosed principal")
						}
					case "permission":
						actor, result := reader.readOperation(t.Context(), token, "operator", "")
						got = result
						if actor != (principal{}) {
							t.Fatal("rejection disclosed grant")
						}
					case "merchant standing":
						relation, result := ownedStoreRelation(t.Context(), reader.client, owner.URL, token, "merchant-a", "store-a", false)
						got = result
						if relation != "" {
							t.Fatal("rejection disclosed relation")
						}
					case "financial standing":
						standing, result := financeStoreStanding(t.Context(), reader.client, owner.URL, token, "operator-a", "store-a", false)
						got = result
						if standing != (financialStanding{}) {
							t.Fatal("rejection disclosed standing")
						}
					}
					if got != tc.want {
						t.Fatalf("owner classification=%d want=%d", got, tc.want)
					}
				})
			}
		}
	}
}

func TestOwnerControlTokensUseASCII(t *testing.T) {
	for _, contract := range []ownerDocumentContract{
		identitySessionDocument, identityFinanceDocument, dshStandingDocument,
		identityHealthDocument, dshHealthDocument, dshCaptainStandingDocument, sandboxProviderDocument,
	} {
		t.Run(fmt.Sprint(contract), func(t *testing.T) {
			for _, tc := range []struct {
				name, cache, media, encoding string
				accept                       bool
			}{
				{"canonical", "no-store", "application/json", "", true},
				{"ASCII case", "NO-STORE", "APPLICATION/JSON; CHARSET=UTF-8", "", true},
				{"reserved identity coding", "no-store", "application/json", "IDENTITY", false},
				{"Unicode long s", "no-\u017ftore", "application/json", "", false},
				{"Unicode media", "no-store", "application/j\u017fon", "", false},
				{"Unicode coding", "no-store", "application/json", "\u0131dentity", false},
				{"Unicode spacing", "no-store\u00a0", "application/json", "", false},
			} {
				t.Run(tc.name, func(t *testing.T) {
					owner := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
						w.Header().Set("Cache-Control", tc.cache)
						w.Header().Set("Content-Type", tc.media)
						if tc.encoding != "" {
							w.Header().Set("Content-Encoding", tc.encoding)
						}
						_, _ = w.Write([]byte("{\"status\":\"ok\"}"))
					}))
					defer owner.Close()
					var result map[string]string
					status, err := requestOwnerDocument(t.Context(), isolatedOwnerClient, owner.URL, "", &result, smallOwnerReplyLimit, contract)
					if tc.accept {
						if err != nil || status != http.StatusOK || result["status"] != "ok" {
							t.Fatalf("canonical owner evidence rejected: status=%d err=%v", status, err)
						}
					} else if err == nil || status != 0 || result != nil {
						t.Fatalf("invalid owner metadata accepted: status=%d err=%v", status, err)
					}
				})
			}
		})
	}
}

func TestOwnerPeerConfigurationAdmission(t *testing.T) {
	for _, tc := range []struct {
		name, identity, dsh, wantError string
		container                      bool
	}{
		{"local", "http://127.0.0.1:3302", "http://127.0.0.1:8080", "", false},
		{"container", "http://identity:3302", "http://dsh:8080", "", true},
		{"container pair in local mode", "http://identity:3302", "http://dsh:8080", "WLT requires the isolated Identity loopback origin", false},
		{"local pair in container mode", "http://127.0.0.1:3302", "http://127.0.0.1:8080", "WLT requires the isolated container Identity origin", true},
		{"local identity container DSH", "http://127.0.0.1:3302", "http://dsh:8080", "WLT requires the isolated DSH loopback origin", false},
		{"container identity local DSH", "http://identity:3302", "http://127.0.0.1:8080", "WLT requires the isolated DSH service origin", true},
		{"missing DSH", "http://identity:3302", "", "WLT requires the isolated DSH service origin", true},
		{"missing local DSH", "http://127.0.0.1:3302", "", "WLT requires the isolated DSH loopback origin", false},
		{"foreign identity", "http://example.invalid:3302", "http://dsh:8080", "WLT requires the isolated container Identity origin", true},
		{"foreign DSH", "http://identity:3302", "http://example.invalid:8080", "WLT requires the isolated DSH service origin", true},
		{"alternate port", "http://identity:3302", "http://dsh:8081", "WLT requires the isolated DSH service origin", true},
		{"origin suffix", "http://identity:3302", "http://dsh:8080/", "WLT requires the isolated DSH service origin", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			handler, err := NewHandler(new(sql.DB), tc.identity, tc.dsh, tc.container, "", "")
			peers, peerErr := newOwnerPeers(tc.identity, tc.dsh, tc.container)
			if tc.wantError != "" {
				if handler != nil || err == nil || err.Error() != tc.wantError || errors.Is(err, ErrAgreementUnconfirmed) ||
					peerErr == nil || peerErr.Error() != tc.wantError || errors.Is(peerErr, ErrAgreementUnconfirmed) {
					t.Fatalf("configuration must identify the rejected dependency before serving, not claim uncertain financial effect: handler=%t err=%v peer=%v want=%s", handler != nil, err, peerErr, tc.wantError)
				}
				return
			}
			if err != nil || handler == nil || peerErr != nil || peers.identity.endpoint != tc.identity+sessionPath ||
				peers.dshOrigin != tc.dsh || peers.containerMode != tc.container {
				t.Fatalf("wrong admitted owner configuration: serving=%v peers=%v", err, peerErr)
			}
		})
	}
}

// Synthetic readers share the real admitted owner configuration and native
// read routes; only the data callbacks are replaced for wire-level tests.
func fixtureOwnerPeers(t *testing.T, origin string) ownerPeers {
	t.Helper()
	peers, err := newOwnerPeers(origin, origin, false)
	if err != nil {
		t.Fatal(err)
	}
	return peers
}

type delayedOwnerProjection struct {
	delay   time.Duration
	entered bool
}

func (p *delayedOwnerProjection) UnmarshalJSON(_ []byte) error {
	p.entered = true
	time.Sleep(p.delay)
	return nil
}

func TestOwnerObservationIncludesProjection(t *testing.T) {
	owner := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		_, _ = io.WriteString(w, "{\"status\":\"ok\"}")
	}))
	defer owner.Close()
	for _, tc := range []struct {
		name                       string
		parent, budget, projection time.Duration
		want                       int
	}{
		{"current projection", 3 * time.Second, time.Second, 0, http.StatusOK},
		{"owner budget expires during projection", 3 * time.Second, 250 * time.Millisecond, 500 * time.Millisecond, 0},
		{"parent budget expires during projection", 250 * time.Millisecond, 3 * time.Second, 500 * time.Millisecond, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), tc.parent)
			defer cancel()
			client := ownerHTTPClient(time.Second, tc.budget, false)
			defer client.CloseIdleConnections()
			projected := delayedOwnerProjection{delay: tc.projection}
			status, err := requestOwnerDocument(ctx, client, owner.URL, "", &projected, smallOwnerReplyLimit, identityHealthDocument)
			if !projected.entered {
				t.Fatalf("did not reach projection: status=%d err=%v", status, err)
			}
			if status != tc.want || (err == nil) != (tc.want == http.StatusOK) {
				t.Fatalf("owner observation settled outside its lifetime: status=%d err=%v want=%d", status, err, tc.want)
			}
		})
	}
}
