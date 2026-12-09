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

func TestBeneficiaryDestinationRoutes(t *testing.T) {
	opToken := "Bearer " + base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{4}, 32))
	capToken := "Bearer " + base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{5}, 32))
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
		case capToken:
			if r.URL.Path == "/v1/sessions/current" {
				_, _ = w.Write([]byte(`{"actorId":"cap-1","role":"captain","sessionExpiresAt":"2030-01-01T00:00:00Z"}`))
				return
			}
		}
		w.Header().Set("WWW-Authenticate", `Bearer realm="identity"`)
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(`{"error":"UNAUTHORIZED"}`))
	}))
	defer identitySrv.Close()

	identity, err := newIdentityReader(identitySrv.URL, false)
	if err != nil {
		t.Fatal(err)
	}
	mux := newWalletRoutes()
	var nextErr error
	mountBeneficiarySettlementRoutes(mux, identity,
		func(_ context.Context, actor, role string) (beneficiaryDestinationReadback, error) {
			return beneficiaryDestinationReadback{
				ActorID:         actor,
				BeneficiaryRole: role,
				Destination: &beneficiaryDestination{
					DestinationID:       "dest-000001",
					ProviderID:          "kuraimi",
					IdentifierType:      "ACCOUNT",
					ReceivingIdentifier: "ACC-123456",
					OfficialName:        "Ahmed Ali",
					Status:              "VERIFIED",
				},
			}, nil
		},
		func(_ context.Context, _ string, cmd beneficiaryDestinationCommand) (beneficiaryDestinationReceipt, time.Time, error) {
			if nextErr != nil {
				return beneficiaryDestinationReceipt{}, time.Now().Add(time.Minute), nextErr
			}
			return beneficiaryDestinationReceipt{
				ActorID:         cmd.ActorID,
				BeneficiaryRole: cmd.BeneficiaryRole,
				DestinationID:   cmd.OperationID,
				OperationID:     cmd.OperationID,
				Status:          cmd.Status,
				State:           "RECORDED",
			}, time.Now().Add(time.Minute), nil
		},
	)
	handler := walletTransport(mux, map[string]browserOriginRole{})

	// Captain self readback -> 200
	req := httptest.NewRequest(http.MethodGet, "/v1/captains/me/settlement-destination", nil)
	req.Header.Set("Authorization", capToken)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("captain read: got %d body=%s", rec.Code, rec.Body.String())
	}

	// Operator Finance readback -> 200
	req = httptest.NewRequest(http.MethodGet, "/v1/operators/beneficiaries/captain/cap-1/destination", nil)
	req.Header.Set("Authorization", opToken)
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("operator read: got %d body=%s", rec.Code, rec.Body.String())
	}

	// Operator Finance POST destination -> 200 RECORDED
	body := `{"operationId":"dest-op-0001","providerId":"kuraimi","identifierType":"ACCOUNT","receivingIdentifier":"ACC-123456","officialName":"Ahmed Ali","status":"VERIFIED","reason":"Verified KYC"}`
	req = httptest.NewRequest(http.MethodPost, "/v1/operators/beneficiaries/captain/cap-1/destination", bytes.NewBufferString(body))
	req.Header.Set("Authorization", opToken)
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("operator POST: got %d body=%s", rec.Code, rec.Body.String())
	}
	var receipt beneficiaryDestinationReceipt
	if err := json.Unmarshal(rec.Body.Bytes(), &receipt); err != nil || receipt.State != "RECORDED" {
		t.Fatalf("unexpected receipt: %+v err=%v", receipt, err)
	}

	// Invalid beneficiaryRole -> 400
	req = httptest.NewRequest(http.MethodGet, "/v1/operators/beneficiaries/customer/cust-1/destination", nil)
	req.Header.Set("Authorization", opToken)
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("invalid role: got %d want 400", rec.Code)
	}

	// Conflict -> 409
	nextErr = errDestinationConflict
	req = httptest.NewRequest(http.MethodPost, "/v1/operators/beneficiaries/captain/cap-1/destination", bytes.NewBufferString(body))
	req.Header.Set("Authorization", opToken)
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusConflict {
		t.Fatalf("conflict POST: got %d want 409", rec.Code)
	}
}
