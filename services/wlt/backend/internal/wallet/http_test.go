package wallet

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/base64"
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
	"testing/synctest"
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

func TestWalletReadRequiresCurrentUncachedCustomer(t *testing.T) {
	token := "Bearer " + base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{4}, 32))
	const session = `{"actorId":"verified-customer","role":"customer","sessionExpiresAt":"2099-01-01T00:00:00Z"}`
	for _, scenario := range []struct {
		name, cache, principal string
		identityStatus, status int
	}{
		{"verified", "no-store", session, 200, 200},
		{"revoked", "no-store", "", 401, 401},
		{"unknown owner", "no-store", "", 503, 503},
		{"cached", "max-age=60", session, 200, 503},
		{"unknown role", "no-store", strings.Replace(session, `"customer"`, `"administrator"`, 1), 200, 503},
		{"case altered role", "no-store", strings.Replace(session, `"customer"`, `"Customer"`, 1), 200, 503},
		{"captain role", "no-store", strings.Replace(session, `"customer"`, `"captain"`, 1), 200, 403},
		{"operator role", "no-store", strings.Replace(session, `"customer"`, `"operator"`, 1), 200, 403},
		{"merchant role", "no-store", strings.Replace(session, `"customer"`, `"merchant"`, 1), 200, 403},
		{"duplicate actor", "no-store", `{"actorId":"other","actorId":"verified-customer","role":"customer","sessionExpiresAt":"2099-01-01T00:00:00Z"}`, 200, 503},
		{"case variant role", "no-store", `{"actorId":"verified-customer","Role":"customer","sessionExpiresAt":"2099-01-01T00:00:00Z"}`, 200, 503},
		{"duplicate role", "no-store", `{"actorId":"verified-customer","role":"merchant","role":"customer","sessionExpiresAt":"2099-01-01T00:00:00Z"}`, 200, 503},
		{"wrong shape", "no-store", `{"actorId":"verified-customer"}`, 200, 503},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			identity := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method != "GET" || r.URL.Path != "/v1/sessions/current" || r.Header.Get("Authorization") != token {
					t.Error("WLT request diverged from the Identity session contract")
				}
				w.Header().Set("Content-Type", "application/json")
				w.Header().Set("Cache-Control", scenario.cache)
				if writeIdentityRejectionFixture(w, scenario.identityStatus) {
					return
				}
				w.WriteHeader(scenario.identityStatus)
				_, _ = w.Write([]byte(scenario.principal))
			}))
			defer identity.Close()
			reads := 0
			readMux := newWalletReadRoutes(fixtureAgreementPeers(t, identity.URL), func(_ context.Context, actor string) (walletAmounts, error) {
				reads++
				if actor != "verified-customer" {
					t.Errorf("request-supplied actor used for ledger read: %q", actor)
				}
				return walletAmounts{"9007199254740993", "9007199254740992"}, nil
			}, nil, nil, nil, nil)
			handler := walletTransport(readMux, nil)
			req := httptest.NewRequest("GET", "/v1/wallets/me", nil)
			req.Header.Set("Authorization", token)
			req.Header.Set("X-Actor-ID", "caller-claims-another-actor")
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, req)
			if rec.Code != scenario.status || rec.Header().Get("Cache-Control") != "no-store" {
				t.Fatalf("unexpected wallet read %d: %s", rec.Code, rec.Body.String())
			}
			if scenario.status == 200 {
				if reads != 1 || !strings.Contains(rec.Body.String(), `"balanceYer":"9007199254740993"`) {
					t.Fatal("exact result from the authorized owner was not returned")
				}
			} else if reads != 0 || strings.Contains(rec.Body.String(), "balanceYer") {
				t.Fatal("an unauthorized request read or disclosed the financial projection")
			}
			mutation := httptest.NewRecorder()
			handler.ServeHTTP(mutation, httptest.NewRequest("POST", "/v1/wallets/me", nil))
			if mutation.Code != 405 {
				t.Error("read-only wallet admitted a mutation")
			}
		})
	}
}

func TestWalletDiscardsBalanceOnOwnerChangeDuringRead(t *testing.T) {
	token := "Bearer " + base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{4}, 32))
	const session = `{"actorId":"verified-customer","role":"customer","sessionExpiresAt":"2099-01-01T00:00:00Z"}`
	for _, scenario := range []struct {
		name, nextSession string
		identity, want    int
	}{
		{"revoked", "", http.StatusUnauthorized, http.StatusUnauthorized},
		{"owner unavailable", "", http.StatusServiceUnavailable, http.StatusServiceUnavailable},
		{"different actor", strings.Replace(session, "verified-customer", "other-customer", 1), http.StatusOK, http.StatusUnauthorized},
		{"invalid role after read", strings.Replace(session, `"customer"`, `"administrator"`, 1), http.StatusOK, http.StatusServiceUnavailable},
		{"role changed", strings.Replace(session, `"customer"`, `"merchant"`, 1), http.StatusOK, http.StatusForbidden},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			var calls atomic.Int32
			identity := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				w.Header().Set("Cache-Control", "no-store")
				if calls.Add(1) == 1 {
					_, _ = w.Write([]byte(session))
					return
				}
				if writeIdentityRejectionFixture(w, scenario.identity) {
					return
				}
				w.WriteHeader(scenario.identity)
				_, _ = w.Write([]byte(scenario.nextSession))
			}))
			defer identity.Close()
			readMux := newWalletReadRoutes(fixtureAgreementPeers(t, identity.URL), func(context.Context, string) (walletAmounts, error) {
				return walletAmounts{"100", "100"}, nil
			}, nil, nil, nil, nil)
			handler := walletTransport(readMux, nil)
			req := httptest.NewRequest("GET", "/v1/wallets/me", nil)
			req.Header.Set("Authorization", token)
			response := httptest.NewRecorder()
			handler.ServeHTTP(response, req)
			if calls.Load() != 2 || response.Code != scenario.want || strings.Contains(response.Body.String(), "balanceYer") {
				t.Fatalf("expected undisclosed balance after owner change: %d %s", response.Code, response.Body.String())
			}
		})
	}
}

