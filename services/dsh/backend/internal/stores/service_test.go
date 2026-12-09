package stores

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/policies"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/storeaccess"
)

type fakeIdentity struct {
	actor                identityaccess.VerifiedActor
	denied               bool
	permissionDenied     bool
	permission           string
	additionalPermission string
}

func (x fakeIdentity) ResolveCurrentSession(_ context.Context, _ string) (identityaccess.VerifiedActor, error) {
	if x.denied {
		return identityaccess.VerifiedActor{}, errors.New("revoked")
	}
	return x.actor, nil
}
func (x fakeIdentity) RequireOperatorPermission(_ context.Context, _ string, actor, permission string) error {
	if x.permissionDenied || x.actor.Subject != actor || x.actor.Role != identityaccess.OperatorRole || (x.permission != permission && x.additionalPermission != permission) || permission == "" {
		return errors.New("denied")
	}
	return nil
}

func (x fakeIdentity) RequireOperatorPermissions(_ context.Context, _, actor string, scopes []string) error {
	if x.permissionDenied || x.actor.Subject != actor || x.actor.Role != identityaccess.OperatorRole || len(scopes) != 2 || scopes[0] == scopes[1] {
		return identityaccess.ErrForbidden
	}
	for _, scope := range scopes {
		if scope == "" || (x.permission != scope && x.additionalPermission != scope) {
			return identityaccess.ErrForbidden
		}
	}
	return nil
}

type fakeGrant struct {
	denied              bool
	unavailable         bool
	timezone            string
	timezoneUnavailable bool
}

func (x fakeGrant) StoreTimezone(context.Context, string) (string, error) {
	if x.timezoneUnavailable {
		return "", errors.New("DSH city unavailable")
	}
	if x.timezone != "" {
		return x.timezone, nil
	}
	return "Asia/Aden", nil
}
func (x fakeGrant) RequireStoreAction(context.Context, string, string, string) error {
	if x.unavailable {
		return errors.New("Store owner database unavailable")
	}
	if x.denied {
		return identityaccess.ErrForbidden
	}
	return nil
}

type fakePolicy struct {
	unavailable bool
	versionZero bool
}

func (x fakePolicy) CurrentLimits(context.Context, string) (policies.Limits, error) {
	if x.unavailable {
		return policies.Limits{}, errors.New("unavailable")
	}
	if x.versionZero {
		return policies.Limits{MaxPause: time.Hour, MaxPreparationMinutes: 90}, nil
	}
	return policies.Limits{MaxPause: time.Hour, MaxPreparationMinutes: 90, Version: 1}, nil
}

type fakeRepo struct{ applies *int }

func (x fakeRepo) ReplayAuthorized(context.Context, AuthorizedChange) (Snapshot, bool, error) {
	return Snapshot{}, false, nil
}

