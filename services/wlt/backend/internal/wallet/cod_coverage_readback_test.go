package wallet

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestCaptainCodCoverageValidation(t *testing.T) {
	valid := captainCodCoverage{
		ActorID:                  "captain-1",
		Currency:                 "YER",
		PostedPersonalFundingYER: "1000",
		ActiveCodHoldYER:         "300",
		DebitedCodYER:            "200",
		AvailableCodCoverYER:     "500",
	}
	if !valid.validFor("captain-1") {
		t.Fatal("valid COD coverage rejected")
	}
	// Exact conservation with >int64 38-digit aggregate amounts.
	large := captainCodCoverage{
		ActorID:                  "captain-1",
		Currency:                 "YER",
		PostedPersonalFundingYER: "99999999999999999999999999999999999999",
		ActiveCodHoldYER:         "33333333333333333333333333333333333333",
		DebitedCodYER:            "33333333333333333333333333333333333333",
		AvailableCodCoverYER:     "33333333333333333333333333333333333333",
	}
	if !large.validFor("captain-1") {
		t.Fatal("large conserved COD coverage rejected")
	}
	badCases := []struct {
		name string
		edit func(*captainCodCoverage)
	}{
		{"wrong actor", func(c *captainCodCoverage) { c.ActorID = "captain-2" }},
		{"wrong currency", func(c *captainCodCoverage) { c.Currency = "USD" }},
		{"conservation mismatch", func(c *captainCodCoverage) { c.AvailableCodCoverYER = "501" }},
		{"negative amount", func(c *captainCodCoverage) { c.ActiveCodHoldYER = "-1" }},
		{"leading zero", func(c *captainCodCoverage) { c.DebitedCodYER = "0200" }},
	}
	for _, tc := range badCases {
		t.Run(tc.name, func(t *testing.T) {
			c := valid
			tc.edit(&c)
			if c.validFor("captain-1") {
				t.Fatalf("invalid COD coverage admitted: %+v", c)
			}
		})
	}
}

func TestCaptainCodHoldReadbackValidation(t *testing.T) {
	empty := captainCodHoldReadback{ActorID: "captain-1", AssignmentID: "assign-0001"}
	if !empty.validFor("captain-1", "assign-0001") {
		t.Fatal("absent hold rejected")
	}
	held := captainCodHoldReadback{
		ActorID:      "captain-1",
		AssignmentID: "assign-0001",
		Hold: &captainCodHold{
			OrderID:              "order-0001",
			StoreID:              "store-a",
			RelationshipRevision: 3,
			OrderTotalYER:        "999",
			CashYER:              "300",
			Currency:             "YER",
			State:                "HELD",
		},
	}
	for _, st := range []string{"HELD", "RELEASED", "DEBITED"} {
		h := *held.Hold
		h.State = st
		r := held
		r.Hold = &h
		if !r.validFor("captain-1", "assign-0001") {
			t.Fatalf("valid state %s rejected", st)
		}
	}
	badCases := []struct {
		name string
		edit func(*captainCodHoldReadback)
	}{
		{"wrong actor", func(r *captainCodHoldReadback) { r.ActorID = "captain-2" }},
		{"wrong assignment", func(r *captainCodHoldReadback) { r.AssignmentID = "assign-0002" }},
		{"bad order id", func(r *captainCodHoldReadback) { r.Hold.OrderID = "short" }},
		{"bad store id", func(r *captainCodHoldReadback) { r.Hold.StoreID = "BAD_STORE" }},
		{"zero revision", func(r *captainCodHoldReadback) { r.Hold.RelationshipRevision = 0 }},
		{"zero cash", func(r *captainCodHoldReadback) { r.Hold.CashYER = "0" }},
		{"cash exceeds total", func(r *captainCodHoldReadback) { r.Hold.CashYER = "1000" }},
		{"wrong currency", func(r *captainCodHoldReadback) { r.Hold.Currency = "SAR" }},
		{"unknown state", func(r *captainCodHoldReadback) { r.Hold.State = "PENDING" }},
	}
	for _, tc := range badCases {
		t.Run(tc.name, func(t *testing.T) {
			h := *held.Hold
			r := captainCodHoldReadback{ActorID: held.ActorID, AssignmentID: held.AssignmentID, Hold: &h}
			tc.edit(&r)
			if r.validFor("captain-1", "assign-0001") {
				t.Fatalf("invalid hold readback admitted: %+v", r)
			}
		})
	}
}

