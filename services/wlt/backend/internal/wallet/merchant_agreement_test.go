package wallet

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"
)

func TestMerchantAgreementStoreAuthority(t *testing.T) {
	for _, tc := range []struct {
		name, role, standing, second, relation string
		changeAfter                            int32
		change                                 string
		want, reads                            int
	}{
		{name: "owner", role: "merchant", standing: "DIRECT", second: "DIRECT", relation: "DIRECT", want: 200, reads: 1},
		{name: "foreign store", role: "merchant", relation: "DIRECT", want: 403},
		{name: "customer", role: "customer", standing: "DIRECT", second: "DIRECT", relation: "DIRECT", want: 403},
		{name: "revoked scope", role: "merchant", standing: "DIRECT", relation: "DIRECT", want: 403, reads: 1},
		{name: "changed relation", role: "merchant", standing: "DIRECT", second: "MARKETPLACE", relation: "DIRECT", want: 403, reads: 1},
		{name: "wrong proposal relation", role: "merchant", standing: "DIRECT", second: "DIRECT", relation: "MARKETPLACE", want: 503, reads: 1},
		{name: "wrong standing actor", role: "merchant", standing: "wrong-actor", second: "DIRECT", relation: "DIRECT", want: 503},
		{name: "revoked during initial standing", role: "merchant", standing: "DIRECT", second: "DIRECT", relation: "DIRECT", changeAfter: 1, change: "revoked", want: 401},
		{name: "revoked during final standing", role: "merchant", standing: "DIRECT", second: "DIRECT", relation: "DIRECT", changeAfter: 2, change: "revoked", want: 401, reads: 1},
		{name: "actor changed during final standing", role: "merchant", standing: "DIRECT", second: "DIRECT", relation: "DIRECT", changeAfter: 2, change: "actor", want: 401, reads: 1},
		{name: "role changed during final standing", role: "merchant", standing: "DIRECT", second: "DIRECT", relation: "DIRECT", changeAfter: 2, change: "role", want: 403, reads: 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var checks atomic.Int32
			owner := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				w.Header().Set("Cache-Control", "no-store")
				if r.URL.Path == "/v1/sessions/current" {
					actor, role := "merchant-one", tc.role
					if tc.changeAfter > 0 && checks.Load() >= tc.changeAfter {
						switch tc.change {
						case "revoked":
							writeIdentityRejectionFixture(w, http.StatusUnauthorized)
							return
						case "actor":
							actor = "merchant-two"
						case "role":
							role = "customer"
						}
					}
					_ = json.NewEncoder(w).Encode(principal{ActorID: actor, Role: role, Expires: time.Now().Add(time.Hour)})
					return
				}
				if r.URL.Path != "/v1/stores/mine" {
					t.Errorf("unexpected owner path %s", r.URL.Path)
					w.WriteHeader(404)
					return
				}
				rel := tc.standing
				if checks.Add(1) > 1 {
					rel = tc.second
				}
				actor := "merchant-one"
				if rel == "wrong-actor" {
					actor = "merchant-two"
					rel = "DIRECT"
				}
				if rel == "" {
					fmt.Fprintf(w, `{"actorId":%q,"stores":[]}`, actor)
					return
				}
				fmt.Fprintf(w, `{"actorId":%q,"stores":[{"id":"store-a","name":"Shop","relation":%q,"published":true}]}`, actor, rel)
			}))
			defer owner.Close()
			reads := 0
			handler := newWalletReadRoutes(fixtureAgreementPeers(t, owner.URL), nil, nil, func(_ context.Context, store string) (agreementResult, error) {
				reads++
				proposal := validAgreementReadFixture()
				proposal.Relation = tc.relation
				return agreementResult{StoreID: store, Proposal: proposal}, nil
			}, nil, nil)
			req := httptest.NewRequest(http.MethodGet, "/v1/merchants/stores/store-a/commercial-agreement", nil)
			req.Header.Set("Authorization", "Bearer "+"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, req)
			if rec.Code != tc.want || reads != tc.reads {
				t.Fatalf("status=%d reads=%d body=%s", rec.Code, reads, rec.Body.String())
			}
			if rec.Header().Get("Cache-Control") != "no-store" {
				t.Fatal("owner read and denial must not be cached")
			}
			if tc.want != 200 {
				var body map[string]any
				if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil || len(body) != 1 || body["error"] == nil {
					t.Fatalf("denial must contain only the public error: %s", rec.Body.String())
				}
			}
			if tc.role != "merchant" && checks.Load() != 0 {
				t.Fatal("non-Merchant session reached DSH")
			}
		})
	}
}

