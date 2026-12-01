package wallet

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

const merchantDecisionPath = "/v1/merchants/stores/store-a/commercial-agreement/decisions"
const financeDecisionPath = "/v1/operators/stores/store-a/commercial-agreement/decisions"
const validDecisionBody = `{"version":1,"proposalOperationId":"proposal-001","operationId":"decision-001","decision":"ACCEPTED","reason":"موافقة"}`

func decisionRequest(path, body string) *http.Request {
	r := httptest.NewRequest(http.MethodPost, path, strings.NewReader(body))
	r.Header.Set("Authorization", "Bearer "+strings.Repeat("A", 43))
	r.Header.Set("Content-Type", "application/json")
	return r
}

func TestAgreementDecisionAdmission(t *testing.T) {
	for _, tc := range []struct {
		name, path, body string
		adjust           func(*http.Request)
		status           int
	}{
		{"valid merchant", merchantDecisionPath, validDecisionBody, nil, 200},
		{"valid finance", financeDecisionPath, strings.Replace(validDecisionBody, "ACCEPTED", "FINANCE_APPROVED", 1), nil, 200},
		{"wrong stage", financeDecisionPath, validDecisionBody, nil, 400},
		{"wrong method", merchantDecisionPath, validDecisionBody, func(r *http.Request) { r.Method = "GET" }, 405},
		{"missing authorization", merchantDecisionPath, validDecisionBody, func(r *http.Request) { r.Header.Del("Authorization") }, 401},
		{"duplicate authorization", merchantDecisionPath, validDecisionBody, func(r *http.Request) { r.Header.Add("Authorization", r.Header.Get("Authorization")) }, 401},
		{"query", merchantDecisionPath + "?actorId=other", validDecisionBody, nil, 400},
		{"empty query", merchantDecisionPath + "?", validDecisionBody, nil, 400},
		{"invalid store", strings.Replace(merchantDecisionPath, "store-a", "..", 1), validDecisionBody, nil, 400},
		{"encoded store", strings.Replace(merchantDecisionPath, "store-a", "%73tore-a", 1), validDecisionBody, nil, 400},
		{"double slash", strings.Replace(merchantDecisionPath, "/stores/", "/stores//", 1), validDecisionBody, nil, 400},
		{"unknown member", merchantDecisionPath, strings.Replace(validDecisionBody, "{", `{"actorId":"other",`, 1), nil, 400},
		{"duplicate member", merchantDecisionPath, strings.Replace(validDecisionBody, "{", `{"version":2,`, 1), nil, 400},
		{"case variant", merchantDecisionPath, strings.Replace(validDecisionBody, "version", "Version", 1), nil, 400},
		{"null reason", merchantDecisionPath, strings.Replace(validDecisionBody, `"موافقة"`, "null", 1), nil, 400},
		{"unsafe version", merchantDecisionPath, strings.Replace(validDecisionBody, `"version":1`, `"version":9007199254740992`, 1), nil, 400},
		{"fractional version", merchantDecisionPath, strings.Replace(validDecisionBody, `"version":1`, `"version":1.5`, 1), nil, 400},
		{"invalid unicode", merchantDecisionPath, strings.Replace(validDecisionBody, `"موافقة"`, `"\ud800"`, 1), nil, 400},
		{"second document", merchantDecisionPath, validDecisionBody + " {}", nil, 400},
		{"oversized", merchantDecisionPath, validDecisionBody + strings.Repeat(" ", 4096), nil, 400},
		{"wrong content type", merchantDecisionPath, validDecisionBody, func(r *http.Request) { r.Header.Set("Content-Type", "text/plain") }, 400},
		{"wrong charset", merchantDecisionPath, validDecisionBody, func(r *http.Request) { r.Header.Set("Content-Type", "application/json; charset=latin1") }, 400},
		{"duplicate charset", merchantDecisionPath, validDecisionBody, func(r *http.Request) { r.Header.Set("Content-Type", "application/json; charset=utf-8; charset=utf-8") }, 400},
		{"extended charset", merchantDecisionPath, validDecisionBody, func(r *http.Request) { r.Header.Set("Content-Type", "application/json; charset*=utf-8''utf-8") }, 400},
		{"trailing separator", merchantDecisionPath, validDecisionBody, func(r *http.Request) { r.Header.Set("Content-Type", "application/json;") }, 400},
		{"non HTTP whitespace", merchantDecisionPath, validDecisionBody, func(r *http.Request) { r.Header.Set("Content-Type", "\u00a0application/json") }, 400},
		{"encoding", merchantDecisionPath, validDecisionBody, func(r *http.Request) { r.Header.Set("Content-Encoding", "gzip") }, 400},
		{"wrong length", merchantDecisionPath, validDecisionBody, func(r *http.Request) { r.ContentLength++ }, 400},
		{"chunked", merchantDecisionPath, validDecisionBody, func(r *http.Request) { r.ContentLength = -1; r.TransferEncoding = []string{"chunked"} }, 200},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var calls int
			exec := func(_ context.Context, token string, d AgreementDecision) (string, error) {
				calls++
				if token != strings.Repeat("A", 43) || d.StoreID != "store-a" || d.Version != 1 || d.ProposalOperationID != "proposal-001" || d.OperationID != "decision-001" || d.Reason != "موافقة" {
					t.Fatalf("incorrect command admission %+v", d)
				}
				return "RECORDED", nil
			}
			r := decisionRequest(tc.path, tc.body)
			if tc.adjust != nil {
				tc.adjust(r)
			}
			rec := httptest.NewRecorder()
			agreementCommandRoutes(exec, exec, nil).ServeHTTP(rec, r)
			wantCalls := 0
			if tc.status == 200 {
				wantCalls = 1
			}
			if rec.Code != tc.status || calls != wantCalls || rec.Header().Get("Cache-Control") != "no-store" {
				t.Fatalf("status=%d calls=%d response=%s", rec.Code, calls, rec.Body.String())
			}
			if tc.status == 200 {
				var receipt agreementDecisionReceipt
				if json.Unmarshal(rec.Body.Bytes(), &receipt) != nil || receipt != (agreementDecisionReceipt{StoreID: "store-a", Version: 1, ProposalOperationID: "proposal-001", OperationID: "decision-001", State: "RECORDED"}) {
					t.Fatalf("invalid receipt %s", rec.Body.String())
				}
			}
		})
	}
}

