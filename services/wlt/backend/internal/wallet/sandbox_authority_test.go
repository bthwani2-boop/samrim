package wallet

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"
)

func TestSandboxAuthorityLifetimeClassification(t *testing.T) {
	for _, mode := range []string{"funding", "relationship", "standing"} {
		for _, tc := range []struct {
			name                          string
			expiry, callerDeadline, delay time.Duration
			cancelled                     bool
			want                          error
			calls                         int
		}{
			{"already expired", 0, time.Hour, 0, false, errSandboxAuthority, 0},
			{"caller cancelled", time.Hour, time.Hour, 0, true, errSandboxUnconfirmed, 0},
			{"caller deadline", time.Hour, 0, 0, false, errSandboxUnconfirmed, 0},
			{"owner outage", time.Hour, time.Hour, 0, false, errSandboxUnconfirmed, 1},
			{"session expires during read", time.Second, time.Hour, time.Second, false, errSandboxAuthority, 1},
			{"caller deadline during read", time.Hour, time.Second, time.Second, false, errSandboxUnconfirmed, 1},
		} {
			if mode == "standing" && tc.calls != 0 {
				continue
			}
			t.Run(mode+"/"+tc.name, func(t *testing.T) {
				synctest.Test(t, func(t *testing.T) {
					ctx, cancel := context.WithTimeout(t.Context(), tc.callerDeadline)
					defer cancel()
					if tc.cancelled {
						cancel()
					}
					before := principal{ActorID: "actor-one", Role: "captain", Expires: time.Now().Add(tc.expiry)}
					calls := 0
					reader := identityReader{endpoint: "http://127.0.0.1:1" + sessionPath, client: &http.Client{Transport: financialDeadlineTransport(func(r *http.Request) (*http.Response, error) {
						calls++
						if tc.delay > 0 {
							time.Sleep(tc.delay)
							return nil, r.Context().Err()
						}
						return nil, errors.New("synthetic unavailable")
					})}}
					const auth = "Bearer AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
					var got principal
					var err error
					switch mode {
					case "funding":
						got, err = confirmSandboxPrincipal(ctx, reader, auth, before)
					case "relationship":
						got, err = (sandboxRelationshipDecision{actor: before.ActorID, action: "END_CAPTAIN"}).confirm(ctx, reader, auth, before)
					case "standing":
						got, _, err = observeSandboxCaptainStanding(ctx, reader, auth, before, "http://127.0.0.1:1")
					}
					if got != (principal{}) || !errors.Is(err, tc.want) || calls != tc.calls {
						t.Fatalf("principal=%v err=%v calls=%d; want %v calls=%d", got, err, calls, tc.want, tc.calls)
					}
				})
			})
		}
	}
}

// Delay returning the first actual cancellation observation until the native
// timer has expired. This exposes a split Cause/Err classification without
// inventing an owner result or relying on scheduler luck.
type authorityObservationContext struct {
	context.Context
	observed bool
}

func (c *authorityObservationContext) Err() error {
	err := c.Context.Err()
	if !c.observed {
		c.observed = true
		<-c.Done()
	}
	return err
}

func TestSandboxAuthorityExpiryDuringObservation(t *testing.T) {
	for _, tc := range []struct {
		name           string
		expiry, caller time.Duration
		want           error
	}{
		{"owner expiry", time.Second, time.Hour, errSandboxAuthority},
		{"earlier caller deadline", time.Hour, time.Second, errSandboxUnconfirmed},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				parent, stopParent := context.WithTimeout(t.Context(), tc.caller)
				defer stopParent()
				before := principal{ActorID: "actor-one", Role: "captain", Expires: time.Now().Add(tc.expiry)}
				bounded, cancel := sandboxAuthorityContext(parent, before)
				defer cancel()
				ctx := &authorityObservationContext{Context: bounded}
				if err := sandboxAuthorityOutcome(ctx, http.StatusServiceUnavailable, before); !errors.Is(err, tc.want) {
					t.Fatalf("classification=%v; want %v", err, tc.want)
				}
				if !errors.Is(bounded.Err(), context.DeadlineExceeded) {
					t.Fatal("native deadline did not expire")
				}
			})
		})
	}
}

// Each owner exchange must be bounded by the shortest observed lifetime,
// not merely have its response discarded after that lifetime expires.
type financialDeadlineTransport func(*http.Request) (*http.Response, error)