func TestCaptainCodReadbackHTTP(t *testing.T) {
	token := strings.Repeat("c", 43)
	for _, tc := range []struct {
		name       string
		path       string
		role       string
		coverage   captainCodCoverage
		covErr     error
		hold       captainCodHoldReadback
		holdErr    error
		wantStatus int
		wantBody   string
	}{
		{
			name: "coverage ok",
			path: "/v1/captains/me/cod-coverage",
			role: "captain",
			coverage: captainCodCoverage{
				ActorID: "cap-1", Currency: "YER",
				PostedPersonalFundingYER: "1000", ActiveCodHoldYER: "300", DebitedCodYER: "200", AvailableCodCoverYER: "500",
			},
			wantStatus: 200,
			wantBody:   `"availableCodCoverYer":"500"`,
		},
		{
			name: "coverage non-conserved fails closed",
			path: "/v1/captains/me/cod-coverage",
			role: "captain",
			coverage: captainCodCoverage{
				ActorID: "cap-1", Currency: "YER",
				PostedPersonalFundingYER: "1000", ActiveCodHoldYER: "300", DebitedCodYER: "200", AvailableCodCoverYER: "999",
			},
			wantStatus: 503,
			wantBody:   `"OWNER_UNAVAILABLE"`,
		},
		{
			name:       "coverage reader error fails closed",
			path:       "/v1/captains/me/cod-coverage",
			role:       "captain",
			covErr:     errors.New("db down"),
			wantStatus: 503,
		},
		{
			name:       "coverage rejects customer role",
			path:       "/v1/captains/me/cod-coverage",
			role:       "customer",
			wantStatus: 403,
		},
		{
			name:       "coverage rejects query string",
			path:       "/v1/captains/me/cod-coverage?actor=cap-2",
			role:       "captain",
			wantStatus: 400,
		},
		{
			name: "hold ok",
			path: "/v1/captains/me/cod-holds/assign-0001",
			role: "captain",
			hold: captainCodHoldReadback{
				ActorID: "cap-1", AssignmentID: "assign-0001",
				Hold: &captainCodHold{
					OrderID: "order-0001", StoreID: "store-a", RelationshipRevision: 2,
					OrderTotalYER: "999", CashYER: "300", Currency: "YER", State: "HELD",
				},
			},
			wantStatus: 200,
			wantBody:   `"state":"HELD"`,
		},
		{
			name:       "hold absent returns null",
			path:       "/v1/captains/me/cod-holds/assign-0001",
			role:       "captain",
			hold:       captainCodHoldReadback{ActorID: "cap-1", AssignmentID: "assign-0001"},
			wantStatus: 200,
			wantBody:   `"hold":null`,
		},
		{
			name:       "hold invalid assignment id rejected",
			path:       "/v1/captains/me/cod-holds/short",
			role:       "captain",
			wantStatus: 400,
		},
		{
			name:       "hold reader error fails closed",
			path:       "/v1/captains/me/cod-holds/assign-0001",
			role:       "captain",
			holdErr:    errors.New("db down"),
			wantStatus: 503,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			identity := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				w.Header().Set("Cache-Control", "no-store")
				fmt.Fprintf(w, `{"actorId":"cap-1","role":%q,"sessionExpiresAt":%q}`, tc.role, time.Now().Add(time.Minute).UTC().Format(time.RFC3339Nano))
			}))
			defer identity.Close()
			peers := fixtureOwnerPeers(t, identity.URL)
			mux := newWalletReadRoutes(peers, nil, nil, nil, nil, nil)
			mountCaptainCodReadRoutes(mux, peers.identity,
				func(context.Context, string) (captainCodCoverage, error) { return tc.coverage, tc.covErr },
				func(context.Context, string, string) (captainCodHoldReadback, error) { return tc.hold, tc.holdErr },
			)
			h := walletTransport(mux, map[string]browserOriginRole{})
			req := httptest.NewRequest(http.MethodGet, tc.path, nil)
			req.Header.Set("Authorization", "Bearer "+token)
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			if rec.Code != tc.wantStatus {
				t.Fatalf("status=%d want=%d body=%s", rec.Code, tc.wantStatus, rec.Body.String())
			}
			if tc.wantBody != "" && !strings.Contains(rec.Body.String(), tc.wantBody) {
				t.Fatalf("body=%s missing %s", rec.Body.String(), tc.wantBody)
			}
			if rec.Code == 200 {
				var check map[string]any
				if err := json.Unmarshal(rec.Body.Bytes(), &check); err != nil {
					t.Fatalf("invalid json: %v", err)
				}
			}
		})
	}
}
