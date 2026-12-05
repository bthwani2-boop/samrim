package session

import (
	"strings"
	"testing"
	"time"
)

func TestCartGrantSealing(t *testing.T) {
	codec, err := newCartGrantCodec()
	if err != nil {
		t.Fatal(err)
	}
	other, err := newCartGrantCodec()
	if err != nil {
		t.Fatal(err)
	}
	digest := [32]byte{7}
	expires := time.Now().UTC().Add(time.Minute).Truncate(time.Second)
	grant := codec.issue(digest, expires, cartGrantPurpose)
	got, deadline, err := codec.read(grant, cartGrantPurpose)
	if err != nil || got != digest || deadline != expires {
		t.Fatal("grant context was not preserved")
	}
	tampered := "A" + grant[1:]
	if strings.HasPrefix(grant, "A") {
		tampered = "B" + grant[1:]
	}
	for _, invalid := range []string{tampered, grant + "=", codec.issue(digest, time.Now().Add(-time.Second), cartGrantPurpose)} {
		if _, _, err := codec.read(invalid, cartGrantPurpose); err == nil {
			t.Fatal("invalid cart grant was accepted")
		}
	}
	if _, _, err := codec.read(grant, []byte("bthwani:v1:dsh:customer:replaceCurrentCustomerCart")); err == nil {
		t.Fatal("directory grant authorized a cart write")
	}
	if _, _, err := other.read(grant, cartGrantPurpose); err == nil {
		t.Fatal("cart grant from a different isolated process was accepted")
	}
}
