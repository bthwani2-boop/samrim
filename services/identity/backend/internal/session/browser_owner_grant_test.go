package session

import (
	"net/http"
	"strings"
	"testing"
	"time"
)

func TestCartGrantSealing(t *testing.T) {
	codec, err := newOwnerGrantCodec()
	if err != nil {
		t.Fatal(err)
	}
	other, err := newOwnerGrantCodec()
	if err != nil {
		t.Fatal(err)
	}
	headers := http.Header{}
	headers.Set(ownerOperationHeader, "listCurrentCustomerCarts")
	purpose, ok := purposeForOwnerOperation(headers)
	if !ok {
		t.Fatal("directory purpose rejected")
	}
	digest := [32]byte{7}
	expires := time.Now().UTC().Add(time.Minute).Truncate(time.Second)
	grant := codec.issue(digest, expires, purpose.associatedData)
	got, deadline, err := codec.read(grant, purpose.associatedData)
	if err != nil || got != digest || deadline != expires {
		t.Fatal("grant context was not preserved")
	}
	tampered := "A" + grant[1:]
	if strings.HasPrefix(grant, "A") {
		tampered = "B" + grant[1:]
	}
	for _, invalid := range []string{tampered, grant + "=", codec.issue(digest, time.Now().Add(-time.Second), purpose.associatedData)} {
		if _, _, err := codec.read(invalid, purpose.associatedData); err == nil {
			t.Fatal("invalid cart grant was accepted")
		}
	}
	if _, _, err := codec.read(grant, []byte("bthwani:v1:dsh:customer:replaceCurrentCustomerCart")); err == nil {
		t.Fatal("directory grant authorized a cart write")
	}
	if _, _, err := other.read(grant, purpose.associatedData); err == nil {
		t.Fatal("cart grant from a different isolated process was accepted")
	}
}

func TestCaptainStandingGrantPurpose(t *testing.T) {
	headers := http.Header{}
	headers.Set(ownerOperationHeader, "getCurrentCaptainStanding")
	captain, ok := purposeForOwnerOperation(headers)
	if !ok || captain.role != "captain" {
		t.Fatal("Captain standing purpose rejected")
	}
	headers.Set(ownerOperationHeader, "listCurrentCustomerCarts")
	customer, ok := purposeForOwnerOperation(headers)
	if !ok || customer.role != "customer" {
		t.Fatal("Customer directory purpose rejected")
	}
	codec, err := newOwnerGrantCodec()
	if err != nil {
		t.Fatal(err)
	}
	grant := codec.issue([32]byte{7}, time.Now().Add(time.Minute), captain.associatedData)
	if _, _, err := codec.read(grant, customer.associatedData); err == nil {
		t.Fatal("Captain grant crossed role/operation")
	}
	if _, _, err := codec.read(grant, captain.associatedData); err != nil {
		t.Fatal(err)
	}
	for _, values := range [][]string{nil, {""}, {"getCurrentCaptainStanding", "getCurrentCaptainStanding"}, {"getCurrentMerchantStoreProfile"}} {
		headers[http.CanonicalHeaderKey(ownerOperationHeader)] = values
		if _, ok := purposeForOwnerOperation(headers); ok {
			t.Fatal("ambiguous or unsupported purpose accepted", values)
		}
	}
}