func (x fakeRepo) ReadAuthorized(_ context.Context, storeID, actorID, authority string) (Snapshot, error) {
	if storeID == "" || actorID == "" || authority == "" {
		return Snapshot{}, identityaccess.ErrForbidden
	}
	return Snapshot{StoreID: storeID, Version: 1}, nil
}
func (x fakeRepo) Apply(_ context.Context, c AuthorizedChange) (Snapshot, bool, error) {
	*x.applies++
	return Snapshot{StoreID: c.StoreID, Version: c.ExpectedVersion + 1, ActingActorID: c.ActorID}, false, nil
}
func validChange() Change {
	return Change{StoreID: "store-one", OperationID: "merchant-0001", ExpectedVersion: 1,
		Timezone: "Asia/Aden", Weekly: []WeeklyWindow{{Weekday: time.Monday, Opens: 600, Closes: 1200}},
		PreparationMinutes: 25, Reason: "Temporary opening-hours update"}
}
func TestServiceRequiresCurrentIdentityAndStorePermission(t *testing.T) {
	denyCases := []struct {
		name     string
		identity fakeIdentity
		grant    fakeGrant
		want     error
	}{
		{"revoked identity", fakeIdentity{denied: true}, fakeGrant{}, identityaccess.ErrUnauthorized},
		{"other store", fakeIdentity{actor: identityaccess.VerifiedActor{Subject: "merchant-a", Role: identityaccess.MerchantRole}}, fakeGrant{denied: true}, identityaccess.ErrForbidden},
		{"unauthorized customer", fakeIdentity{actor: identityaccess.VerifiedActor{Subject: "customer-a", Role: "CUSTOMER"}}, fakeGrant{}, identityaccess.ErrForbidden},
		{"operator without operations", fakeIdentity{actor: identityaccess.VerifiedActor{Subject: "operator-a", Role: identityaccess.OperatorRole}, permissionDenied: true}, fakeGrant{}, identityaccess.ErrForbidden},
	}
	for _, tc := range denyCases {
		t.Run(tc.name, func(t *testing.T) {
			count := 0
			s, _ := NewAvailabilityService(tc.identity, tc.grant, fakePolicy{}, fakeRepo{&count})
			_, _, err := s.Change(context.Background(), "verified-token", validChange())
			if !errors.Is(err, tc.want) {
				t.Fatalf("expected %v got %v", tc.want, err)
			}
			if count != 0 {
				t.Fatal("unauthorized mutation reached persistence")
			}
		})
	}
}
func TestServiceOnlyForwardsValidPolicyBoundChanges(t *testing.T) {
	count := 0
	s, _ := NewAvailabilityService(fakeIdentity{actor: identityaccess.VerifiedActor{Subject: "merchant-a", Role: identityaccess.MerchantRole}}, fakeGrant{}, fakePolicy{}, fakeRepo{&count})
	s.now = func() time.Time { return moment(t, "2026-11-16T10:00:00+03:00") }
	change := validChange()
	pause := s.now().Add(30 * time.Minute)
	change.PausedUntil = &pause
	got, replay, err := s.Change(context.Background(), "verified-token", change)
	if err != nil || replay || got.Version != 2 || got.ActingActorID != "merchant-a" || count != 1 {
		t.Fatalf("unexpected %+v replay %v err %v count %d", got, replay, err, count)
	}
	bad := change
	far := s.now().Add(2 * time.Hour)
	bad.PausedUntil = &far
	_, _, err = s.Change(context.Background(), "verified-token", bad)
	if !errors.Is(err, storeaccess.ErrInvalidChange) || count != 1 {
		t.Fatalf("pause beyond DSH limit: %v", err)
	}
	bad = change
	bad.Timezone = "Pacific/Honolulu"
	_, _, err = s.Change(context.Background(), "verified-token", bad)
	if !errors.Is(err, storeaccess.ErrInvalidChange) || count != 1 {
		t.Fatalf("client-chosen Store timezone bypassed DSH: %v", err)
	}
	bad = change
	bad.PreparationMinutes = 100
	_, _, err = s.Change(context.Background(), "verified-token", bad)
	if !errors.Is(err, storeaccess.ErrInvalidChange) || count != 1 {
		t.Fatalf("bad prep: %v", err)
	}
}
func TestHostLocalStoreTimezoneCannotReachPersistence(t *testing.T) {
	count := 0
	s, err := NewAvailabilityService(fakeIdentity{actor: identityaccess.VerifiedActor{Subject: "merchant-a", Role: identityaccess.MerchantRole}},
		fakeGrant{timezone: "Local"}, fakePolicy{}, fakeRepo{&count})
	if err != nil {
		t.Fatal(err)
	}
	change := validChange()
	change.Timezone = "" // Client cannot override the DSH canonical time zone.
	_, _, err = s.Change(context.Background(), "verified-token", change)
	if !errors.Is(err, ErrInvalidTimezone) || count != 0 {
		t.Fatalf("OS-dependent Store timezone caused a mutation: err=%v count=%d", err, count)
	}
}

func TestNewAvailabilityServiceFailsClosedWithoutOwnerAdapters(t *testing.T) {
	if _, err := NewAvailabilityService(nil, fakeGrant{}, fakePolicy{}, fakeRepo{new(int)}); !errors.Is(err, identityaccess.ErrUnauthorized) {
		t.Fatal(err)
	}
}

type readAuthorizationRecorder struct {
	calls     int
	actor     string
	authority string
}

func (r *readAuthorizationRecorder) ReadAuthorized(_ context.Context, storeID, actorID, authority string) (Snapshot, error) {
	r.calls++
	r.actor, r.authority = actorID, authority
	return Snapshot{StoreID: storeID, Version: 1}, nil
}
func (r *readAuthorizationRecorder) Apply(context.Context, AuthorizedChange) (Snapshot, bool, error) {
	panic("read test must not write")
}
func (r *readAuthorizationRecorder) ReplayAuthorized(context.Context, AuthorizedChange) (Snapshot, bool, error) {
	panic("read test must not reconcile a write")
}