// Nested authority observations must retain the earliest expiry, not extend
// the request's authority when a later receipt reports a longer lifetime.
func TestAgreementAuthorityRetainsEarliestSessionExpiry(t *testing.T) {
	for _, mode := range []string{"finance-read", "merchant-read", "finance-command", "merchant-command"} {
		t.Run(mode, func(t *testing.T) {
			early := time.Now().UTC().Truncate(time.Second).Add(time.Minute)
			late := early.Add(time.Hour)
			var calls atomic.Int32
			role := "merchant"
			if mode == "finance-read" || mode == "finance-command" {
				role = "operator"
			}
			owner := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				w.Header().Set("Cache-Control", "no-store")
				switch r.URL.Path {
				case sessionPath:
					expiry := late
					if calls.Add(1) == 1 {
						expiry = early
					}
					_ = json.NewEncoder(w).Encode(principal{ActorID: "actor-one", Role: role, Expires: expiry})
				case financePermissionPath:
					fmt.Fprint(w, `{"actorId":"actor-one","permission":"finance"}`)
				case merchantStandingPath:
					fmt.Fprint(w, `{"actorId":"actor-one","stores":[{"id":"store-a","name":"Shop","relation":"DIRECT","published":true}]}`)
				case "/v1/operators/stores/store-a/financial-standing":
					fmt.Fprint(w, `{"actorId":"actor-one","storeId":"store-a","relation":"DIRECT","ownerActorId":"merchant-one"}`)
				default:
					t.Errorf("unexpected owner path %s", r.URL.Path)
					w.WriteHeader(404)
				}
			}))
			defer owner.Close()
			peers, err := newAgreementPeers(owner.URL, owner.URL, false)
			if err != nil {
				t.Fatal(err)
			}
			auth := "Bearer AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
			var got principal
			var status int
			switch mode {
			case "finance-read", "merchant-read":
				operation := merchantReview
				if role == "operator" {
					operation = financeReview
				}
				a := agreementReadAuthority{scope: agreementAuthority{agreementPeers: peers, operation: operation, store: "store-a"}}
				got, status = a.verify(t.Context(), auth)
			default:
				operation := merchantDecision
				if role == "operator" {
					operation = financeDecision
				}
				a := agreementAuthority{agreementPeers: peers, operation: operation, auth: auth, store: "store-a"}
				got, _, err = a.current(t.Context())
				if err != nil {
					t.Fatal(err)
				}
				status = 200
			}
			if status != 200 || !got.Expires.Equal(early) {
				t.Fatalf("authority extended: status=%d expiry=%s want=%s", status, got.Expires, early)
			}
		})
	}
}

