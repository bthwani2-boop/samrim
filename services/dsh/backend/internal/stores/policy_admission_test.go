package stores

import (
	"context"
	"errors"
	"testing"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/storeaccess"
)

func TestPolicyZeroVersionCannotAuthorizeStoreMutation(t *testing.T) {
	// A provider that has not read an owner-backed version cannot authorize a change.
	count := 0
	svc, err := NewAvailabilityService(fakeIdentity{actor: identityaccess.VerifiedActor{Subject: "merchant-a", Role: identityaccess.MerchantRole}},
		fakeGrant{}, fakePolicy{versionZero: true}, fakeRepo{applies: &count})
	if err != nil {
		t.Fatal(err)
	}
	_, _, err = svc.Change(context.Background(), "verified-token", validChange())
	if !errors.Is(err, storeaccess.ErrPolicyUnavailable) || count != 0 {
		t.Fatalf("unversioned policy allowed a mutation: %v, count=%d", err, count)
	}
}
