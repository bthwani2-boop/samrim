package wallet

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestManualWithdrawalAndRefundCompensationRoutes(t *testing.T) {
	bearer := "Bearer " + base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{4}, 32))
	expires := time.Now().Add(time.Minute)
	identitySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Type", "application/json")
		if r.Header.Get("Authorization") == bearer && r.URL.Path == financePermissionPath {
			_, _ = w.Write([]byte(`{"actorId":"operator-01","permission":"finance"}`))
			return
		}
		if r.Header.Get("Authorization") == bearer && r.URL.Path == "/v1/sessions/current" {
			_, _ = w.Write([]byte(`{"actorId":"operator-01","role":"operator","sessionExpiresAt":"2030-01-01T00:00:00Z"}`))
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
	routes := newWalletRoutes()
	mountManualWithdrawalCompensationRoutes(
		routes,
		identity,
		func(_ context.Context, id string) (customerManualWithdrawalReadback, error) {
			return customerManualWithdrawalReadback{WithdrawalID: id, Withdrawal: nil}, nil
		},
		func(_ context.Context, _ string, cmd customerManualWithdrawalEventCommand) (customerManualWithdrawalEventReceipt, time.Time, error) {
			if cmd.OperationID == "op-conflict-1" {
				return customerManualWithdrawalEventReceipt{}, expires, errWithdrawalConflict
			}
			return customerManualWithdrawalEventReceipt{
				WithdrawalID:    cmd.WithdrawalID,
				Stage:           cmd.Stage,
				OperationID:     cmd.OperationID,
				CustomerActorID: cmd.CustomerActorID,
				AmountYer:       cmd.AmountYerText,
				Currency:        "YER",
				State:           "RECORDED",
			}, expires, nil
		},
		func(_ context.Context, orderID string) (orderRefundCompensationsReadback, error) {
			return orderRefundCompensationsReadback{OrderID: orderID, Items: []orderRefundCompensationItem{}}, nil
		},
		func(_ context.Context, _ string, cmd orderRefundCompensationCommand) (orderRefundCompensationReceipt, time.Time, error) {
			if cmd.AdjustmentID == "adj-conflict-1" {
				return orderRefundCompensationReceipt{}, expires, errCompensationConflict
			}
			return orderRefundCompensationReceipt{
				AdjustmentID:         cmd.AdjustmentID,
				OrderID:              cmd.OrderID,
				OrderLineID:          cmd.OrderLineID,
				CustomerActorID:      cmd.CustomerActorID,
				CompensatedAmountYer: cmd.CompensatedText,
				Currency:             "YER",
				State:                "RECORDED",
			}, expires, nil
		},
	)

	t.Run("GET withdrawal returns explicit absence", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/v1/operators/withdrawals/wd-00000001", nil)
		req.Header.Set("Authorization", bearer)
		rec := httptest.NewRecorder()
		routes.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
		}
		var body customerManualWithdrawalReadback
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil || body.WithdrawalID != "wd-00000001" || body.Withdrawal != nil {
			t.Fatalf("unexpected body: %s", rec.Body.String())
		}
	})

	t.Run("POST withdrawal event records and surfaces 409 conflict", func(t *testing.T) {
		payload := `{"operationId":"op-wd-00001","stage":"REQUESTED","customerActorId":"customer-01","amountYer":"1500","statementReference":null,"reason":"customer request"}`
		req := httptest.NewRequest(http.MethodPost, "/v1/operators/withdrawals/wd-00000001/events", strings.NewReader(payload))
		req.Header.Set("Authorization", bearer)
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		routes.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
		}

		conflictPayload := `{"operationId":"op-conflict-1","stage":"REQUESTED","customerActorId":"customer-01","amountYer":"1500","statementReference":null,"reason":"dup"}`
		req2 := httptest.NewRequest(http.MethodPost, "/v1/operators/withdrawals/wd-00000001/events", strings.NewReader(conflictPayload))
		req2.Header.Set("Authorization", bearer)
		req2.Header.Set("Content-Type", "application/json")
		rec2 := httptest.NewRecorder()
		routes.ServeHTTP(rec2, req2)
		if rec2.Code != http.StatusConflict {
			t.Fatalf("expected 409, got %d: %s", rec2.Code, rec2.Body.String())
		}
	})

	t.Run("GET and POST order refund compensations enforce cap and once-only conflict", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/v1/operators/orders/order-0001/refund-compensations", nil)
		req.Header.Set("Authorization", bearer)
		rec := httptest.NewRecorder()
		routes.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
		}

		overCap := `{"adjustmentId":"adj-00000001","orderLineId":"line-0001","customerActorId":"customer-01","originalLineAmountYer":"500","compensatedAmountYer":"600","reason":"over"}`
		reqBad := httptest.NewRequest(http.MethodPost, "/v1/operators/orders/order-0001/refund-compensations", strings.NewReader(overCap))
		reqBad.Header.Set("Authorization", bearer)
		reqBad.Header.Set("Content-Type", "application/json")
		recBad := httptest.NewRecorder()
		routes.ServeHTTP(recBad, reqBad)
		if recBad.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 for over-cap compensation, got %d", recBad.Code)
		}

		valid := `{"adjustmentId":"adj-00000001","orderLineId":"line-0001","customerActorId":"customer-01","originalLineAmountYer":"1000","compensatedAmountYer":"800","reason":"removed item"}`
		reqOk := httptest.NewRequest(http.MethodPost, "/v1/operators/orders/order-0001/refund-compensations", strings.NewReader(valid))
		reqOk.Header.Set("Authorization", bearer)
		reqOk.Header.Set("Content-Type", "application/json")
		recOk := httptest.NewRecorder()
		routes.ServeHTTP(recOk, reqOk)
		if recOk.Code != http.StatusOK {
			t.Fatalf("expected 200, got %d: %s", recOk.Code, recOk.Body.String())
		}

		conflict := `{"adjustmentId":"adj-conflict-1","orderLineId":"line-0001","customerActorId":"customer-01","originalLineAmountYer":"1000","compensatedAmountYer":"800","reason":"dup"}`
		reqDup := httptest.NewRequest(http.MethodPost, "/v1/operators/orders/order-0001/refund-compensations", strings.NewReader(conflict))
		reqDup.Header.Set("Authorization", bearer)
		reqDup.Header.Set("Content-Type", "application/json")
		recDup := httptest.NewRecorder()
		routes.ServeHTTP(recDup, reqDup)
		if recDup.Code != http.StatusConflict {
			t.Fatalf("expected 409, got %d: %s", recDup.Code, recDup.Body.String())
		}
	})
}