func TestAgreementCommandReceiptRequiresCurrentAuthority(t *testing.T) {
	for _, tc := range []struct {
		name                                                    string
		before, after, outcome, commitErr                       error
		changeStanding, switchActor, cancelAfter, shortenBefore bool
		want                                                    error
		commits, observations                                   int
	}{
		{name: "recorded or replayed", commits: 1, observations: 2},
		{name: "precommit revoked", before: ErrAgreementUnauthorized, want: ErrAgreementUnauthorized, observations: 1},
		{name: "precommit conflict", outcome: ErrAgreementConflict, want: ErrAgreementConflict, observations: 1},
		{name: "private conflict denied", before: ErrAgreementForbidden, outcome: ErrAgreementConflict, want: ErrAgreementForbidden, observations: 1},
		{name: "commit acknowledgement lost", commitErr: ErrAgreementUnconfirmed, want: ErrAgreementUnconfirmed, commits: 1, observations: 1},
		{name: "postcommit revoked", after: ErrAgreementUnauthorized, want: ErrAgreementUnconfirmed, commits: 1, observations: 2},
		{name: "postcommit forbidden", after: ErrAgreementForbidden, want: ErrAgreementUnconfirmed, commits: 1, observations: 2},
		{name: "postcommit owner outage", after: ErrAgreementUnconfirmed, want: ErrAgreementUnconfirmed, commits: 1, observations: 2},
		{name: "postcommit Store transfer", changeStanding: true, want: ErrAgreementUnconfirmed, commits: 1, observations: 2},
		{name: "postcommit switched actor", switchActor: true, want: ErrAgreementUnconfirmed, commits: 1, observations: 2},
		{name: "postcommit cancellation", cancelAfter: true, want: ErrAgreementUnconfirmed, commits: 1, observations: 1},
		{name: "precommit expired proof", shortenBefore: true, want: ErrAgreementUnauthorized, observations: 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			for _, receipt := range []string{"RECORDED", "REPLAYED"} {
				ctx, cancel := context.WithCancel(t.Context())
				actor := principal{ActorID: "actor-one", Role: "operator", Expires: time.Now().Add(time.Hour)}
				standing := financialStanding{ActorID: actor.ActorID, StoreID: "store-a", Relation: "DIRECT", OwnerActorID: "merchant-one"}
				commits, observations := 0, 0
				observe := func(context.Context) (principal, financialStanding, error) {
					observations++
					current, scope := actor, standing
					if observations == 1 {
						if tc.shortenBefore {
							current.Expires = time.Now().Add(-time.Second)
						}
						return current, scope, tc.before
					}
					if tc.changeStanding {
						scope.OwnerActorID = "merchant-two"
					}
					if tc.switchActor {
						current.ActorID = "actor-two"
					}
					return current, scope, tc.after
				}
				got, expires, err := completeAgreementCommand(ctx, observe, actor, standing, receipt, tc.outcome, func(context.Context) error { return nil }, func() error {
					commits++
					if tc.cancelAfter {
						cancel()
					}
					return tc.commitErr
				})
				if tc.want == nil || tc.want == ErrAgreementConflict {
					if !expires.Equal(actor.Expires) {
						t.Fatalf("missing owner disclosure expiry: %v", expires)
					}
				} else if !expires.IsZero() {
					t.Fatalf("unconfirmed or rejected result carries disclosure authority: %v", expires)
				}
				cancel()
				wantReceipt := receipt
				if tc.want != nil {
					wantReceipt = ""
				}
				if got != wantReceipt || err != tc.want || commits != tc.commits || observations != tc.observations {
					t.Fatalf("receipt=%q err=%v commits=%d observations=%d", got, err, commits, observations)
				}
			}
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
					got, status = reader.finance(t.Context(), auth)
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

func TestAgreementStandingStopsAtSessionDeadline(t *testing.T) {
	var sessions atomic.Int32
	standingCancelled := make(chan struct{}, 1)
	owner := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		switch r.URL.Path {
		case sessionPath:
			_ = json.NewEncoder(w).Encode(principal{ActorID: "merchant-one", Role: "merchant", Expires: time.Now().Add(500 * time.Millisecond)})
			sessions.Add(1)
		case merchantStandingPath:
			select {
			case <-r.Context().Done():
				standingCancelled <- struct{}{}
				return
			case <-time.After(1100 * time.Millisecond):
			}
			fmt.Fprint(w, "{\"actorId\":\"merchant-one\",\"stores\":[{\"id\":\"store-a\",\"name\":\"Shop\",\"relation\":\"DIRECT\",\"published\":true}]}")
		default:
			t.Errorf("unexpected path %s", r.URL.Path)
			w.WriteHeader(404)
		}
	}))
	defer owner.Close()
	peers := fixtureAgreementPeers(t, owner.URL)
	a := agreementAuthority{agreementPeers: peers, auth: "Bearer AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", store: "store-a", operation: merchantReview}
	if _, _, err := a.current(t.Context()); err == nil {
		t.Fatal("expired standing admitted")
	}
	if sessions.Load() != 1 {
		t.Errorf("expired authority contacted Identity again: %d", sessions.Load())
	}
	select {
	case <-standingCancelled:
	case <-time.After(time.Second):
		t.Error("standing exchange not cancelled at admitted deadline")
	}
}

func TestAgreementReceiptDoesNotObserveAfterCommitExpiry(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		start := time.Now()
		actor := principal{ActorID: "actor-one", Role: "operator", Expires: start.Add(time.Hour)}
		standing := financialStanding{ActorID: actor.ActorID, StoreID: "store-a", Relation: "DIRECT", OwnerActorID: "merchant-one"}
		observations, commits := 0, 0
		got, _, err := completeAgreementCommand(t.Context(), func(ctx context.Context) (principal, financialStanding, error) {
			observations++
			deadline, ok := ctx.Deadline()
			if !ok || !deadline.Equal(actor.Expires) {
				t.Errorf("observation outside authority: %v", deadline)
			}
			current := actor
			current.Expires = start.Add(time.Second)
			return current, standing, nil
		}, actor, standing, "RECORDED", nil, func(context.Context) error { return nil }, func() error { commits++; time.Sleep(time.Second); return nil })
		if got != "" || err != ErrAgreementUnconfirmed || commits != 1 || observations != 1 {
			t.Fatalf("receipt=%q err=%v commits=%d observations=%d", got, err, commits, observations)
		}
	})
}

