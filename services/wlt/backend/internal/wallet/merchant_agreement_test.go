package wallet

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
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
			handler, err := newHandlerWithHistoryMode(owner.URL, nil, nil, func(_ context.Context, store string) (agreementResult, error) {
				reads++
				proposal := validAgreementReadFixture()
				proposal.Relation = tc.relation
				return agreementResult{StoreID: store, Proposal: proposal}, nil
			}, nil, false, owner.URL)
			if err != nil {
				t.Fatal(err)
			}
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
					h, err := newHandlerWithHistoryMode(owner.URL, nil, nil, func(_ context.Context, store string) (agreementResult, error) {
						if store != "store-a" {
							t.Errorf("unexpected store %q", store)
						}
						return result, nil
					}, nil, false, owner.URL)
					if err != nil {
						t.Fatal(err)
					}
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
