package storecaptain

import (
	"context"
	"testing"
	"time"
)

func TestStoreCaptainValidation(t *testing.T) {
	if _, err := NewStore(nil, "dsh_test_1"); err == nil {
		t.Fatal("nil db admitted")
	}
	s := &Store{schema: "dsh_test_1"}
	future := time.Now().Add(time.Hour).UTC()
	if _, err := s.Invite(context.Background(), "short", "store-a", "cap-1", "merch-1", "op-inv-01", "Ali", future); err == nil {
		t.Fatal("short invitation id admitted")
	}
	if _, err := s.Invite(context.Background(), "inv-00001", "store-a", "cap-1", "merch-1", "op-inv-01", "A", future); err == nil {
		t.Fatal("too-short label admitted")
	}
	if _, err := s.ChangeMembership(context.Background(), "store-a", "cap-1", 0, "SUSPENDED", "merch-1", "op-chg-01", "reason"); err == nil {
		t.Fatal("zero version admitted")
	}
	if _, err := s.ChangeMembership(context.Background(), "store-a", "cap-1", 1, "UNKNOWN", "merch-1", "op-chg-01", "reason"); err == nil {
		t.Fatal("unknown status admitted")
	}
}