func TestAgreementCommandCannotCommitAfterObservedExpiry(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		actor := principal{ActorID: "actor-one", Role: "operator", Expires: time.Now().Add(time.Hour)}
		standing := financialStanding{ActorID: actor.ActorID, StoreID: "store-a", Relation: "DIRECT", OwnerActorID: "merchant-one"}
		current := actor
		current.Expires = time.Now().Add(time.Second)
		commits := 0
		got, _, err := completeAgreementCommand(t.Context(), func(context.Context) (principal, financialStanding, error) {
			return current, standing, nil
		}, actor, standing, "RECORDED", nil, func(context.Context) error {
			time.Sleep(2 * time.Second) // final database admission delay
			return nil
		}, func() error {
			commits++
			return nil
		})
		if got != "" || err != ErrAgreementUnconfirmed || commits != 0 {
			t.Fatalf("expired authority: receipt=%q err=%v commits=%d", got, err, commits)
		}
	})
}

func validAgreementReadFixture() *agreementProposal {
	points := int32(100)
	return &agreementProposal{
		Version: 1, OperationID: "proposal-001", Relation: "DIRECT",
		FeeModel: "COMMISSION", Collector: "STORE_MANAGED", Currency: "YER",
		CommissionBasisPoints: &points, FulfillmentModes: []string{"CUSTOMER_PICKUP"},
		ProposedEffectiveAt: time.Date(2027, 1, 2, 0, 0, 0, 123456000, time.UTC),
		ReviewState:         "AWAITING_MERCHANT_CONSENT",
	}
}

