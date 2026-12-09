package notifications

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
)

type stubPushIdentity struct {
	actor identityaccess.VerifiedActor
	err   error
}

func (s stubPushIdentity) ResolveCurrentSession(context.Context, string) (identityaccess.VerifiedActor, error) {
	return s.actor, s.err
}

type stubPushStore struct {
	lastInput PushDeviceInput
	revoked   string
}

func (s *stubPushStore) RegisterPushDevice(ctx context.Context, actor identityaccess.VerifiedActor, input PushDeviceInput, verify func(context.Context) error) (PushDeviceReceipt, error) {
	if err := verify(ctx); err != nil {
		return PushDeviceReceipt{}, err
	}
	s.lastInput = input
	role, _ := pushActorRole(actor.Role)
	return PushDeviceReceipt{
		ActorID:  actor.Subject,
		Role:     role,
		DeviceID: input.DeviceID,
		Platform: input.Platform,
		Provider: input.Provider,
		Active:   true,
	}, nil
}

func (s *stubPushStore) RevokePushDevice(ctx context.Context, actor identityaccess.VerifiedActor, deviceID string, verify func(context.Context) error) (PushDeviceRevocation, error) {
	if err := verify(ctx); err != nil {
		return PushDeviceRevocation{}, err
	}
	s.revoked = deviceID
	role, _ := pushActorRole(actor.Role)
	return PushDeviceRevocation{
		ActorID:  actor.Subject,
		Role:     role,
		DeviceID: deviceID,
		Active:   false,
	}, nil
}

func TestPushDeviceHandlerRegisterAndRevoke(t *testing.T) {
	auth := "Bearer " + base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{7}, 32))
	store := &stubPushStore{}
	h := NewPushDeviceHandler(stubPushIdentity{actor: identityaccess.VerifiedActor{Subject: "cap-1", Role: identityaccess.CaptainRole}}, store)

	// Valid PUT Expo token -> 200
	body := `{"platform":"android","provider":"expo","pushToken":"ExponentPushToken[abcdefghijklmnop]"}`
	req := httptest.NewRequest(http.MethodPut, PushDevicesPath+"/device-android-01", bytes.NewBufferString(body))
	req.Header.Set("Authorization", auth)
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT register: got %d body=%s", rec.Code, rec.Body.String())
	}
	var receipt PushDeviceReceipt
	if err := json.Unmarshal(rec.Body.Bytes(), &receipt); err != nil || !receipt.Active || receipt.Provider != "expo" {
		t.Fatalf("unexpected receipt: %+v err=%v", receipt, err)
	}

	// Invalid Expo token prefix -> 400
	badBody := `{"platform":"android","provider":"expo","pushToken":"invalid-expo-token-123456"}`
	req = httptest.NewRequest(http.MethodPut, PushDevicesPath+"/device-android-01", bytes.NewBufferString(badBody))
	req.Header.Set("Authorization", auth)
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("bad expo token: got %d want 400", rec.Code)
	}

	// Operator role forbidden -> 403
	opHandler := NewPushDeviceHandler(stubPushIdentity{actor: identityaccess.VerifiedActor{Subject: "op-1", Role: identityaccess.OperatorRole}}, store)
	req = httptest.NewRequest(http.MethodPut, PushDevicesPath+"/device-android-01", bytes.NewBufferString(body))
	req.Header.Set("Authorization", auth)
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	opHandler.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("operator role: got %d want 403", rec.Code)
	}

	// Valid DELETE -> 200 active=false
	req = httptest.NewRequest(http.MethodDelete, PushDevicesPath+"/device-android-01", nil)
	req.Header.Set("Authorization", auth)
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || store.revoked != "device-android-01" {
		t.Fatalf("DELETE revoke: got %d revoked=%q body=%s", rec.Code, store.revoked, rec.Body.String())
	}
}
