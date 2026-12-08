package fulfillment

import (
	"context"
	"strings"
	"testing"
)

func TestFulfillmentValidation(t *testing.T) {
	if _, err := NewStore(nil, "dsh_test_1"); err == nil {
		t.Fatal("nil db admitted")
	}
	s := &Store{schema: "dsh_test_1"}
	validDigest := strings.Repeat("a", 64)
	if _, err := s.ConfirmStoreHandoff(context.Background(), "short", "order-0001", "store-a", "merchant-1", "op-000001", 1); err == nil {
		t.Fatal("short assignment id admitted")
	}
	if _, err := s.ConfirmStoreHandoff(context.Background(), "assign-0001", "bad-order", "store-a", "merchant-1", "op-000001", 1); err == nil {
		t.Fatal("invalid order id admitted")
	}
	if _, err := s.ConfirmStoreHandoff(context.Background(), "assign-0001", "order-0001", "store-a", "merchant-1", "op-000001", 0); err == nil {
		t.Fatal("zero item count admitted")
	}
	if _, err := s.CompleteCaptainPickup(context.Background(), "assign-0001", "captain-a", "op-000001", "not-a-digest"); err == nil {
		t.Fatal("invalid proof digest admitted")
	}
	if _, err := s.RecordDeliveryOutcome(context.Background(), "assign-0001", "captain-a", "UNKNOWN", "op-000001", validDigest, ""); err == nil {
		t.Fatal("unknown delivery outcome admitted")
	}
	if _, err := s.CompleteCustomerPickup(context.Background(), "bad-order", "store-a", "customer-1", "merchant-1", "op-000001", validDigest); err == nil {
		t.Fatal("invalid order id admitted")
	}
}