func TestFundingHistoryRequiresCurrentRoleAndNeverLeaksOnChange(t *testing.T) {
	token := "Bearer " + base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{8}, 32))
	const customer = `{"actorId":"wallet-one","role":"customer","sessionExpiresAt":"2099-01-01T00:00:00Z"}`
	const another = `{"actorId":"wallet-two","role":"customer","sessionExpiresAt":"2099-01-01T00:00:00Z"}`
	const merchant = `{"actorId":"wallet-one","role":"merchant","sessionExpiresAt":"2099-01-01T00:00:00Z"}`
	const captain = `{"actorId":"wallet-one","role":"captain","sessionExpiresAt":"2099-01-01T00:00:00Z"}`
	const otherCaptain = `{"actorId":"wallet-two","role":"captain","sessionExpiresAt":"2099-01-01T00:00:00Z"}`
	for _, tc := range []struct {
		name, role, path, first, next string
		want, reads                   int
	}{
		{"customer authorized", "customer", "/v1/wallets/me/transactions", customer, customer, 200, 1},
		{"customer switch actor", "customer", "/v1/wallets/me/transactions", customer, another, 401, 1},
		{"customer switch role", "customer", "/v1/wallets/me/transactions", customer, captain, 403, 1},
		{"merchant first", "customer", "/v1/wallets/me/transactions", merchant, merchant, 403, 0},
		{"captain on customer route", "customer", "/v1/wallets/me/transactions", captain, captain, 403, 0},
		{"captain authorized", "captain", "/v1/captains/me/personal-funding/transactions", captain, captain, 200, 1},
		{"captain switch actor", "captain", "/v1/captains/me/personal-funding/transactions", captain, otherCaptain, 401, 1},
		{"captain switch role", "captain", "/v1/captains/me/personal-funding/transactions", captain, customer, 403, 1},
		{"customer on captain route", "captain", "/v1/captains/me/personal-funding/transactions", customer, customer, 403, 0},
		{"merchant on captain route", "captain", "/v1/captains/me/personal-funding/transactions", merchant, merchant, 403, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var calls atomic.Int32
			owner := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Cache-Control", "no-store")
				w.Header().Set("Content-Type", "application/json")
				if calls.Add(1) == 1 {
					_, _ = w.Write([]byte(tc.first))
				} else {
					_, _ = w.Write([]byte(tc.next))
				}
			}))
			defer owner.Close()
			reads := 0
			readMux := newWalletReadRoutes(fixtureAgreementPeers(t, owner.URL),
				func(context.Context, string) (walletAmounts, error) { return walletAmounts{"0", "0"}, nil },
				func(_ context.Context, actor, role string, _ *historyCursor) (fundingHistory, error) {
					reads++
					if actor != "wallet-one" || role != tc.role {
						t.Errorf("wrong actor or role: %s %s", actor, role)
					}
					return fundingHistory{ActorID: actor, Currency: "YER", Items: []fundingTransaction{
						{FundingID: "funding-0001", AmountYER: "9", PostedAt: time.Date(2026, 11, 20, 0, 0, 0, 0, time.UTC)},
					}}, nil
				}, nil, nil, nil)
			handler := walletTransport(readMux, nil)
			request := httptest.NewRequest(http.MethodGet, tc.path, nil)
			request.Header.Set("Authorization", token)
			request.Header.Set("X-Actor-ID", "wallet-two")
			response := httptest.NewRecorder()
			handler.ServeHTTP(response, request)
			if response.Code != tc.want || reads != tc.reads {
				t.Fatalf("history HTTP=%d reads=%d body=%s", response.Code, reads, response.Body.String())
			}
			if tc.want == 200 {
				if calls.Load() != 2 || !strings.Contains(response.Body.String(), `"fundingId":"funding-0001"`) {
					t.Fatalf("funding projection not read after two checks: %s", response.Body.String())
				}
			} else if strings.Contains(response.Body.String(), "funding-0001") {
				t.Fatal("history leaked across principal change")
			}
		})
	}
}