func TestAgreementDecisionOwnerOutcomes(t *testing.T) {
	for _, tc := range []struct {
		name, state string
		err         error
		code        int
		public      string
	}{
		{"recorded", "RECORDED", nil, 200, ""},
		{"replayed", "REPLAYED", nil, 200, ""},
		{"invalid", "", ErrAgreementInvalid, 400, "INVALID_REQUEST"},
		{"unauthorized", "", ErrAgreementUnauthorized, 401, "UNAUTHORIZED"},
		{"forbidden", "", ErrAgreementForbidden, 403, "FORBIDDEN"},
		{"conflict", "", ErrAgreementConflict, 409, "DECISION_CONFLICT"},
		{"uncertain", "", ErrAgreementUnconfirmed, 503, "DECISION_UNCONFIRMED"},
		{"unexpected", "", errors.New("private database detail"), 503, "DECISION_UNCONFIRMED"},
		{"invalid state", "ACTIVE", nil, 503, "DECISION_UNCONFIRMED"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			exec := func(_ context.Context, _ string, _ AgreementDecision) (string, error) { return tc.state, tc.err }
			rec := httptest.NewRecorder()
			agreementCommandRoutes(exec, nil, nil).ServeHTTP(rec, decisionRequest(merchantDecisionPath, validDecisionBody))
			if rec.Code != tc.code {
				t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
			}
			if tc.code != 200 {
				var body map[string]string
				if json.Unmarshal(rec.Body.Bytes(), &body) != nil || len(body) != 1 || body["error"] != tc.public {
					t.Fatalf("unexpected public error %s", rec.Body.String())
				}
			}
		})
	}
}

func TestAgreementDecisionCancellationAndReadOnlyBoundary(t *testing.T) {
	calls := 0
	exec := func(_ context.Context, _ string, _ AgreementDecision) (string, error) {
		calls++
		return "RECORDED", nil
	}
	r := decisionRequest(merchantDecisionPath, validDecisionBody)
	ctx, cancel := context.WithCancel(r.Context())
	cancel()
	rec := httptest.NewRecorder()
	agreementCommandRoutes(exec, exec, nil).ServeHTTP(rec, r.WithContext(ctx))
	if rec.Code != 503 || calls != 0 {
		t.Fatalf("cancelled command reached owner %d %d", rec.Code, calls)
	}
	readonly, err := newHandler("http://127.0.0.1:1", nil)
	if err != nil {
		t.Fatal(err)
	}
	rec = httptest.NewRecorder()
	readonly.ServeHTTP(rec, decisionRequest(merchantDecisionPath, validDecisionBody))
	if rec.Code != 404 {
		t.Fatalf("decision exposed by read-only owner %d", rec.Code)
	}
	if handler, err := NewIsolatedServingHandler(new(sql.DB), nil, "http://127.0.0.1:1", "http://127.0.0.1:2", false); err == nil || handler != nil {
		t.Fatal("missing command principal accepted")
	}
	if handler, err := NewIsolatedServingHandler(nil, new(sql.DB), "http://127.0.0.1:1", "http://127.0.0.1:2", false); err == nil || handler != nil {
		t.Fatal("missing reader principal accepted")
	}
}

