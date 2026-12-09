package dispatch

import (
	"testing"
	"time"
)

func TestDispatchInputValidation(t *testing.T) {
	exp := time.Now().Add(2 * time.Minute).UTC()
	if !ValidOfferInput("offer-0001", "order-0001", "captain-1", "batch-0001", "Sana'a - Al-Sabeen", exp) {
		t.Fatal("valid offer input rejected")
	}
	if ValidOfferInput("short", "order-0001", "captain-1", "batch-0001", "Sana'a", exp) {
		t.Fatal("short offer id admitted")
	}
	if ValidOfferInput("offer-0001", "bad-0001", "captain-1", "batch-0001", "Sana'a", exp) {
		t.Fatal("non-order id admitted")
	}
	if ValidOfferInput("offer-0001", "order-0001", " captain-1", "batch-0001", "Sana'a", exp) {
		t.Fatal("whitespace-padded actor admitted")
	}
	if ValidOfferInput("offer-0001", "order-0001", "captain-1", "batch-0001", "X", exp) {
		t.Fatal("too-short coarse area admitted")
	}
	if ValidOfferInput("offer-0001", "order-0001", "captain-1", "batch-0001", "Sana'a\nStreet", exp) {
		t.Fatal("control char in coarse area admitted")
	}
	if !ValidAcceptInput("offer-0001", "captain-1", "assign-0001", "op-accept-1") {
		t.Fatal("valid accept input rejected")
	}
	if !ValidDeclineInput("offer-0001", "captain-1", "op-decline-1") {
		t.Fatal("valid decline input rejected")
	}
	if !ValidReleaseInput("assign-0001", "operator-1", "op-release-1", "Captain reported vehicle issue") {
		t.Fatal("valid release input rejected")
	}
	if ValidReleaseInput("assign-0001", "operator-1", "op-release-1", " ") {
		t.Fatal("blank release reason admitted")
	}
	if _, err := NewStore(nil, "dsh_test_1"); err == nil {
		t.Fatal("nil db admitted")
	}
}

func TestInvalidActorRejectedBeforeDispatch(t *testing.T) {
	if ValidOfferInput("offer-0001", "order-0001", string([]byte{0xff}), "batch-0001", "Sana'a", time.Now().Add(time.Hour)) {
		t.Fatal("malformed actor admitted to dispatch")
	}
}