func TestAgreementReadAdmitsExactProjection(t *testing.T) {
	for _, role := range []string{"operator", "merchant"} {
		t.Run(role, func(t *testing.T) {
			actor := role + "-one"
			owner := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				w.Header().Set("Cache-Control", "no-store")
				switch r.URL.Path {
				case "/v1/sessions/current":
					_ = json.NewEncoder(w).Encode(principal{ActorID: actor, Role: role, Expires: time.Now().Add(time.Hour)})
				case "/v1/operators/me/permissions/finance":
					fmt.Fprintf(w, `{"actorId":%q,"permission":"finance"}`, actor)
				case "/v1/stores/mine":
					fmt.Fprintf(w, `{"actorId":%q,"stores":[{"id":"store-a","name":"Shop","relation":"DIRECT","published":true}]}`, actor)
				case "/v1/operators/stores/store-a/financial-standing":
					_ = json.NewEncoder(w).Encode(financialStanding{ActorID: actor, StoreID: "store-a", Relation: "DIRECT", OwnerActorID: "merchant-one"})
				default:
					t.Errorf("unexpected owner path %s", r.URL.Path)
					w.WriteHeader(404)
				}
			}))
			defer owner.Close()
			for _, tc := range []struct {
				name string
				edit func(*agreementResult)
				want int
			}{
				{"commission", func(*agreementResult) {}, 200},
				{"absent", func(r *agreementResult) { r.Proposal = nil }, 200},
				{"subscription", func(r *agreementResult) {
					p := r.Proposal
					amount := "9223372036854775807"
					days := int32(2147483647)
					p.FeeModel = "SUBSCRIPTION"
					p.CommissionBasisPoints = nil
					p.SubscriptionAmountYER = &amount
					p.SubscriptionPeriodDays = &days
				}, 200},
				{"max version", func(r *agreementResult) { r.Proposal.Version = 9007199254740991 }, 200},
				{"other store", func(r *agreementResult) { r.StoreID = "store-b" }, 503},
				{"other absent store", func(r *agreementResult) { r.StoreID = "store-b"; r.Proposal = nil }, 503},
				{"version zero", func(r *agreementResult) { r.Proposal.Version = 0 }, 503},
				{"version overflow", func(r *agreementResult) { r.Proposal.Version = 9007199254740992 }, 503},
				{"operation", func(r *agreementResult) { r.Proposal.OperationID = "bad id" }, 503},
				{"relation", func(r *agreementResult) { r.Proposal.Relation = "UNKNOWN" }, 503},
				{"collector", func(r *agreementResult) { r.Proposal.Collector = "UNKNOWN" }, 503},
				{"currency", func(r *agreementResult) { r.Proposal.Currency = "USD" }, 503},
				{"state", func(r *agreementResult) { r.Proposal.ReviewState = "UNKNOWN" }, 503},
				{"empty modes", func(r *agreementResult) { r.Proposal.FulfillmentModes = nil }, 503},
				{"duplicate modes", func(r *agreementResult) { r.Proposal.FulfillmentModes = []string{"CUSTOMER_PICKUP", "CUSTOMER_PICKUP"} }, 503},
				{"unknown mode", func(r *agreementResult) { r.Proposal.FulfillmentModes = []string{"UNKNOWN"} }, 503},
				{"zero instant", func(r *agreementResult) { r.Proposal.ProposedEffectiveAt = time.Time{} }, 503},
				{"fraction", func(r *agreementResult) {
					r.Proposal.ProposedEffectiveAt = r.Proposal.ProposedEffectiveAt.Add(time.Nanosecond)
				}, 503},
				{"offset", func(r *agreementResult) {
					r.Proposal.ProposedEffectiveAt = r.Proposal.ProposedEffectiveAt.In(time.FixedZone("offset", 3600))
				}, 503},
				{"unknown fee", func(r *agreementResult) { r.Proposal.FeeModel = "UNKNOWN" }, 503},
				{"missing points", func(r *agreementResult) { r.Proposal.CommissionBasisPoints = nil }, 503},
				{"negative points", func(r *agreementResult) { n := int32(-1); r.Proposal.CommissionBasisPoints = &n }, 503},
				{"excess points", func(r *agreementResult) { n := int32(10001); r.Proposal.CommissionBasisPoints = &n }, 503},
				{"mixed fee", func(r *agreementResult) { n := "10"; r.Proposal.SubscriptionAmountYER = &n }, 503},
				{"missing subscription", func(r *agreementResult) { r.Proposal.FeeModel = "SUBSCRIPTION"; r.Proposal.CommissionBasisPoints = nil }, 503},
				{"subscription overflow", func(r *agreementResult) {
					p := r.Proposal
					n := "9223372036854775808"
					days := int32(1)
					p.FeeModel = "SUBSCRIPTION"
					p.CommissionBasisPoints = nil
					p.SubscriptionAmountYER = &n
					p.SubscriptionPeriodDays = &days
				}, 503},
				{"subscription noncanonical", func(r *agreementResult) {
					p := r.Proposal
					n := "01"
					days := int32(1)
					p.FeeModel = "SUBSCRIPTION"
					p.CommissionBasisPoints = nil
					p.SubscriptionAmountYER = &n
					p.SubscriptionPeriodDays = &days
				}, 503},
				{"subscription zero period", func(r *agreementResult) {
					p := r.Proposal
					n := "1"
					days := int32(0)
					p.FeeModel = "SUBSCRIPTION"
					p.CommissionBasisPoints = nil
					p.SubscriptionAmountYER = &n
					p.SubscriptionPeriodDays = &days
				}, 503},
			} {
				t.Run(tc.name, func(t *testing.T) {
					result := agreementResult{StoreID: "store-a", Proposal: validAgreementReadFixture()}
					tc.edit(&result)
					h := newWalletReadRoutes(fixtureAgreementPeers(t, owner.URL), nil, nil, func(_ context.Context, store string) (agreementResult, error) {
						if store != "store-a" {
							t.Errorf("unexpected store %q", store)
						}
						return result, nil
					}, nil, nil)
					req := httptest.NewRequest(http.MethodGet, "/v1/"+role+"s/stores/store-a/commercial-agreement", nil)
					req.Header.Set("Authorization", "Bearer AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")
					rec := httptest.NewRecorder()
					h.ServeHTTP(rec, req)
					if rec.Code != tc.want || rec.Header().Get("Cache-Control") != "no-store" {
						t.Fatalf("status=%d want=%d body=%s", rec.Code, tc.want, rec.Body.String())
					}
					if tc.want == 503 {
						var body map[string]string
						if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil || len(body) != 1 || body["error"] != "OWNER_UNAVAILABLE" {
							t.Fatalf("unexpected error: %s", rec.Body.String())
						}
					}
				})
			}
		})
	}
}

