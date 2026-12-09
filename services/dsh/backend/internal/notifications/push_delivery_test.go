package notifications

import (
	"context"
	"encoding/json/v2"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
)

type memoryPushDeliveryStore struct {
	mu      sync.Mutex
	devices []ActivePushDevice
	revoked []string
}

func (m *memoryPushDeliveryStore) ListActivePushDevices(_ context.Context, actorID, role string) ([]ActivePushDevice, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var out []ActivePushDevice
	for _, d := range m.devices {
		if d.ActorID == actorID && d.Role == role {
			out = append(out, d)
		}
	}
	return out, nil
}

func (m *memoryPushDeliveryStore) RevokeStalePushToken(_ context.Context, actorID, role, deviceID, provider, pushToken string) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for i, d := range m.devices {
		if d.ActorID == actorID && d.Role == role && d.DeviceID == deviceID && d.Provider == provider && d.PushToken == pushToken {
			m.devices = append(m.devices[:i], m.devices[i+1:]...)
			m.revoked = append(m.revoked, deviceID+":"+pushToken)
			return true, nil
		}
	}
	return false, nil
}

func TestPushDispatcherDeliversDeduplicatesAndSeparatesInbox(t *testing.T) {
	var sentTokens []string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var msg expoPushMessage
		if err := json.UnmarshalRead(r.Body, &msg); err != nil {
			http.Error(w, "bad json", http.StatusBadRequest)
			return
		}
		sentTokens = append(sentTokens, msg.To)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"data":{"status":"ok","id":"ticket-12345678"}}`))
	}))
	defer server.Close()

	store := &memoryPushDeliveryStore{
		devices: []ActivePushDevice{
			{ActorID: "cust-1", Role: "customer", DeviceID: "install-0001", Platform: "android", Provider: "expo", PushToken: "ExponentPushToken[customerdevice0001]"},
			{ActorID: "cust-2", Role: "customer", DeviceID: "install-0002", Platform: "android", Provider: "expo", PushToken: "ExponentPushToken[foreigncustomer002]"},
			{ActorID: "cust-1", Role: "captain", DeviceID: "install-0003", Platform: "android", Provider: "expo", PushToken: "ExponentPushToken[differentrole00003]"},
		},
	}

	dispatcher := NewPushDispatcher(store, map[string]PushProviderSender{
		"expo": NewExpoPushSender(server.URL, ""),
	})

	intent := NotificationIntent{
		IntentID: "order-ready-0001",
		ActorID:  "cust-1",
		Role:     "customer",
		Kind:     "ORDER_READY",
		Title:    "طلبك جاهز",
		Body:     "تم تجهيز طلبك لدى المتجر.",
	}

	first, err := dispatcher.Dispatch(t.Context(), intent)
	if err != nil {
		t.Fatalf("first dispatch failed: %v", err)
	}
	if first.InboxReadAffected {
		t.Fatal("external push delivery must never mark inbox notifications read")
	}
	if len(first.Outcomes) != 1 || first.Outcomes[0].Status != PushDelivered || first.Outcomes[0].ProviderTicketID != "ticket-12345678" {
		t.Fatalf("unexpected outcomes: %+v", first.Outcomes)
	}
	if len(sentTokens) != 1 || sentTokens[0] != "ExponentPushToken[customerdevice0001]" {
		t.Fatalf("expected only target actor+role device to receive push, got %v", sentTokens)
	}

	// Retry of the same intent must be deduplicated without a second provider HTTP call.
	second, err := dispatcher.Dispatch(t.Context(), intent)
	if err != nil {
		t.Fatalf("second dispatch failed: %v", err)
	}
	if len(sentTokens) != 1 {
		t.Fatalf("expected deduplicated retry to skip HTTP send, got %d sends", len(sentTokens))
	}
	if len(second.Outcomes) != 1 || second.Outcomes[0].Status != PushDelivered {
		t.Fatalf("unexpected deduplicated outcome: %+v", second.Outcomes)
	}
}

func TestPushDispatcherRevokesDeviceNotRegisteredAndRetriesTransientErrors(t *testing.T) {
	attempts := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var msg expoPushMessage
		_ = json.UnmarshalRead(r.Body, &msg)
		w.Header().Set("Content-Type", "application/json")
		if msg.To == "ExponentPushToken[deaddevice0000001]" {
			_, _ = w.Write([]byte(`{"data":{"status":"error","message":"not registered","details":{"error":"DeviceNotRegistered"}}}`))
			return
		}
		attempts++
		if attempts == 1 {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		_, _ = w.Write([]byte(`{"data":[{"status":"ok","id":"ticket-recovered"}]}`))
	}))
	defer server.Close()

	store := &memoryPushDeliveryStore{
		devices: []ActivePushDevice{
			{ActorID: "cap-1", Role: "captain", DeviceID: "install-dead01", Platform: "android", Provider: "expo", PushToken: "ExponentPushToken[deaddevice0000001]"},
			{ActorID: "cap-1", Role: "captain", DeviceID: "install-live02", Platform: "android", Provider: "expo", PushToken: "ExponentPushToken[livedevice0000002]"},
		},
	}

	dispatcher := NewPushDispatcher(store, map[string]PushProviderSender{
		"expo": NewExpoPushSender(server.URL, ""),
	})

	intent := NotificationIntent{
		IntentID: "dispatch-offer-01",
		ActorID:  "cap-1",
		Role:     "captain",
		Kind:     "DISPATCH_OFFER",
		Title:    "عرض توصيل جديد",
		Body:     "يوجد عرض توصيل متاح في منطقتك.",
	}

	first, err := dispatcher.Dispatch(t.Context(), intent)
	if err != nil {
		t.Fatalf("dispatch failed: %v", err)
	}
	if len(first.Outcomes) != 2 {
		t.Fatalf("expected 2 outcomes, got %d", len(first.Outcomes))
	}
	if first.Outcomes[0].Status != PushDeviceNotRegistered || !first.Outcomes[0].RevokedStaleToken {
		t.Fatalf("expected stale token revocation, got %+v", first.Outcomes[0])
	}
	if first.Outcomes[1].Status != PushTransientError || first.Outcomes[1].RevokedStaleToken {
		t.Fatalf("expected transient error without revocation, got %+v", first.Outcomes[1])
	}

	// Second dispatch should only target the surviving live device and succeed.
	second, err := dispatcher.Dispatch(t.Context(), intent)
	if err != nil {
		t.Fatalf("retry dispatch failed: %v", err)
	}
	if len(second.Outcomes) != 1 || second.Outcomes[0].DeviceID != "install-live02" || second.Outcomes[0].Status != PushDelivered {
		t.Fatalf("expected recovered delivery on surviving device, got %+v", second.Outcomes)
	}
}

func TestPushDispatcherRejectsInvalidIntentAndMalformedProviderResponse(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"unexpected":true}`))
	}))
	defer server.Close()

	store := &memoryPushDeliveryStore{
		devices: []ActivePushDevice{
			{ActorID: "cust-1", Role: "customer", DeviceID: "install-0001", Platform: "android", Provider: "expo", PushToken: "ExponentPushToken[customerdevice0001]"},
		},
	}
	dispatcher := NewPushDispatcher(store, map[string]PushProviderSender{
		"expo": NewExpoPushSender(server.URL, ""),
	})

	if _, err := dispatcher.Dispatch(t.Context(), NotificationIntent{IntentID: "short", ActorID: "cust-1", Role: "customer", Kind: "ORDER_READY", Title: "t", Body: "b"}); err == nil {
		t.Fatal("expected invalid intent to be rejected")
	}

	report, err := dispatcher.Dispatch(t.Context(), NotificationIntent{
		IntentID: "order-ready-9999",
		ActorID:  "cust-1",
		Role:     "customer",
		Kind:     "ORDER_READY",
		Title:    "طلبك جاهز",
		Body:     "تم التجهيز.",
	})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(report.Outcomes) != 1 || report.Outcomes[0].Status != PushUnconfirmed {
		t.Fatalf("malformed provider response must fail closed as UNCONFIRMED, got %+v", report.Outcomes)
	}
}