func TestAgreementCommandPeerAdmission(t *testing.T) {
	for _, tc := range []struct {
		name, identity, dsh string
		container, admitted bool
	}{
		{"local", "http://127.0.0.1:3302", "http://127.0.0.1:8080", false, true},
		{"container", "http://identity:3302", "http://dsh:8080", true, true},
		{"container pair in local mode", "http://identity:3302", "http://dsh:8080", false, false},
		{"local pair in container mode", "http://127.0.0.1:3302", "http://127.0.0.1:8080", true, false},
		{"local identity container DSH", "http://127.0.0.1:3302", "http://dsh:8080", false, false},
		{"container identity local DSH", "http://identity:3302", "http://127.0.0.1:8080", true, false},
		{"missing DSH", "http://identity:3302", "", true, false},
		{"missing local DSH", "http://127.0.0.1:3302", "", false, false},
		{"foreign identity", "http://example.invalid:3302", "http://dsh:8080", true, false},
		{"foreign DSH", "http://identity:3302", "http://example.invalid:8080", true, false},
		{"alternate port", "http://identity:3302", "http://dsh:8081", true, false},
		{"origin suffix", "http://identity:3302", "http://dsh:8080/", true, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			handler, err := NewIsolatedServingHandler(new(sql.DB), new(sql.DB), tc.identity, tc.dsh, tc.container)
			if (err == nil && handler != nil) != tc.admitted {
				t.Fatalf("admitted=%t want=%t err=%v", err == nil && handler != nil, tc.admitted, err)
			}
			if tc.admitted {
				peers, err := newAgreementPeers(tc.identity, tc.dsh, tc.container)
				if err != nil || peers.identity.endpoint != tc.identity+sessionPath ||
					peers.dshOrigin != tc.dsh || peers.merchantEndpoint != tc.dsh+merchantStandingPath {
					t.Fatalf("wrong admitted owner endpoints: %v", err)
				}
			}
		})
	}
}

func TestIsolatedServingReadsAndCommands(t *testing.T) {
	handler, err := NewIsolatedServingHandler(new(sql.DB), new(sql.DB), "http://127.0.0.1:3302", "http://127.0.0.1:8080", false)
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		method, path string
		status       int
	}{
		{"GET", "/v1/wallets/me", 401},
		{"GET", "/v1/operators/stores/store-a/commercial-agreement", 401},
		{"POST", merchantDecisionPath, 401},
		{"POST", financeDecisionPath, 401},
		{"POST", proposalPath, 401},
		{"POST", "/v1/operators/stores//store-a/commercial-agreement/proposals", 400},
		{"POST", "/v1/operators/stores/%73tore-a/commercial-agreement/proposals", 400},
		{"POST", "/v1/operators/stores/../stores/store-a/commercial-agreement/proposals", 400},
		{"POST", "/v1/operators/stores/STORE-A/commercial-agreement/proposals", 400},
	} {
		t.Run(tc.method+tc.path, func(t *testing.T) {
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, httptest.NewRequest(tc.method, tc.path, nil))
			if rec.Code != tc.status || rec.Header().Get("Location") != "" {
				t.Fatalf("status=%d want=%d; unexpected redirect=%q", rec.Code, tc.status, rec.Header().Get("Location"))
			}
		})
	}
}

// Unit tests use the same native route registration as the isolated serving
// constructor; a non-command route is invalid on this deliberately narrow seam.
func agreementCommandRoutes(merchant, finance agreementDecisionExecutor, propose agreementProposalExecutor) http.Handler {
	mux := http.NewServeMux()
	mountAgreementCommandRoutes(mux, merchant, finance, propose)
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		failure(w, http.StatusBadRequest, "INVALID_REQUEST")
	})
	return canonicalWalletPaths(mux)
}