// The read-only Finance route must admit the same current Store facts as
// the existing agreement command authority, including recheck at disclosure.
func TestFinanceAgreementReadRequiresCurrentStoreStanding(t *testing.T) {
	for _, tc := range []struct {
		name, first, second, relation string
		noOrigin                      bool
		want, reads, standingCalls    int
	}{
		{name: "current standing", first: "current", second: "current", relation: "DIRECT", want: 200, reads: 1, standingCalls: 2},
		{name: "missing DSH", noOrigin: true, relation: "DIRECT", want: 503},
		{name: "unknown Store", first: "absent", relation: "DIRECT", want: 503, standingCalls: 1},
		{name: "denied Store", first: "forbidden", relation: "DIRECT", want: 403, standingCalls: 1},
		{name: "wrong actor", first: "actor", relation: "DIRECT", want: 503, standingCalls: 1},
		{name: "wrong Store", first: "store", relation: "DIRECT", want: 503, standingCalls: 1},
		{name: "invalid owner", first: "owner", relation: "DIRECT", want: 503, standingCalls: 1},
		{name: "owner transfer", first: "current", second: "transfer", relation: "DIRECT", want: 403, reads: 1, standingCalls: 2},
		{name: "relation change", first: "current", second: "relation", relation: "DIRECT", want: 403, reads: 1, standingCalls: 2},
		{name: "final standing unavailable", first: "current", second: "absent", relation: "DIRECT", want: 503, reads: 1, standingCalls: 2},
		{name: "final standing denied", first: "current", second: "forbidden", relation: "DIRECT", want: 403, reads: 1, standingCalls: 2},
		{name: "proposal relation mismatch", first: "current", second: "current", relation: "MARKETPLACE", want: 503, reads: 1, standingCalls: 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var calls atomic.Int32
			owner := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Cache-Control", "no-store")
				w.Header().Set("Content-Type", "application/json")
				switch r.URL.Path {
				case sessionPath:
					_ = json.NewEncoder(w).Encode(principal{ActorID: "operator-one", Role: "operator", Expires: time.Now().Add(time.Hour)})
				case financePermissionPath:
					fmt.Fprint(w, "{\"actorId\":\"operator-one\",\"permission\":\"finance\"}")
				case "/v1/operators/stores/store-a/financial-standing":
					state := tc.first
					if calls.Add(1) > 1 {
						state = tc.second
					}
					actor, store, relation, merchant := "operator-one", "store-a", "DIRECT", "merchant-one"
					switch state {
					case "absent":
						w.WriteHeader(404)
						fmt.Fprint(w, "{\"code\":\"STORE_NOT_FOUND\"}")
						return
					case "forbidden":
						w.WriteHeader(403)
						fmt.Fprint(w, "{\"code\":\"STORE_OPERATION_FORBIDDEN\"}")
						return
					case "actor":
						actor = "operator-two"
					case "store":
						store = "store-b"
					case "owner":
						merchant = ""
					case "transfer":
						merchant = "merchant-two"
					case "relation":
						relation = "MARKETPLACE"
					}
					_ = json.NewEncoder(w).Encode(financialStanding{ActorID: actor, StoreID: store, Relation: relation, OwnerActorID: merchant})
				default:
					t.Errorf("unexpected owner path %s", r.URL.Path)
					w.WriteHeader(404)
				}
			}))
			defer owner.Close()
			reads := 0
			peers := fixtureAgreementPeers(t, owner.URL)
			if tc.noOrigin {
				// Deliberately inject a missing peer after construction to
				// verify the read boundary independently of startup refusal.
				peers.dshOrigin = ""
			}
			h := newWalletReadRoutes(peers, nil, nil, func(_ context.Context, store string) (agreementResult, error) {
				reads++
				p := validAgreementReadFixture()
				p.Relation = tc.relation
				return agreementResult{StoreID: store, Proposal: p}, nil
			}, nil, nil)
			req := httptest.NewRequest(http.MethodGet, "/v1/operators/stores/store-a/commercial-agreement", nil)
			req.Header.Set("Authorization", "Bearer AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			if rec.Code != tc.want || reads != tc.reads || int(calls.Load()) != tc.standingCalls {
				t.Fatalf("status=%d reads=%d standing=%d want=%d/%d/%d", rec.Code, reads, calls.Load(), tc.want, tc.reads, tc.standingCalls)
			}
			if tc.want != 200 {
				var denial map[string]string
				if json.Unmarshal(rec.Body.Bytes(), &denial) != nil || len(denial) != 1 || denial["error"] == "" {
					t.Fatal("private proposal escaped denial")
				}
			}
		})
	}
}

