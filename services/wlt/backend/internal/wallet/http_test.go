package wallet

import (
	"bytes"
	"context"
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
			readMux := newWalletReadRoutes(fixtureOwnerPeers(t, identity.URL), func(_ context.Context, actor string) (walletAmounts, error) {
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
			readMux := newWalletReadRoutes(fixtureOwnerPeers(t, identity.URL), func(context.Context, string) (walletAmounts, error) {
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
	mux := newWalletReadRoutes(fixtureOwnerPeers(t, owner.URL), nil, nil, nil, nil, nil)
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

// A canceled request must not consume body bytes or admit a new owner read.
type cancelWalletBody struct {
	io.Reader
	cancel context.CancelFunc
	reads  int
}

func (b *cancelWalletBody) Read(p []byte) (int, error) {
	b.reads++
	n, err := b.Reader.Read(p)
	if b.cancel != nil {
		b.cancel()
	}
	return n, err
}
func (*cancelWalletBody) Close() error { return nil }

func TestWalletRepresentationLifetime(t *testing.T) {
	for _, command := range []bool{false, true} {
		for _, before := range []bool{false, true} {
			t.Run(fmt.Sprintf("command=%t/before=%t", command, before), func(t *testing.T) {
				r := httptest.NewRequest(http.MethodGet, "/v1/wallets/me", nil)
				raw := ""
				if command {
					raw = validDecisionBody
					r = decisionRequest(merchantDecisionPath, raw)
				}
				ctx, cancel := context.WithCancel(r.Context())
				defer cancel()
				r = r.WithContext(ctx)
				body := &cancelWalletBody{Reader: strings.NewReader(raw), cancel: cancel}
				r.Body = body
				if before {
					cancel()
				}
				var admitted bool
				if command {
					var wire agreementDecisionWire
					admitted = decodeWalletJSONCommand(ctx, httptest.NewRecorder(), r, agreementCommandMaxBody, &wire)
				} else {
					admitted = admitWalletRead(r)
				}
				if admitted || (before && body.reads != 0) {
					t.Fatalf("retired representation admitted=%t reads=%d", admitted, body.reads)
				}
			})
		}
	}
}

type framingChangeAtEOF struct {
	io.Reader
	change func()
}

func (b framingChangeAtEOF) Read(p []byte) (int, error) {
	n, err := b.Reader.Read(p)
	if err == io.EOF {
		b.change()
	}
	return n, err
}

func (framingChangeAtEOF) Close() error { return nil }

func TestRequestFramingCannotChangeAtEOF(t *testing.T) {
	for _, tc := range []struct {
		name   string
		adjust func(*http.Request)
	}{
		{"length", func(r *http.Request) { r.ContentLength = -1 }},
		{"media", func(r *http.Request) { r.Header.Set("Content-Type", "text/plain") }},
		{"different admitted media", func(r *http.Request) { r.Header.Set("Content-Type", "application/json; charset=utf-8") }},
		{"transfer", func(r *http.Request) { r.TransferEncoding = []string{"gzip"} }},
	} {
		t.Run("command/"+tc.name, func(t *testing.T) {
			r := httptest.NewRequest(http.MethodPost, "/command", nil)
			r.Header.Set("Content-Type", "application/json")
			r.ContentLength = 2
			r.Body = framingChangeAtEOF{Reader: strings.NewReader("{}"), change: func() { tc.adjust(r) }}
			var decoded struct{}
			admitted := decodeWalletJSONCommand(r.Context(), httptest.NewRecorder(), r, 8, &decoded)
			if admitted {
				t.Fatal("changed command framing admitted")
			}
		})
		t.Run("empty/"+tc.name, func(t *testing.T) {
			r := httptest.NewRequest(http.MethodGet, "/read", nil)
			r.Body = framingChangeAtEOF{Reader: strings.NewReader(""), change: func() { tc.adjust(r) }}
			if admitWalletRead(r) {
				t.Fatal("changed empty framing admitted")
			}
		})
	}
}

func TestDecodeWalletJSONCommandRejectsNonObjectDuplicateAndInvalidUTF8(t *testing.T) {
	type command struct {
		Name string `json:"name"`
	}
	for _, tc := range []struct {
		name string
		body string
		want bool
	}{
		{"valid object", `{"name":"ok"}`, true},
		{"null literal", `null`, false},
		{"array literal", `[]`, false},
		{"duplicate key", `{"name":"a","name":"b"}`, false},
		{"unknown member", `{"name":"a","extra":1}`, false},
		{"invalid utf8", "{\"name\":\"\xff\"}", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := httptest.NewRequest(http.MethodPost, "/command", strings.NewReader(tc.body))
			r.Header.Set("Content-Type", "application/json")
			var decoded command
			got := decodeWalletJSONCommand(r.Context(), httptest.NewRecorder(), r, 64, &decoded)
			if got != tc.want {
				t.Fatalf("got %v want %v for body %q", got, tc.want, tc.body)
			}
		})
	}
}
