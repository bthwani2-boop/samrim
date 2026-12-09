package wallet

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestCommissionReceivablesConservationValidation(t *testing.T) {
	valid := commissionReceivablesSummary{
		StoreID:         "store-a",
		Currency:        "YER",
		TotalAccruedYER: "10000000000000000000000",
		TotalClearedYER: "4000000000000000000000",
		OutstandingYER:  "6000000000000000000000",
		ReceivableCount: 3,
		RemittanceCount: 1,
	}
	if !valid.validFor("store-a") {
		t.Fatal("expected large balanced summary to be valid")
	}
	if valid.validFor("store-b") {
		t.Fatal("expected mismatched storeId to be rejected")
	}
	for _, tc := range []struct {
		name  string
		alter func(*commissionReceivablesSummary)
	}{
		{"imbalanced", func(s *commissionReceivablesSummary) { s.OutstandingYER = "5999999999999999999999" }},
		{"wrong currency", func(s *commissionReceivablesSummary) { s.Currency = "USD" }},
		{"negative count", func(s *commissionReceivablesSummary) { s.ReceivableCount = -1 }},
		{"negative remittance", func(s *commissionReceivablesSummary) { s.RemittanceCount = -1 }},
		{"non-numeric", func(s *commissionReceivablesSummary) { s.TotalAccruedYER = "10.5" }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			candidate := valid
			tc.alter(&candidate)
			if candidate.validFor("store-a") {
				t.Fatalf("invalid summary admitted: %+v", candidate)
			}
		})
	}
}

func TestCommissionReceivablesReadRoutesAuthorityAndConservation(t *testing.T) {
	opToken := "Bearer " + base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{1}, 32))
	merchantToken := "Bearer " + base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{2}, 32))
	identitySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Type", "application/json")
		switch r.Header.Get("Authorization") {
		case opToken:
			switch r.URL.Path {
			case "/v1/sessions/current":
				_, _ = w.Write([]byte(`{"actorId":"operator-fin-1","role":"operator","sessionExpiresAt":"2030-01-01T00:00:00Z"}`))
				return
			case "/v1/operators/me/permissions/finance":
				_, _ = w.Write([]byte(`{"actorId":"operator-fin-1","permission":"finance"}`))
				return
			}
		case merchantToken:
			if r.URL.Path == "/v1/sessions/current" {
				_, _ = w.Write([]byte(`{"actorId":"merchant-1","role":"merchant","sessionExpiresAt":"2030-01-01T00:00:00Z"}`))
				return
			}
		}
		w.Header().Set("WWW-Authenticate", `Bearer realm="identity"`)
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(`{"error":"UNAUTHORIZED"}`))
	}))
	defer identitySrv.Close()

	dshSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v1/operators/stores/store-a/financial-standing":
			_, _ = w.Write([]byte(`{"actorId":"operator-fin-1","storeId":"store-a","ownerActorId":"merchant-1","relation":"DIRECT"}`))
		case "/v1/stores/mine":
			_, _ = w.Write([]byte(`{"actorId":"merchant-1","stores":[{"id":"store-a","name":"Store A","relation":"DIRECT","published":true}]}`))
		default:
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte(`{"code":"STORE_OPERATION_FORBIDDEN"}`))
		}
	}))
	defer dshSrv.Close()

	peers, err := newOwnerPeers(identitySrv.URL, dshSrv.URL, false)
	if err != nil {
		t.Fatal(err)
	}
	mux := newWalletRoutes()
	mountCommissionReceivablesReadRoutes(mux, peers, func(_ context.Context, store string) (commissionReceivablesSummary, error) {
		return commissionReceivablesSummary{
			StoreID:         store,
			Currency:        "YER",
			TotalAccruedYER: "1000",
			TotalClearedYER: "400",
			OutstandingYER:  "600",
			ReceivableCount: 2,
			RemittanceCount: 1,
		}, nil
	})
	handler := walletTransport(mux, map[string]browserOriginRole{})

	// Operator with Finance grant + DSH standing -> 200
	req := httptest.NewRequest(http.MethodGet, "/v1/operators/stores/store-a/commission-receivables", nil)
	req.Header.Set("Authorization", opToken)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("operator read: got %d body=%s", rec.Code, rec.Body.String())
	}
	var got commissionReceivablesSummary
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil || !got.validFor("store-a") || got.OutstandingYER != "600" {
		t.Fatalf("unexpected operator body: %+v err=%v", got, err)
	}

	// Merchant owning store-a -> 200
	req = httptest.NewRequest(http.MethodGet, "/v1/merchants/stores/store-a/commission-receivables", nil)
	req.Header.Set("Authorization", merchantToken)
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("merchant read: got %d body=%s", rec.Code, rec.Body.String())
	}

	// Merchant requesting unowned store-b -> 403
	req = httptest.NewRequest(http.MethodGet, "/v1/merchants/stores/store-b/commission-receivables", nil)
	req.Header.Set("Authorization", merchantToken)
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("unowned store: got %d want 403", rec.Code)
	}

	// Unauthenticated operator -> 401
	req = httptest.NewRequest(http.MethodGet, "/v1/operators/stores/store-a/commission-receivables", nil)
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated: got %d want 401", rec.Code)
	}
}