func (f financialDeadlineTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestFinancialAuthorityObservationsUseAdmittedDeadline(t *testing.T) {
	for _, mode := range []string{"finance", "sandbox funding", "sandbox relationship"} {
		t.Run(mode, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				start := time.Now()
				expires := start.Add(time.Second)
				before := principal{ActorID: "actor-one", Role: "captain", Expires: expires}
				if mode == "finance" {
					before.Role = "operator"
				}
				calls := 0
				reader := identityReader{endpoint: "http://127.0.0.1:1" + sessionPath, client: &http.Client{Transport: financialDeadlineTransport(func(r *http.Request) (*http.Response, error) {
					calls++
					if mode != "finance" || calls > 1 {
						deadline, ok := r.Context().Deadline()
						if !ok || !deadline.Equal(expires) {
							t.Errorf("exchange %d: expected deadline %v, got %v", calls, expires, deadline)
						}
					}
					var body string
					if r.URL.Path == financePermissionPath {
						body = "{\"actorId\":\"actor-one\",\"permission\":\"finance\"}"
					} else {
						p := before
						if calls > 1 {
							p.Expires = start.Add(time.Hour)
						}
						encoded, err := json.Marshal(p)
						if err != nil {
							t.Fatal(err)
						}
						body = string(encoded)
					}
					h := http.Header{"Content-Type": []string{"application/json"}, "Cache-Control": []string{"no-store"}}
					return &http.Response{StatusCode: 200, Header: h, Body: io.NopCloser(strings.NewReader(body)), ContentLength: int64(len(body))}, nil
				})}}
				const auth = "Bearer AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
				var got principal
				var err error
				switch mode {
				case "finance":
					var status int
					got, status = reader.readOperation(t.Context(), auth, "operator", "")
					if status != 200 {
						t.Fatalf("status %d", status)
					}
				case "sandbox funding":
					got, err = confirmSandboxPrincipal(t.Context(), reader, auth, before)
				case "sandbox relationship":
					got, err = (sandboxRelationshipDecision{actor: before.ActorID, action: "END_CAPTAIN"}).confirm(t.Context(), reader, auth, before)
				}
				wantCalls := 1
				if mode == "finance" {
					wantCalls = 3
				}
				if err != nil || !got.Expires.Equal(expires) || calls != wantCalls {
					t.Fatalf("result=%v err=%v calls=%d", got, err, calls)
				}
			})
		})
	}
}

func TestSandboxStandingLifetimeOverHTTP(t *testing.T) {
	for _, tc := range []struct {
		name             string
		expires, timeout time.Duration
		cancel, outage   bool
		want             error
	}{
		{"session expiry", time.Second, 10 * time.Second, false, false, errSandboxAuthority},
		{"caller deadline", time.Hour, time.Second, false, false, errSandboxUnconfirmed},
		{"caller cancellation", time.Hour, 10 * time.Second, true, false, errSandboxUnconfirmed},
		{"owner unavailable", time.Hour, 10 * time.Second, false, true, errSandboxUnconfirmed},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), tc.timeout)
			defer cancel()
			var standingCalls, identityCalls atomic.Int32
			done := make(chan struct{}, 1)
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				standingCalls.Add(1)
				if r.URL.Path != "/v1/captains/me/standing" {
					t.Error("wrong standing path")
				}
				if tc.outage {
					w.Header().Set("Content-Type", "application/json")
					w.Header().Set("Cache-Control", "no-store")
					w.WriteHeader(503)
					_, _ = w.Write([]byte(`{"error":"OWNER_UNAVAILABLE"}`))
					return
				}
				if tc.cancel {
					cancel()
				}
				select {
				case <-r.Context().Done():
					done <- struct{}{}
				case <-time.After(5 * time.Second):
					t.Error("standing request outlived admitted lifetime")
				}
			}))
			defer server.Close()
			reader := identityReader{endpoint: server.URL + sessionPath, client: &http.Client{Transport: financialDeadlineTransport(func(*http.Request) (*http.Response, error) {
				identityCalls.Add(1)
				return nil, errors.New("unexpected re-observation")
			})}}
			before := principal{ActorID: "actor-one", Role: "captain", Expires: time.Now().Add(tc.expires)}
			got, version, err := observeSandboxCaptainStanding(ctx, reader, "Bearer AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", before, server.URL)
			if got != (principal{}) || version != 0 || !errors.Is(err, tc.want) || standingCalls.Load() != 1 || identityCalls.Load() != 0 {
				t.Fatalf("got=%v version=%d err=%v standing=%d identity=%d", got, version, err, standingCalls.Load(), identityCalls.Load())
			}
			if !tc.outage {
				select {
				case <-done:
				case <-time.After(3 * time.Second):
					t.Fatal("standing exchange did not stop")
				}
			}
		})
	}
}