func TestReadForActorPassesVerifiedIdentityIntoOwnerLockedRead(t *testing.T) {
	repo := &readAuthorizationRecorder{}
	svc, err := NewAvailabilityService(fakeIdentity{actor: identityaccess.VerifiedActor{Subject: "merchant-a", Role: identityaccess.MerchantRole}}, fakeGrant{}, fakePolicy{}, repo)
	if err != nil {
		t.Fatal(err)
	}
	got, err := svc.ReadForActor(context.Background(), "current-session", "store-one")
	if err != nil || got.StoreID != "store-one" || repo.calls != 1 ||
		repo.actor != "merchant-a" || repo.authority != "MERCHANT_STORE_GRANT" {
		t.Fatalf("read did not use verified actor/Store transaction: %+v err=%v repo=%+v", got, err, repo)
	}
	svc.identity = fakeIdentity{denied: true}
	if _, err := svc.ReadForActor(context.Background(), "revoked-session", "store-one"); !errors.Is(err, identityaccess.ErrUnauthorized) || repo.calls != 1 {
		t.Fatalf("revoked Identity read reached Store database: %v calls=%d", err, repo.calls)
	}
}

func TestNewPauseMustBeExactlyRepresentableWithoutBreakingHistoricalReplay(t *testing.T) {
	writes := 0
	repo := &historicalReplayRepo{fakeRepo: fakeRepo{&writes}}
	svc, err := NewAvailabilityService(fakeIdentity{actor: identityaccess.VerifiedActor{Subject: "merchant-a", Role: identityaccess.MerchantRole}}, fakeGrant{}, fakePolicy{}, repo)
	if err != nil {
		t.Fatal(err)
	}
	svc.now = func() time.Time { return moment(t, "2026-11-16T10:00:00+03:00") }
	change := validChange()
	pause := svc.now().Add(30*time.Minute + 123456789*time.Nanosecond)
	change.PausedUntil = &pause
	if _, _, err := svc.Change(t.Context(), "current", change); !errors.Is(err, storeaccess.ErrInvalidChange) || writes != 0 {
		t.Fatalf("unrepresentable pause reached persistence: %v writes=%d", err, writes)
	}
	repo.found = true
	if _, replay, err := svc.Change(t.Context(), "current", change); err != nil || !replay || writes != 0 {
		t.Fatalf("historical replay lost: %v replay=%v writes=%d", err, replay, writes)
	}
	repo.found = false
	pause = pause.Truncate(time.Microsecond)
	if _, replay, err := svc.Change(t.Context(), "current", change); err != nil || replay || writes != 1 {
		t.Fatalf("representable pause rejected: %v replay=%v writes=%d", err, replay, writes)
	}
}

func TestStoreActorAdmissionUsesIdentityDomain(t *testing.T) {
	cases := []struct {
		name, actor string
		valid       bool
	}{
		{"ascii-boundary", strings.Repeat("x", 128), true},
		{"arabic-boundary", strings.Repeat("\u0639", 64), true},
		{"astral-boundary", strings.Repeat("\U0001f600", 32), true},
		{"opaque-bom", "\ufeffactor", true},
		{"interior-space", "a b", true},
		{"empty", "", false},
		{"ascii-over", strings.Repeat("x", 129), false},
		{"arabic-over", strings.Repeat("\u0639", 65), false},
		{"astral-over", strings.Repeat("\U0001f600", 33), false},
		{"edge-space", "actor ", false},
		{"unicode-space", "\u00a0actor", false},
		{"control", "a\u0085b", false},
		{"nul", "a\x00b", false},
		{"invalid-utf8", "a\xff", false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			for _, role := range []identityaccess.ActorRole{identityaccess.MerchantRole, identityaccess.OperatorRole} {
				reads := &readAuthorizationRecorder{}
				identity := fakeIdentity{actor: identityaccess.VerifiedActor{Subject: tc.actor, Role: role}, permission: "operations"}
				svc, err := NewAvailabilityService(identity, fakeGrant{}, fakePolicy{}, reads)
				if err != nil {
					t.Fatal(err)
				}
				_, err = svc.ReadForActor(t.Context(), "current-token", "store-one")
				if tc.valid {
					if err != nil || reads.calls != 1 || reads.actor != tc.actor {
						t.Errorf("valid %s: err=%v reads=%d", role, err, reads.calls)
					}
				} else if !errors.Is(err, identityaccess.ErrUnauthorized) || reads.calls != 0 {
					t.Errorf("invalid %s: err=%v reads=%d", role, err, reads.calls)
				}
				writes := 0
				svc, err = NewAvailabilityService(identity, fakeGrant{}, fakePolicy{}, fakeRepo{&writes})
				if err != nil {
					t.Fatal(err)
				}
				_, _, err = svc.Change(t.Context(), "current-token", validChange())
				if tc.valid {
					if err != nil || writes != 1 {
						t.Errorf("valid %s: err=%v writes=%d", role, err, writes)
					}
				} else if !errors.Is(err, identityaccess.ErrUnauthorized) || writes != 0 {
					t.Errorf("invalid %s: err=%v writes=%d", role, err, writes)
				}
			}
		})
	}
}

