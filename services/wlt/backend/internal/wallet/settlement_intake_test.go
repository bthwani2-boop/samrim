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

func TestCaptainSettlementIntakeRoutes(t *testing.T) {
	capToken := "Bearer " + base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{6}, 32))
	identitySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Type", "application/json")
		if r.Header.Get("Authorization") == capToken && r.URL.Path == "/v1/sessions/current" {
			_, _ = w.Write([]byte(`{"actorId":"cap-1","role":"captain","sessionExpiresAt":"2030-01-01T00:00:00Z"}`))
			return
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
	destID := "dest-000001"
	var nextErr error
	mux := newWalletRoutes()
	mountCaptainSettlementIntakeRoutes(mux, identity,
		func(_ context.Context, actor string) (captainSettlementIntakeReadback, error) {
			return captainSettlementIntakeReadback{
				ActorID: actor,
				Intake: &captainSettlementIntake{
					IntakeID:           "intk-000001",
					OperationID:        "intk-000001",
					RequestedAmountYER: "5000",
					Currency:           "YER",
					DestinationID:      &destID,
					IntakeState:        "READY_FOR_PAYOUT",
				},
			}, nil
		},
		func(_ context.Context, _ string, cmd captainSettlementIntakeCommand) (captainSettlementIntakeReceipt, time.Time, error) {
			if nextErr != nil {
				return captainSettlementIntakeReceipt{}, time.Now().Add(time.Minute), nextErr
			}
			return captainSettlementIntakeReceipt{
				ActorID:            "cap-1",
				IntakeID:           cmd.OperationID,
				OperationID:        cmd.OperationID,
				RequestedAmountYER: cmd.RequestedAmountYER,
				Currency:           "YER",
				State:              "RECORDED",
			}, time.Now().Add(time.Minute), nil
		},
	)
	handler := walletTransport(mux, map[string]browserOriginRole{})

	// GET intake -> 200
	req := httptest.NewRequest(http.MethodGet, "/v1/captains/me/settlement-intake", nil)
	req.Header.Set("Authorization", capToken)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET intake: got %d body=%s", rec.Code, rec.Body.String())
	}

	// POST intake -> 200 RECORDED
	body := `{"operationId":"intk-000002","requestedAmountYer":"5000"}`
	req = httptest.NewRequest(http.MethodPost, "/v1/captains/me/settlement-intake", bytes.NewBufferString(body))
	req.Header.Set("Authorization", capToken)
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("POST intake: got %d body=%s", rec.Code, rec.Body.String())
	}
	var receipt captainSettlementIntakeReceipt
	if err := json.Unmarshal(rec.Body.Bytes(), &receipt); err != nil || receipt.State != "RECORDED" || receipt.RequestedAmountYER != "5000" {
		t.Fatalf("unexpected receipt: %+v err=%v", receipt, err)
	}

	// POST zero amount -> 400
	req = httptest.NewRequest(http.MethodPost, "/v1/captains/me/settlement-intake", bytes.NewBufferString(`{"operationId":"intk-000003","requestedAmountYer":"0"}`))
	req.Header.Set("Authorization", capToken)
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("zero amount: got %d want 400", rec.Code)
	}

	// POST conflict -> 409
	nextErr = errIntakeConflict
	req = httptest.NewRequest(http.MethodPost, "/v1/captains/me/settlement-intake", bytes.NewBufferString(body))
	req.Header.Set("Authorization", capToken)
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusConflict {
		t.Fatalf("conflict: got %d want 409", rec.Code)
	}
}