func TestCommissionRemittanceCommandRoute(t *testing.T) {
	opToken := "Bearer " + base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{3}, 32))
	var nextErr error
	var nextState = "RECORDED"
	mux := newWalletRoutes()
	mountCommissionRemittanceCommandRoute(mux, func(_ context.Context, _ string, cmd commissionRemittanceCommand) (commissionRemittanceReceipt, time.Time, error) {
		if nextErr != nil {
			return commissionRemittanceReceipt{}, time.Now().Add(time.Minute), nextErr
		}
		return commissionRemittanceReceipt{
			StoreID:           cmd.StoreID,
			OperationID:       cmd.OperationID,
			ClearanceKind:     cmd.ClearanceKind,
			AmountYER:         cmd.AmountYER,
			Currency:          "YER",
			EvidenceReference: cmd.EvidenceReference,
			State:             nextState,
		}, time.Now().Add(time.Minute), nil
	})
	handler := walletTransport(mux, map[string]browserOriginRole{})
	validBody := `{"operationId":"remit-op-0001","clearanceKind":"VERIFIED_REMITTANCE","amountYer":"600","evidenceReference":"BANK-REF-001","reason":"Verified receipt"}`

	// Valid POST -> 200 RECORDED
	req := httptest.NewRequest(http.MethodPost, "/v1/operators/stores/store-a/commission-receivables/remittances", bytes.NewBufferString(validBody))
	req.Header.Set("Authorization", opToken)
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("valid POST: got %d body=%s", rec.Code, rec.Body.String())
	}
	var receipt commissionRemittanceReceipt
	if err := json.Unmarshal(rec.Body.Bytes(), &receipt); err != nil || receipt.State != "RECORDED" || receipt.AmountYER != "600" {
		t.Fatalf("unexpected receipt: %+v err=%v", receipt, err)
	}

	// Conflict -> 409 REMITTANCE_CONFLICT
	nextErr = errRemittanceConflict
	req = httptest.NewRequest(http.MethodPost, "/v1/operators/stores/store-a/commission-receivables/remittances", bytes.NewBufferString(validBody))
	req.Header.Set("Authorization", opToken)
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusConflict {
		t.Fatalf("conflict POST: got %d want 409", rec.Code)
	}
	nextErr = nil

	// Invalid amount ("0") -> 400
	badBody := `{"operationId":"remit-op-0002","clearanceKind":"VERIFIED_REMITTANCE","amountYer":"0","evidenceReference":"BANK-REF-002","reason":"Zero"}`
	req = httptest.NewRequest(http.MethodPost, "/v1/operators/stores/store-a/commission-receivables/remittances", bytes.NewBufferString(badBody))
	req.Header.Set("Authorization", opToken)
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("zero amount: got %d want 400", rec.Code)
	}

	// Unauthenticated -> 401
	req = httptest.NewRequest(http.MethodPost, "/v1/operators/stores/store-a/commission-receivables/remittances", bytes.NewBufferString(validBody))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated POST: got %d want 401", rec.Code)
	}
}