func TestStorePersistenceRejectsInvalidActorBeforeDatabaseAccess(t *testing.T) {
	// No database is attached: malformed representation must fail before any query.
	repo := &PostgresRepository{}
	grants := &PostgresRepository{}
	for _, actor := range []string{"", strings.Repeat("x", 129), strings.Repeat("\u0639", 65), strings.Repeat("\U0001f600", 33), "actor ", "\u00a0actor", "a\u0085b", "a\x00b", "a\xff"} {
		for _, authority := range []string{"MERCHANT_STORE_GRANT", "OPERATOR_OPERATIONS"} {
			c := AuthorizedChange{Change: validChange(), ActorID: actor, AuthoritySource: authority, PolicyVersion: 1}
			if _, err := repo.ReadAuthorized(t.Context(), c.StoreID, actor, authority); !errors.Is(err, identityaccess.ErrForbidden) {
				t.Fatalf("read malformed actor: %v", err)
			}
			if _, _, err := repo.ReplayAuthorized(t.Context(), c); !errors.Is(err, identityaccess.ErrForbidden) {
				t.Fatalf("replay malformed actor: %v", err)
			}
			if _, _, err := repo.Apply(t.Context(), c); !errors.Is(err, storeaccess.ErrInvalidChange) {
				t.Fatalf("write malformed actor: %v", err)
			}
			if err := grants.RequireStoreAction(t.Context(), actor, c.StoreID, "store_operations"); !errors.Is(err, identityaccess.ErrForbidden) {
				t.Fatalf("grant malformed actor: %v", err)
			}
		}
	}
}

type exactOperationalPolicy int64

func (version exactOperationalPolicy) CurrentLimits(context.Context, string) (policies.Limits, error) {
	return policies.Limits{Version: int64(version), MaxPause: time.Hour, MaxPreparationMinutes: 1440}, nil
}

func TestOperationalVersionDomainBeforePersistence(t *testing.T) {
	const maxExact int64 = 9007199254740991
	for _, tc := range []struct {
		name             string
		expected, policy int64
		preparation      int
		want             error
	}{
		{"initial", 1, 1, 0, nil},
		{"last exact successor", maxExact - 1, maxExact, 1440, nil},
		{"zero version", 0, 1, 0, storeaccess.ErrInvalidChange},
		{"exhausted version", maxExact, 1, 0, storeaccess.ErrInvalidChange},
		{"unsafe version", maxExact + 1, 1, 0, storeaccess.ErrInvalidChange},
		{"int64 overflow", 9223372036854775807, 1, 0, storeaccess.ErrInvalidChange},
		{"unsafe policy", 1, maxExact + 1, 0, storeaccess.ErrPolicyUnavailable},
		{"preparation outside durable domain", 1, 1, 1441, storeaccess.ErrInvalidChange},
	} {
		t.Run(tc.name, func(t *testing.T) {
			writes := 0
			s, err := NewAvailabilityService(fakeIdentity{actor: identityaccess.VerifiedActor{Subject: "merchant-a", Role: identityaccess.MerchantRole}}, fakeGrant{}, exactOperationalPolicy(tc.policy), fakeRepo{&writes})
			if err != nil {
				t.Fatal(err)
			}
			change := validChange()
			change.ExpectedVersion, change.PreparationMinutes = tc.expected, tc.preparation
			got, replay, err := s.Change(context.Background(), "verified-token", change)
			if !errors.Is(err, tc.want) {
				t.Errorf("expected %v, got %v", tc.want, err)
			}
			if tc.want == nil {
				if writes != 1 || replay || got.Version != tc.expected+1 {
					t.Errorf("wrong admitted successor: %+v replay=%v writes=%d", got, replay, writes)
				}
			} else if writes != 0 {
				t.Errorf("rejected numeric command reached writer %d times", writes)
			}
		})
	}
}