func TestBrowserMerchantAgreementUsesSeparateScopedDirectoryGrant(t *testing.T) {
	const origin = "http://merchant.bthwani.localhost:8082"
	const reviewPath = "/v1/merchants/stores/store-a/commercial-agreement"
	for _, tc := range []struct {
		mode                  string
		status, reads, writes int
	}{
		{"review", 200, 1, 0}, {"decide", 200, 0, 1}, {"replay", 200, 0, 1},
		{"foreign-store", 403, 0, 0}, {"revoked", 401, 0, 0}, {"wrong-operation", 401, 0, 0},
		{"missing-peer", 503, 0, 0}, {"same-peer", 503, 0, 0},
		{"foreign-role", 403, 0, 0}, {"native", 401, 0, 0}, {"finance-route", 403, 0, 0},
		{"preflight", 204, 0, 0},
	} {
		t.Run(tc.mode, func(t *testing.T) {
			const writeGrant = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
			const standingGrant = "BAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
			var identityCalls, standingCalls atomic.Int32
			operation := "recordIsolatedMerchantAgreementDecision"
			if tc.mode == "review" {
				operation = "getOwnedMerchantCommercialAgreementReview"
			}
			peer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				w.Header().Set("Cache-Control", "no-store")
				switch r.URL.Path {
				case "/v1/internal/browser/owner-session":
					call := identityCalls.Add(1)
					if r.Header.Get("Authorization") != "Bearer "+writeGrant || r.Header.Get("X-Bthwani-Owner-Operation") != operation {
						t.Error("operation grant changed")
					}
					if tc.mode == "wrong-operation" || (tc.mode == "revoked" && call > 1) {
						writeIdentityRejectionFixture(w, 401)
						return
					}
					grant := standingGrant
					if tc.mode == "missing-peer" {
						grant = ""
					}
					if tc.mode == "same-peer" {
						grant = writeGrant
					}
					fmt.Fprintf(w, "{\"actorId\":\"merchant-one\",\"role\":\"merchant\",\"sessionExpiresAt\":%q,\"standingGrant\":%q}", time.Now().Add(20*time.Second).UTC().Format(time.RFC3339Nano), grant)
				case merchantStandingPath:
					standingCalls.Add(1)
					if r.Header.Get("Authorization") != "Bearer "+standingGrant || r.Header.Get("X-Bthwani-Owner-Operation") != "" {
						t.Error("WLT grant or caller operation leaked to DSH")
					}
					if tc.mode == "foreign-store" {
						fmt.Fprint(w, "{\"actorId\":\"merchant-one\",\"stores\":[]}")
						return
					}
					fmt.Fprint(w, "{\"actorId\":\"merchant-one\",\"stores\":[{\"id\":\"store-a\",\"name\":\"Shop\",\"relation\":\"DIRECT\",\"published\":true}]}")
				default:
					t.Error("uncontracted owner request")
					w.WriteHeader(404)
				}
			}))
			defer peer.Close()
			reads, writes := 0, 0
			mux := newWalletReadRoutes(fixtureAgreementPeers(t, peer.URL), nil, nil, func(_ context.Context, store string) (agreementResult, error) {
				reads++
				return agreementResult{StoreID: store}, nil
			}, nil, nil)
			peers, err := newAgreementPeers(peer.URL, peer.URL, false)
			if err != nil {
				t.Fatal(err)
			}
			mountAgreementCommandRoutes(mux, func(ctx context.Context, token string, d AgreementDecision) (string, time.Time, error) {
				authority, err := agreementCommandAuthority(peers, token, d.StoreID, merchantDecision)
				if err != nil {
					return "", time.Time{}, err
				}
				actor, standing, err := authority.current(ctx)
				if err != nil {
					return "", time.Time{}, err
				}
				if actor.ActorID != "merchant-one" || standing.OwnerActorID != actor.ActorID || standing.StoreID != "store-a" || d.OperationID != "decision-001" {
					t.Fatal("wrong owner effect")
				}
				writes++
				// The synthetic executor proves the authority and receipt path,
				// not a durable PostgreSQL mutation.
				if tc.mode == "replay" {
					return "REPLAYED", actor.Expires, nil
				}
				return "RECORDED", actor.Expires, nil
			}, nil, nil)
			origins, err := parseBrowserOrigins(origin + ",http://customer.bthwani.localhost:8081")
			if err != nil {
				t.Fatal(err)
			}
			var r *http.Request
			switch tc.mode {
			case "review":
				r = httptest.NewRequest("GET", reviewPath, nil)
			case "finance-route":
				r = decisionRequest(financeDecisionPath, validDecisionBody)
			case "preflight":
				r = httptest.NewRequest("OPTIONS", merchantDecisionPath, nil)
				r.Header.Set("Access-Control-Request-Method", "POST")
				r.Header.Set("Access-Control-Request-Headers", "authorization,content-type")
			default:
				r = decisionRequest(merchantDecisionPath, validDecisionBody)
			}
			source := origin
			if tc.mode == "foreign-role" {
				source = "http://customer.bthwani.localhost:8081"
			}
			r.Header.Set("Origin", source)
			if r.Method != "OPTIONS" {
				r.Header.Set("Authorization", "Bearer "+writeGrant)
			}
			if tc.mode == "native" {
				r.Header.Set("Authorization", "Bearer AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")
			}
			rec := httptest.NewRecorder()
			walletTransport(mux, origins).ServeHTTP(rec, r)
			if rec.Code != tc.status || reads != tc.reads || writes != tc.writes {
				t.Fatalf("status=%d reads=%d writes=%d body=%s", rec.Code, reads, writes, rec.Body.String())
			}
			if tc.mode == "review" && (identityCalls.Load() != 4 || standingCalls.Load() != 2) {
				t.Fatal("read lacked authority recheck")
			}
			if (tc.mode == "decide" || tc.mode == "replay") && (identityCalls.Load() != 2 || standingCalls.Load() != 1) {
				t.Fatal("command lacked authority recheck")
			}
			if (tc.mode == "foreign-role" || tc.mode == "native" || tc.mode == "finance-route" || tc.mode == "preflight") && identityCalls.Load() != 0 {
				t.Fatal("foreign transport reached Identity")
			}
			if rec.Code != 200 && (strings.Contains(rec.Body.String(), "merchant-one") || strings.Contains(rec.Body.String(), standingGrant)) {
				t.Fatal("denial disclosed authority")
			}
		})
	}
}