func TestFundingHistoryRejectsActorSelectionAndWrites(t *testing.T) {
	identity := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"actorId":"wallet-one","role":"customer","sessionExpiresAt":"2099-01-01T00:00:00Z"}`))
	}))
	defer identity.Close()
	readMux := newWalletReadRoutes(fixtureAgreementPeers(t, identity.URL),
		func(context.Context, string) (walletAmounts, error) { return walletAmounts{"0", "0"}, nil },
		func(context.Context, string, string, *historyCursor) (fundingHistory, error) {
			t.Fatal("untrusted history input reached the owner")
			return fundingHistory{}, nil
		}, nil, nil, nil)
	handler := walletTransport(readMux, nil)
	for _, tc := range []struct {
		method, path string
		want         int
	}{
		{"GET", "/v1/wallets/me/transactions?actorId=wallet-two", 400},
		{"POST", "/v1/wallets/me/transactions", 405},
		{"GET", "/v1/wallets/me/transactions", 401},
	} {
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, httptest.NewRequest(tc.method, tc.path, nil))
		if response.Code != tc.want {
			t.Errorf("%s %s: %d", tc.method, tc.path, response.Code)
		}
	}
}

func TestFundingHistoryCursorIsCanonicalAndCannotSelectAnActor(t *testing.T) {
	item := fundingTransaction{FundingID: "funding-0001", AmountYER: "9",
		PostedAt: time.Date(2026, 11, 20, 1, 2, 3, 123456000, time.UTC)}
	encoded := makeHistoryCursor(item)
	cursor, err := parseHistoryCursor("cursor=" + encoded)
	if err != nil || cursor == nil || cursor.fundingID != item.FundingID ||
		!cursor.postedAt.Equal(item.PostedAt) {
		t.Fatalf("canonical cursor failed roundtrip: %+v %v", cursor, err)
	}
	empty, err := parseHistoryCursor("")
	if err != nil || empty != nil {
		t.Fatalf("first page must not require a cursor: %+v %v", empty, err)
	}
	malformed := []string{
		"actorId=wallet-two", "cursor=", "cursor=!",
		"cursor=" + encoded + "&actorId=wallet-two",
		"cursor=" + encoded + "&cursor=" + encoded,
		"cursor=" + strings.Repeat("x", 241),
		"cursor=" + base64.RawURLEncoding.EncodeToString([]byte("2026-11-20T01:02:03+03:00|funding-0001")),
		"cursor=" + base64.RawURLEncoding.EncodeToString([]byte("2026-11-20T01:02:03Z|short")),
		"cursor=" + base64.RawURLEncoding.EncodeToString([]byte("not-a-time|funding-0001")),
		"cursor=" + base64.RawURLEncoding.EncodeToString([]byte("2026-11-20T01:02:03.123456001Z|funding-0001")),
		"cursor=" + base64.RawURLEncoding.EncodeToString([]byte("2026-11-20T01:02:03.123456789Z|funding-0001")),
		"cursor=" + base64.RawURLEncoding.EncodeToString([]byte("0000-12-31T23:59:59Z|funding-0001")),
		"cursor=" + base64.RawURLEncoding.EncodeToString([]byte("0001-01-01T00:00:00Z|funding-0001")),
	}
	for _, raw := range malformed {
		if parsed, err := parseHistoryCursor(raw); err == nil || parsed != nil {
			t.Errorf("noncanonical actor/page selector admitted: %q: %+v %v", raw, parsed, err)
		}
	}
}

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
			if _, status := reader.finance(t.Context(), token); status != 503 {
				t.Fatalf("malformed grant status=%d", status)
			}
		})
	}
}

func TestMerchantStandingRejectsAmbiguousOwnerWire(t *testing.T) {
	for _, body := range []string{
		`{"actorId":"other","actorId":"merchant-one","stores":[{"id":"store-a","name":"Shop","relation":"DIRECT","published":true}]}`,
		`{"actorId":"merchant-one","stores":[{"id":"store-a","name":"Shop","relation":"MARKETPLACE","relation":"DIRECT","published":true}]}`,
		`{"actorId":"merchant-one","Stores":[{"id":"store-a","name":"Shop","relation":"DIRECT","published":true}]}`,
	} {
		t.Run(body, func(t *testing.T) {
			owner := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Cache-Control", "no-store")
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(body))
			}))
			defer owner.Close()
			reader, err := newIdentityReader(owner.URL, false)
			if err != nil {
				t.Fatal(err)
			}
			token := "Bearer " + base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{4}, 32))
			if relation, status := ownedStoreRelation(t.Context(), reader.client, owner.URL, token, "merchant-one", "store-a", false); relation != "" || status != 503 {
				t.Fatalf("malformed standing status=%d relation=%s", status, relation)
			}
		})
	}
}

func TestMerchantStandingRejectsMalformedSiblingBeforeAuthority(t *testing.T) {
	for _, body := range []string{
		`{"actorId":"merchant-one","stores":[{"id":"store-a","name":"Valid","relation":"DIRECT","published":true},{"id":"store-b","name":"a\u0085b","relation":"DIRECT","published":true}]}`,
		`{"actorId":"merchant-one","stores":[{"id":"store-a","name":"Valid","relation":"DIRECT","published":true},{"id":"store-b","name":"a\u0000b","relation":"DIRECT","published":false}]}`,
	} {
		owner := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Cache-Control", "no-store")
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(body))
		}))
		reader, err := newIdentityReader(owner.URL, false)
		if err != nil {
			t.Fatal(err)
		}
		relation, status := ownedStoreRelation(t.Context(), reader.client, owner.URL, "Bearer AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", "merchant-one", "store-a", false)
		owner.Close()
		if relation != "" || status != 503 {
			t.Errorf("invalid sibling admitted: %d %s", status, relation)
		}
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
			actor, status := reader.finance(t.Context(), token)
			if status != tc.want || (status == 200 && actor.ActorID != "operator-a") || (status != 200 && actor.ActorID != "") {
				t.Fatalf("incorrect finance decision: status=%d actor=%+v", status, actor)
			}
		})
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
	for _, encoding := range []string{"", "identity", "unknown", "gzip", "identity, unknown"} {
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
			if encoding == "" || encoding == "identity" {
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
				Header:        http.Header{"Content-Type": []string{"application/json"}},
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
			actor, status := reader.finance(t.Context(), token)
			if status != tc.want || actor.ActorID != "" {
				t.Errorf("stale finance proof admitted: status=%d actor=%q", status, actor.ActorID)
			}
		})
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
						actor, status := reader.readOperation(t.Context(), token, "operator", "")
						if status != wantStatus || (tc.reject && actor.ActorID != "") || (!tc.reject && actor.ActorID != "wallet-one") {
							t.Fatalf("session status=%d actor=%+v", status, actor)
						}
					case financePermissionPath:
						actor, status := reader.finance(t.Context(), token)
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

func TestFinanceStoreStandingRequiresExactOwnerFacts(t *testing.T) {
	token := "Bearer " + base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{4}, 32))
	const valid = "{\"actorId\":\"operator-a\",\"storeId\":\"store-a\",\"relation\":\"DIRECT\",\"ownerActorId\":\"merchant-a\"}"
	replace := func(old, replacement string) string { return strings.Replace(valid, old, replacement, 1) }
	for _, tc := range []struct {
		name, body, cache string
		status, want      int
	}{
		{"direct", valid, "no-store", 200, 200},
		{"marketplace", replace("DIRECT", "MARKETPLACE"), "no-store", 200, 200},
		{"foreign actor", replace("operator-a", "operator-b"), "no-store", 200, 503},
		{"foreign store", replace("store-a", "store-b"), "no-store", 200, 503},
		{"invalid relation", replace("DIRECT", "UNKNOWN"), "no-store", 200, 503},
		{"empty owner", replace("merchant-a", ""), "no-store", 200, 503},
		{"ambiguous owner", replace("merchant-a", "merchant-a\",\"ownerActorId\":\"merchant-b"), "no-store", 200, 503},
		{"unknown member", strings.TrimSuffix(valid, "}") + ",\"amount\":1}", "no-store", 200, 503},
		{"cached", valid, "public", 200, 503},
		{"revoked session", "{\"code\":\"UNAUTHENTICATED\"}", "no-store", 401, 401},
		{"revoked grant", "{\"code\":\"STORE_OPERATION_FORBIDDEN\"}", "no-store", 403, 403},
		{"owner outage", "", "no-store", 503, 503},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var calls atomic.Int32
			owner := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls.Add(1)
				if r.Method != http.MethodGet || r.URL.RequestURI() != "/v1/operators/stores/store-a/financial-standing" || r.Header.Get("Authorization") != token || r.Header.Get("Cache-Control") != "no-store" {
					t.Error("unexpected DSH authority request")
				}
				w.Header().Set("Content-Type", "application/json")
				w.Header().Set("Cache-Control", tc.cache)
				w.WriteHeader(tc.status)
				_, _ = io.WriteString(w, tc.body)
			}))
			defer owner.Close()
			reader, err := newIdentityReader(owner.URL, false)
			if err != nil {
				t.Fatal(err)
			}
			standing, status := financeStoreStanding(t.Context(), reader.client, owner.URL, token, "operator-a", "store-a", false)
			if status != tc.want || calls.Load() != 1 {
				t.Fatalf("standing status=%d calls=%d", status, calls.Load())
			}
			if tc.want == 200 {
				if standing.ActorID != "operator-a" || standing.StoreID != "store-a" || standing.OwnerActorID != "merchant-a" {
					t.Fatal("incorrect owner facts")
				}
			} else if standing != (financialStanding{}) {
				t.Fatal("rejected standing escaped the owner boundary")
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

func TestFundingHistoryRejectsNoncanonicalQueryAtAdmission(t *testing.T) {
	item := fundingTransaction{FundingID: "funding-0001", PostedAt: time.Date(2026, 11, 20, 1, 2, 3, 123456000, time.UTC)}
	cursor := makeHistoryCursor(item)
	readMux := newWalletReadRoutes(fixtureAgreementPeers(t, "http://127.0.0.1:1"), func(context.Context, string) (walletAmounts, error) {
		t.Fatal("unexpected balance read")
		return walletAmounts{}, nil
	}, func(context.Context, string, string, *historyCursor) (fundingHistory, error) {
		t.Fatal("unexpected history read")
		return fundingHistory{}, nil
	}, nil, nil, nil)
	h := walletTransport(readMux, nil)
	cases := []struct {
		name, query string
		want        int
	}{
		{"first", "", 401}, {"canonical", "?cursor=" + cursor, 401}, {"empty", "?", 400},
		{"leading", "?&cursor=" + cursor, 400}, {"trailing", "?cursor=" + cursor + "&", 400}, {"multiple", "?&&cursor=" + cursor + "&&", 400},
		{"encoded_name", "?%63ursor=" + cursor, 400}, {"encoded_value", "?cursor=%" + fmt.Sprintf("%02X", cursor[0]) + cursor[1:], 400},
		{"duplicate", "?cursor=" + cursor + "&cursor=" + cursor, 400}, {"unknown", "?cursor=" + cursor + "&actorId=wallet-two", 400}}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			w := httptest.NewRecorder()
			h.ServeHTTP(w, httptest.NewRequest("GET", "/v1/wallets/me/transactions"+c.query, nil))
			if w.Code != c.want {
				t.Errorf("status=%d want=%d", w.Code, c.want)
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
			actor, status := reader.readOperation(t.Context(), token, "operator", "")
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
						actor, result := reader.readOperation(t.Context(), token, "operator", "")
						got = result
						if actor != (principal{}) {
							t.Fatal("rejection disclosed principal")
						}
					case "permission":
						actor, result := reader.finance(t.Context(), token)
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
			actor, got := reader.readOperation(t.Context(), token, "operator", "")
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

func TestFundingHistoryAdmitsExactOwnerPage(t *testing.T) {
	const actor = "wallet-one"
	const path = "/v1/wallets/me/transactions"
	token := "Bearer " + base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{8}, 32))
	stamp := time.Date(2026, 11, 20, 0, 0, 0, 123456000, time.UTC)
	first := fundingTransaction{FundingID: "funding-0099", AmountYER: "9223372036854775807", PostedAt: stamp}
	boundary := fundingTransaction{FundingID: "funding-0100", AmountYER: "1", PostedAt: stamp}
	cursor := makeHistoryCursor(boundary)
	original := "funding-0001"
	cases := []struct {
		name   string
		query  string
		change func(*fundingHistory)
		want   int
	}{
		{"exact maximum", "", func(*fundingHistory) {}, 200},
		{"empty", "", func(p *fundingHistory) { p.Items = []fundingTransaction{} }, 200},
		{"partial reversal", cursor, func(p *fundingHistory) { p.Items[0].ReversesFundingID = &original }, 200},
		{"complete orphan reversal", "", func(p *fundingHistory) { p.Items[0].ReversesFundingID = &original }, 503},
		{"equal instant lower ID", cursor, func(*fundingHistory) {}, 200},
		{"full continuation", "", func(p *fundingHistory) {
			for n := 98; n >= 90; n-- {
				row := first
				row.FundingID = fmt.Sprintf("funding-%04d", n)
				p.Items = append(p.Items, row)
			}
			p.HasMore = true
			next := makeHistoryCursor(p.Items[9])
			p.NextCursor = &next
		}, 200},
		{"foreign actor", "", func(p *fundingHistory) { p.ActorID = "wallet-two" }, 503},
		{"foreign empty", "", func(p *fundingHistory) { p.ActorID = "wallet-two"; p.Items = []fundingTransaction{} }, 503},
		{"wrong currency", "", func(p *fundingHistory) { p.Currency = "USD" }, 503},
		{"null items", "", func(p *fundingHistory) { p.Items = nil }, 503},
		{"invalid ID", "", func(p *fundingHistory) { p.Items[0].FundingID = "bad" }, 503},
		{"zero amount", "", func(p *fundingHistory) { p.Items[0].AmountYER = "0" }, 503},
		{"leading zero", "", func(p *fundingHistory) { p.Items[0].AmountYER = "01" }, 503},
		{"negative", "", func(p *fundingHistory) { p.Items[0].AmountYER = "-1" }, 503},
		{"overflow", "", func(p *fundingHistory) { p.Items[0].AmountYER = "9223372036854775808" }, 503},
		{"zero time", "", func(p *fundingHistory) { p.Items[0].PostedAt = time.Time{} }, 503},
		{"submicrosecond", "", func(p *fundingHistory) { p.Items[0].PostedAt = stamp.Add(time.Nanosecond) }, 503},
		{"non UTC", "", func(p *fundingHistory) { p.Items[0].PostedAt = stamp.In(time.FixedZone("offset", 3600)) }, 503},
		{"self reversal", "", func(p *fundingHistory) { p.Items[0].ReversesFundingID = &p.Items[0].FundingID }, 503},
		{"invalid reversal ID", "", func(p *fundingHistory) { bad := "bad"; p.Items[0].ReversesFundingID = &bad }, 503},
		{"exact reversal pair", "", func(p *fundingHistory) {
			p.Items[0].ReversesFundingID = &original
			p.Items = append(p.Items, fundingTransaction{FundingID: original, AmountYER: first.AmountYER, PostedAt: stamp})
		}, 200},
		{"wrong reversal amount", "", func(p *fundingHistory) {
			p.Items[0].ReversesFundingID = &original
			p.Items = append(p.Items, fundingTransaction{FundingID: original, AmountYER: "1", PostedAt: stamp})
		}, 503},
		{"duplicate reversal target", "", func(p *fundingHistory) {
			p.Items[0].ReversesFundingID = &original
			p.Items = append(p.Items, fundingTransaction{FundingID: "funding-0098", AmountYER: first.AmountYER, PostedAt: stamp, ReversesFundingID: &original})
		}, 503},
		{"reversal of reversal", "", func(p *fundingHistory) {
			target := first.FundingID
			p.Items[0].ReversesFundingID = &original
			p.Items = append(p.Items, fundingTransaction{FundingID: "funding-0098", AmountYER: first.AmountYER, PostedAt: stamp, ReversesFundingID: &target})
		}, 503},
		{"reversal precedes original", "", func(p *fundingHistory) {
			p.Items[0].FundingID = original
			p.Items = append(p.Items, fundingTransaction{FundingID: first.FundingID, AmountYER: first.AmountYER, PostedAt: stamp.Add(-time.Second), ReversesFundingID: &original})
		}, 503},
		{"duplicate ID", "", func(p *fundingHistory) {
			row := first
			row.PostedAt = stamp.Add(-time.Second)
			p.Items = append(p.Items, row)
		}, 503},
		{"ascending key", "", func(p *fundingHistory) { p.Items = append(p.Items, boundary) }, 503},
		{"repeated boundary", cursor, func(p *fundingHistory) { p.Items[0] = boundary }, 503},
		{"boundary ID older instant", cursor, func(p *fundingHistory) { p.Items[0] = boundary; p.Items[0].PostedAt = stamp.Add(-time.Second) }, 503},
		{"newer than boundary", cursor, func(p *fundingHistory) { p.Items[0].PostedAt = stamp.Add(time.Second) }, 503},
		{"short continuation", "", func(p *fundingHistory) { p.HasMore = true; next := makeHistoryCursor(first); p.NextCursor = &next }, 503},
		{"terminal cursor", "", func(p *fundingHistory) { next := makeHistoryCursor(first); p.NextCursor = &next }, 503},
		{"oversize page", "", func(p *fundingHistory) {
			for n := 98; n >= 89; n-- {
				row := first
				row.FundingID = fmt.Sprintf("funding-%04d", n)
				p.Items = append(p.Items, row)
			}
		}, 503},
		{"wrong continuation", "", func(p *fundingHistory) {
			for n := 98; n >= 90; n-- {
				row := first
				row.FundingID = fmt.Sprintf("funding-%04d", n)
				p.Items = append(p.Items, row)
			}
			p.HasMore = true
			next := makeHistoryCursor(first)
			p.NextCursor = &next
		}, 503},
		{"missing continuation", "", func(p *fundingHistory) {
			for n := 98; n >= 90; n-- {
				row := first
				row.FundingID = fmt.Sprintf("funding-%04d", n)
				p.Items = append(p.Items, row)
			}
			p.HasMore = true
		}, 503},
	}
	identity := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		fmt.Fprint(w, `{"actorId":"wallet-one","role":"customer","sessionExpiresAt":"2099-01-01T00:00:00Z"}`)
	}))
	defer identity.Close()
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			page := fundingHistory{ActorID: actor, Currency: "YER", Items: []fundingTransaction{first}}
			tc.change(&page)
			readMux := newWalletReadRoutes(fixtureAgreementPeers(t, identity.URL), nil, func(_ context.Context, a, role string, c *historyCursor) (fundingHistory, error) {
				if a != actor || role != "customer" || (tc.query == "") != (c == nil) {
					t.Error("incorrect requested owner scope")
				}
				return page, nil
			}, nil, nil, nil)
			h := walletTransport(readMux, nil)
			url := path
			if tc.query != "" {
				url += "?cursor=" + tc.query
			}
			req := httptest.NewRequest(http.MethodGet, url, nil)
			req.Header.Set("Authorization", token)
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			if rec.Code != tc.want || rec.Header().Get("Cache-Control") != "no-store" {
				t.Fatalf("status=%d want=%d body=%s", rec.Code, tc.want, rec.Body.String())
			}
			if tc.want == 503 && strings.TrimSpace(rec.Body.String()) != `{"error":"OWNER_UNAVAILABLE"}` {
				t.Fatal("invalid financial evidence disclosed")
			}
		})
	}
}

func TestAllProtectedWalletRoutesEmitCanonicalAuthenticationChallenge(t *testing.T) {
	token := "Bearer " + base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{9}, 32))
	var ownerCalls atomic.Int32
	owner := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		ownerCalls.Add(1)
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Type", "application/json")
		writeIdentityRejectionFixture(w, http.StatusUnauthorized)
	}))
	defer owner.Close()
	mux := newWalletReadRoutes(fixtureAgreementPeers(t, owner.URL), func(context.Context, string) (walletAmounts, error) {
		t.Fatal("unauthenticated request reached financial balance")
		return walletAmounts{}, nil
	}, nil, nil, nil, nil)
	var commandCalls atomic.Int32
	deniedDecision := func(context.Context, string, AgreementDecision) (string, time.Time, error) {
		commandCalls.Add(1)
		return "", time.Time{}, ErrAgreementUnauthorized
	}
	deniedProposal := func(context.Context, string, AgreementProposal) (AgreementProposalReceipt, time.Time, error) {
		commandCalls.Add(1)
		return AgreementProposalReceipt{}, time.Time{}, ErrAgreementUnauthorized
	}
	mountAgreementCommandRoutes(mux, deniedDecision, deniedDecision, deniedProposal)
	handler := walletTransport(mux, nil)
	for _, route := range []struct{ method, path, body string }{
		{http.MethodGet, "/v1/wallets/me", ""},
		{http.MethodGet, "/v1/captains/me/personal-funding", ""},
		{http.MethodGet, "/v1/captains/me/personal-funding/transactions", ""},
		{http.MethodGet, "/v1/wallets/me/transactions", ""},
		{http.MethodGet, "/v1/wallets/me/order-payment-allocations/checkout-0001", ""},
		{http.MethodGet, "/v1/merchants/stores/store-a/commercial-agreement", ""},
		{http.MethodGet, "/v1/operators/stores/store-a/commercial-agreement", ""},
		{http.MethodPost, merchantDecisionPath, validDecisionBody},
		{http.MethodPost, financeDecisionPath, strings.Replace(validDecisionBody, "ACCEPTED", "FINANCE_APPROVED", 1)},
		{http.MethodPost, proposalPath, proposalBody},
	} {
		t.Run(route.method+" "+route.path, func(t *testing.T) {
			for _, tc := range []struct {
				values    []string
				canonical bool
			}{
				{nil, false}, {[]string{""}, false}, {[]string{"Bearer malformed"}, false},
				{[]string{token, token}, false}, {[]string{token + "="}, false},
				{[]string{"Bearer " + strings.Repeat("A", 42) + "B"}, false},
				{[]string{token + " "}, false}, {[]string{"bearer " + strings.TrimPrefix(token, "Bearer ")}, false},
				{[]string{token + "," + token}, false}, {[]string{token}, true},
			} {
				beforeOwner, beforeCommand := ownerCalls.Load(), commandCalls.Load()
				r := httptest.NewRequest(route.method, route.path, strings.NewReader(route.body))
				for _, auth := range tc.values {
					r.Header.Add("Authorization", auth)
				}
				if route.method == http.MethodPost {
					r.Header.Set("Content-Type", "application/json")
				}
				w := httptest.NewRecorder()
				handler.ServeHTTP(w, r)
				if !tc.canonical && (ownerCalls.Load() != beforeOwner || commandCalls.Load() != beforeCommand) {
					t.Fatal("invalid credential reached an owner")
				}
				challenges := w.Result().Header.Values("WWW-Authenticate")
				if w.Code != http.StatusUnauthorized || len(challenges) != 1 || challenges[0] != `Bearer realm="wlt"` ||
					w.Header().Get("Cache-Control") != "no-store" ||
					w.Header().Get("Content-Type") != "application/json" ||
					w.Header().Get("X-Content-Type-Options") != "nosniff" ||
					strings.TrimSpace(w.Body.String()) != `{"error":"UNAUTHORIZED"}` {
					t.Errorf("unexpected authentication response: %d, challenge=%q, body=%s", w.Code, challenges, w.Body.String())
				}
			}
		})
	}
	// Non-authentication failures retain their distinct status and body.
	for _, tc := range []struct {
		method, path string
		code         int
	}{
		{http.MethodGet, "/v1/wallets/me?actorId=foreign", http.StatusBadRequest},
		{http.MethodPost, "/v1/wallets/me", http.StatusMethodNotAllowed},
	} {
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, httptest.NewRequest(tc.method, tc.path, nil))
		if w.Code != tc.code || len(w.Result().Header.Values("WWW-Authenticate")) != 0 {
			t.Fatalf("non-authentication rejection changed: %d %v", w.Code, w.Result().Header)
		}
	}
}

// The native reader can observe a body or trailers after initial metadata.
// Admission must finish before the Identity/DSH/WLT owners are consulted.
type lateWalletTrailer struct {
	io.Reader
	request *http.Request
}

func (b *lateWalletTrailer) Read(p []byte) (int, error) {
	n, err := b.Reader.Read(p)
	if err == io.EOF {
		b.request.Trailer = http.Header{"X-Owner-Fact": []string{"unexpected"}}
	}
	return n, err
}
func (*lateWalletTrailer) Close() error { return nil }

func TestWalletCompleteRequestAdmission(t *testing.T) {
	var identityCalls atomic.Int32
	owner := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		identityCalls.Add(1)
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Type", "application/json")
		writeIdentityRejectionFixture(w, http.StatusUnauthorized)
	}))
	defer owner.Close()
	mux := newWalletReadRoutes(fixtureAgreementPeers(t, owner.URL), nil, nil, nil, nil, nil)
	for _, route := range []string{"/v1/wallets/me", "/v1/captains/me/personal-funding", "/v1/captains/me/personal-funding/transactions", "/v1/wallets/me/transactions", "/v1/wallets/me/order-payment-allocations/checkout-0001", "/v1/merchants/stores/store-a/commercial-agreement", "/v1/operators/stores/store-a/commercial-agreement"} {
		t.Run(route, func(t *testing.T) {
			for _, tc := range []struct {
				name   string
				adjust func(*http.Request)
			}{
				{"unexpected-byte", func(r *http.Request) { r.Body = io.NopCloser(strings.NewReader("x")) }},
				{"read-failure", func(r *http.Request) { r.Body = io.NopCloser(io.MultiReader(&walletReadFailure{})) }},
				{"content-encoding", func(r *http.Request) { r.Header.Set("Content-Encoding", "identity") }},
				{"content-type", func(r *http.Request) { r.Header.Set("Content-Type", "application/json") }},
				{"announced-trailer", func(r *http.Request) { r.Header.Set("Trailer", "X-Owner-Fact") }},
				{"initial-trailer", func(r *http.Request) { r.Trailer = http.Header{"X-Owner-Fact": []string{"unexpected"}} }},
				{"late-trailer", func(r *http.Request) { r.Body = &lateWalletTrailer{Reader: strings.NewReader(""), request: r} }},
				{"fragment", func(r *http.Request) { r.URL.Fragment = "uncontracted" }},
			} {
				t.Run(tc.name, func(t *testing.T) {
					before := identityCalls.Load()
					req := httptest.NewRequest(http.MethodGet, route, nil)
					req.Header.Set("Authorization", "Bearer "+strings.Repeat("A", 43))
					tc.adjust(req)
					rec := httptest.NewRecorder()
					mux.ServeHTTP(rec, req)
					if rec.Code != 400 || identityCalls.Load() != before || strings.TrimSpace(rec.Body.String()) != "{\"error\":\"INVALID_REQUEST\"}" {
						t.Errorf("invalid read escaped admission: code=%d owner calls=%d body=%s", rec.Code, identityCalls.Load()-before, rec.Body.String())
					}
				})
			}
		})
	}
	var commands atomic.Int32
	decision := func(context.Context, string, AgreementDecision) (string, time.Time, error) {
		commands.Add(1)
		return "RECORDED", time.Now().Add(time.Minute), nil
	}
	proposal := func(context.Context, string, AgreementProposal) (AgreementProposalReceipt, time.Time, error) {
		commands.Add(1)
		return AgreementProposalReceipt{Version: 1}, time.Now().Add(time.Minute), nil
	}
	handler := agreementCommandRoutes(decision, decision, proposal)
	for _, route := range []struct{ path, body string }{{merchantDecisionPath, validDecisionBody}, {financeDecisionPath, strings.Replace(validDecisionBody, "ACCEPTED", "FINANCE_APPROVED", 1)}, {proposalPath, proposalBody}} {
		t.Run(route.path, func(t *testing.T) {
			for _, tc := range []struct {
				name   string
				adjust func(*http.Request)
			}{
				{"contradictory-length", func(r *http.Request) { r.TransferEncoding = []string{"chunked"} }},
				{"unsupported-transfer", func(r *http.Request) { r.ContentLength = -1; r.TransferEncoding = []string{"gzip"} }},
				{"announced-trailer", func(r *http.Request) { r.Header.Set("Trailer", "X-Owner-Fact") }},
				{"initial-trailer", func(r *http.Request) { r.Trailer = http.Header{"X-Owner-Fact": []string{"unexpected"}} }},
				{"late-trailer", func(r *http.Request) { r.Body = &lateWalletTrailer{Reader: r.Body, request: r} }},
				{"fragment", func(r *http.Request) { r.URL.Fragment = "uncontracted" }},
			} {
				t.Run(tc.name, func(t *testing.T) {
					before := commands.Load()
					req := decisionRequest(route.path, route.body)
					tc.adjust(req)
					rec := httptest.NewRecorder()
					handler.ServeHTTP(rec, req)
					if rec.Code != 400 || commands.Load() != before {
						t.Errorf("invalid command escaped admission: code=%d calls=%d body=%s", rec.Code, commands.Load()-before, rec.Body.String())
					}
				})
			}
			// Test native protocol decoding, not a custom simulated parser.
			for _, h2 := range []bool{false, true} {
				t.Run(fmt.Sprintf("native-http2=%t", h2), func(t *testing.T) {
					server := httptest.NewUnstartedServer(handler)
					if h2 {
						server.EnableHTTP2 = true
						server.StartTLS()
					} else {
						server.Start()
					}
					defer server.Close()
					for _, trailer := range []bool{true, false} {
						before := commands.Load()
						req, err := http.NewRequest(http.MethodPost, server.URL+route.path, strings.NewReader(route.body))
						if err != nil {
							t.Fatal(err)
						}
						req.Header.Set("Authorization", "Bearer "+strings.Repeat("A", 43))
						req.Header.Set("Content-Type", "application/json")
						req.ContentLength = -1
						if trailer {
							req.Trailer = http.Header{"X-Owner-Fact": []string{"unexpected"}}
						}
						resp, err := server.Client().Do(req)
						if err != nil {
							t.Fatal(err)
						}
						_, err = io.Copy(io.Discard, resp.Body)
						_ = resp.Body.Close()
						if err != nil {
							t.Fatal(err)
						}
						wantCode, wantCalls := 200, int32(1)
						if trailer {
							wantCode, wantCalls = 400, 0
						}
						if (resp.ProtoMajor == 2) != h2 || resp.StatusCode != wantCode || commands.Load()-before != wantCalls {
							t.Errorf("native command h2=%t trailer=%t: protocol=%s status=%d calls=%d", h2, trailer, resp.Proto, resp.StatusCode, commands.Load()-before)
						}
					}
				})
			}
		})
	}
}

type walletReadFailure struct{}

func (*walletReadFailure) Read([]byte) (int, error) { return 0, io.ErrUnexpectedEOF }

func TestOwnerControlTokensUseASCII(t *testing.T) {
	for _, contract := range []ownerDocumentContract{
		identitySessionDocument, identityFinanceDocument, dshStandingDocument,
		identityHealthDocument, dshHealthDocument, sandboxProviderDocument,
	} {
		t.Run(fmt.Sprint(contract), func(t *testing.T) {
			for _, tc := range []struct {
				name, cache, media, encoding string
				accept                       bool
			}{
				{"canonical", "no-store", "application/json", "", true},
				{"ASCII case", "NO-STORE", "APPLICATION/JSON; CHARSET=UTF-8", "IDENTITY", true},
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

func TestAllAuthorizedReadsUseEarliestSessionDeadline(t *testing.T) {
	token := "Bearer " + base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{4}, 32))
	for _, tc := range []struct {
		name                              string
		expired, cancelRead, cancelVerify bool
		want, reads, verifies             int
	}{
		{"current", false, false, false, 200, 1, 2},
		{"expired-before-read", true, false, false, 401, 0, 1},
		{"cancelled-during-read", false, true, false, 503, 1, 1},
		{"cancelled-during-verification", false, false, true, 503, 1, 2},
	} {
		t.Run(tc.name, func(t *testing.T) {
			parent, cancel := context.WithCancel(t.Context())
			defer cancel()
			expiry := time.Now().Add(2 * time.Second)
			if tc.expired {
				expiry = time.Now().Add(-time.Second)
			}
			calls, reads := 0, 0
			verify := func(ctx context.Context, auth string) (principal, int) {
				calls++
				if auth != token {
					t.Fatal("wrong credential")
				}
				if calls == 2 {
					if deadline, ok := ctx.Deadline(); !ok || !deadline.Equal(expiry) {
						t.Fatal("final authority observation escaped first expiry")
					}
					if tc.cancelVerify {
						cancel()
					}
				}
				// A later observation may report a longer lifetime, but
				// must never extend the original request.
				at := expiry
				if calls == 2 {
					at = at.Add(time.Hour)
				}
				return principal{ActorID: "wallet-one", Role: "customer", Expires: at}, http.StatusOK
			}
			read := func(ctx context.Context, actor string) (any, error) {
				reads++
				if deadline, ok := ctx.Deadline(); !ok || !deadline.Equal(expiry) || actor != "wallet-one" {
					t.Fatal("read escaped original authority")
				}
				if tc.cancelRead {
					cancel()
				}
				return map[string]string{"privateFact": "synthetic"}, nil
			}
			req := httptest.NewRequest(http.MethodGet, "/v1/wallets/me", nil).WithContext(parent)
			req.Header.Set("Authorization", token)
			rec := httptest.NewRecorder()
			serveAuthorizedRead(rec, req, verify, read)
			if rec.Code != tc.want || calls != tc.verifies || reads != tc.reads ||
				strings.Contains(rec.Body.String(), "privateFact") != (tc.want == 200) {
				t.Fatalf("status=%d reads=%d observations=%d body=%s", rec.Code, reads, calls, rec.Body.String())
			}
		})
	}
}

// Synthetic readers share the real admitted owner configuration and native
// read routes; only the data callbacks are replaced for wire-level tests.
func fixtureAgreementPeers(t *testing.T, origin string) agreementPeers {
	t.Helper()
	peers, err := newAgreementPeers(origin, origin, false)
	if err != nil {
		t.Fatal(err)
	}
	return peers
}

type delayedFinancialDocument struct {
	delay  time.Duration
	cancel func()
}

func (d delayedFinancialDocument) MarshalJSON() ([]byte, error) {
	time.Sleep(d.delay)
	if d.cancel != nil {
		d.cancel()
	}
	return []byte("{\"privateFact\":\"synthetic\"}"), nil
}

func TestPrivateReadSettlementRejectsExpiredOrCancelledEncoding(t *testing.T) {
	for _, tc := range []struct {
		name                 string
		first, second, delay time.Duration
		cancel               bool
		status               int
	}{
		{"current", 2 * time.Second, time.Second, 0, false, 200},
		{"earlier original expiry", time.Second, 2 * time.Second, time.Second, false, 503},
		{"shorter final expiry", 2 * time.Second, time.Second, time.Second, false, 503},
		{"cancelled during encoding", 2 * time.Second, time.Second, 0, true, 503},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				start := time.Now()
				parent, cancel := context.WithCancel(t.Context())
				defer cancel()
				calls := 0
				verify := func(context.Context, string) (principal, int) {
					calls++
					expiry := tc.first
					if calls == 2 {
						expiry = tc.second
					}
					return principal{ActorID: "wallet-one", Role: "customer", Expires: start.Add(expiry)}, 200
				}
				req := httptest.NewRequest(http.MethodGet, "/v1/wallets/me", nil).WithContext(parent)
				req.Header.Set("Authorization", "Bearer "+strings.Repeat("A", 43))
				rec := httptest.NewRecorder()
				serveAuthorizedRead(rec, req, verify, func(context.Context, string) (any, error) {
					doc := delayedFinancialDocument{delay: tc.delay}
					if tc.cancel {
						doc.cancel = cancel
					}
					return doc, nil
				})
				if rec.Code != tc.status || strings.Contains(rec.Body.String(), "privateFact") != (tc.status == 200) || calls != 2 {
					t.Fatalf("status=%d calls=%d body=%s", rec.Code, calls, rec.Body.String())
				}
			})
		})
	}
}

func TestPrivateCommandSettlementRequiresCurrentEvidence(t *testing.T) {
	for _, path := range []string{merchantDecisionPath, financeDecisionPath, proposalPath} {
		t.Run(path, func(t *testing.T) {
			for _, tc := range []struct {
				name                      string
				expiry                    time.Duration
				missing, cancel, conflict bool
				status                    int
			}{
				{name: "current receipt", expiry: time.Second, status: 200},
				{name: "current conflict", expiry: time.Second, conflict: true, status: 409},
				{name: "expired receipt", expiry: -time.Second, status: 503},
				{name: "expired conflict", expiry: -time.Second, conflict: true, status: 503},
				{name: "missing receipt evidence", missing: true, status: 503},
				{name: "missing conflict evidence", missing: true, conflict: true, status: 503},
				{name: "cancelled receipt", expiry: time.Second, cancel: true, status: 503},
				{name: "cancelled conflict", expiry: time.Second, cancel: true, conflict: true, status: 503},
			} {
				t.Run(tc.name, func(t *testing.T) {
					ctx, cancel := context.WithCancel(t.Context())
					defer cancel()
					expires := time.Now().Add(tc.expiry)
					if tc.missing {
						expires = time.Time{}
					}
					var outcome error
					if tc.conflict {
						outcome = ErrAgreementConflict
					}
					calls := 0
					decision := func(context.Context, string, AgreementDecision) (string, time.Time, error) {
						calls++
						if tc.cancel {
							cancel()
						}
						return "RECORDED", expires, outcome
					}
					proposal := func(context.Context, string, AgreementProposal) (AgreementProposalReceipt, time.Time, error) {
						calls++
						if tc.cancel {
							cancel()
						}
						return AgreementProposalReceipt{Version: 1}, expires, outcome
					}
					body := validDecisionBody
					unavailable, conflict := "DECISION_UNCONFIRMED", "DECISION_CONFLICT"
					if path == financeDecisionPath {
						body = strings.Replace(body, "ACCEPTED", "FINANCE_APPROVED", 1)
					}
					if path == proposalPath {
						body = proposalBody
						unavailable, conflict = "PROPOSAL_UNCONFIRMED", "PROPOSAL_CONFLICT"
					}
					rec := httptest.NewRecorder()
					agreementCommandRoutes(decision, decision, proposal).ServeHTTP(rec, decisionRequest(path, body).WithContext(ctx))
					if rec.Code != tc.status || calls != 1 {
						t.Fatalf("status=%d calls=%d body=%s", rec.Code, calls, rec.Body.String())
					}
					switch tc.status {
					case 200:
						if !strings.Contains(rec.Body.String(), "\"state\":\"RECORDED\"") {
							t.Fatal(rec.Body.String())
						}
					case 409:
						if rec.Body.String() != "{\"error\":\""+conflict+"\"}\n" {
							t.Fatal(rec.Body.String())
						}
					case 503:
						if rec.Body.String() != "{\"error\":\""+unavailable+"\"}\n" {
							t.Fatal(rec.Body.String())
						}
					}
				})
			}
		})
	}
}

func TestOwnerReplyRefusesUnserializableDocuments(t *testing.T) {
	for _, code := range []string{"OWNER_UNAVAILABLE", "PROPOSAL_UNCONFIRMED", "DECISION_UNCONFIRMED"} {
		for _, value := range []any{
			map[string]any{"amount": make(chan int)},
			map[string]string{"actorId": string([]byte{0xff})},
		} {
			rec := httptest.NewRecorder()
			rec.Header().Set("WWW-Authenticate", "stale challenge")
			reply(rec, http.StatusOK, value, code, t.Context(), time.Now().Add(time.Minute))
			if rec.Code != http.StatusServiceUnavailable || rec.Body.String() != "{\"error\":\""+code+"\"}\n" {
				t.Fatalf("invalid document admitted: %d %q", rec.Code, rec.Body.String())
			}
			if rec.Header().Get("Cache-Control") != "no-store" || rec.Header().Get("Content-Type") != "application/json" ||
				rec.Header().Get("X-Content-Type-Options") != "nosniff" || rec.Header().Get("WWW-Authenticate") != "" {
				t.Fatalf("wrong response representation: %v", rec.Header())
			}
		}
	}
	rec := httptest.NewRecorder()
	failure(rec, http.StatusUnauthorized, "UNAUTHORIZED")
	if rec.Code != http.StatusUnauthorized || rec.Header().Get("WWW-Authenticate") != `Bearer realm="wlt"` ||
		rec.Body.String() != "{\"error\":\"UNAUTHORIZED\"}\n" {
		t.Fatalf("wrong denial representation: %d %s %v", rec.Code, rec.Body.String(), rec.Header())
	}
}