func TestFinanceOwnerGrantAuthority(t *testing.T) {
	const grant = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
	const delegated = "BAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
	for _, op := range []agreementOperation{financeReview, financeProposal, financeDecision} {
		for _, mode := range []string{"admitted", "revoked", "permission-denied", "missing-permission", "same-grant", "foreign-store", "foreign-actor", "wrong-role"} {
			t.Run(string(op)+"/"+mode, func(t *testing.T) {
				var checks, standings int
				peer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					w.Header().Set("Content-Type", "application/json")
					w.Header().Set("Cache-Control", "no-store")
					switch r.URL.Path {
					case "/v1/internal/browser/owner-session":
						checks++
						if r.Header.Get("Authorization") != "Bearer "+grant || r.Header.Get("X-Bthwani-Owner-Operation") != string(op) {
							t.Error("wrong owner operation")
						}
						if mode == "revoked" && checks == 2 {
							writeIdentityRejectionFixture(w, 401)
							return
						}
						if mode == "permission-denied" && checks == 2 {
							w.WriteHeader(403)
							fmt.Fprint(w, "{\"error\":\"FORBIDDEN\"}")
							return
						}
						permission, standing, role := "finance", delegated, "operator"
						if mode == "missing-permission" {
							permission = ""
						}
						if mode == "same-grant" {
							standing = grant
						}
						if mode == "wrong-role" {
							role = "merchant"
						}
						fmt.Fprintf(w, "{\"actorId\":\"operator-one\",\"role\":%q,\"permission\":%q,\"sessionExpiresAt\":%q,\"standingGrant\":%q}", role, permission, time.Now().Add(20*time.Second).UTC().Format(time.RFC3339Nano), standing)
					case "/v1/operators/stores/store-a/financial-standing":
						standings++
						if r.Header.Get("Authorization") != "Bearer "+delegated || r.Header.Get("X-Bthwani-Owner-Operation") != "" {
							t.Error("WLT authority crossed into DSH")
						}
						store, actor := "store-a", "operator-one"
						if mode == "foreign-store" {
							store = "store-b"
						}
						if mode == "foreign-actor" {
							actor = "operator-two"
						}
						fmt.Fprintf(w, "{\"actorId\":%q,\"storeId\":%q,\"relation\":\"DIRECT\",\"ownerActorId\":\"merchant-one\"}", actor, store)
					default:
						t.Error("uncontracted request", r.URL.Path)
						w.WriteHeader(404)
					}
				}))
				defer peer.Close()
				peers, err := newAgreementPeers(peer.URL, peer.URL, false)
				if err != nil {
					t.Fatal(err)
				}
				authority := agreementAuthority{agreementPeers: peers, auth: "Bearer " + grant, store: "store-a", operation: op}
				actor, standing, err := authority.current(context.Background())
				switch mode {
				case "admitted":
					if err != nil || actor.ActorID != "operator-one" || standing.StoreID != "store-a" || standing.OwnerActorID != "merchant-one" || checks != 2 || standings != 1 {
						t.Fatalf("authority not established: %v %d %d", err, checks, standings)
					}
				case "revoked":
					if err != ErrAgreementUnauthorized || checks != 2 || standings != 1 {
						t.Fatalf("revoked authority: %v", err)
					}
				case "permission-denied":
					if err != ErrAgreementForbidden || checks != 2 || standings != 1 {
						t.Fatalf("revoked permission: %v", err)
					}
				default:
					if err != ErrAgreementUnconfirmed || checks != 1 {
						t.Fatalf("invalid owner evidence admitted: %v", err)
					}
				}
			})
		}
	}
}
