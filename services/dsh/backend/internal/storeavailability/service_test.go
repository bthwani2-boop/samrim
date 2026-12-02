package storeavailability

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"
)

type fakeIdentity struct {
	actor            VerifiedActor
	denied           bool
	permissionDenied bool
	permission       string
}

func (x fakeIdentity) ResolveCurrentSession(_ context.Context, _ string) (VerifiedActor, error) {
	if x.denied {
		return VerifiedActor{}, errors.New("revoked")
	}
	return x.actor, nil
}
func (x fakeIdentity) RequireOperatorPermission(_ context.Context, _ string, actor, permission string) error {
	if x.permissionDenied || x.actor.Subject != actor || x.actor.Role != OperatorRole || x.permission != permission || permission == "" {
		return errors.New("denied")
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
		return ErrForbidden
	}
	return nil
}

type fakePolicy struct {
	unavailable bool
	versionZero bool
}

func (x fakePolicy) CurrentLimits(context.Context, string) (Limits, error) {
	if x.unavailable {
		return Limits{}, errors.New("unavailable")
	}
	if x.versionZero {
		return Limits{MaxPause: time.Hour, MaxPreparationMinutes: 90}, nil
	}
	return Limits{MaxPause: time.Hour, MaxPreparationMinutes: 90, Version: 1}, nil
}

type fakeRepo struct{ applies *int }

func (x fakeRepo) ReplayAuthorized(context.Context, AuthorizedChange) (Snapshot, bool, error) {
	return Snapshot{}, false, nil
}

func (x fakeRepo) Read(context.Context, string) (Snapshot, error) { return Snapshot{Version: 1}, nil }
func (x fakeRepo) ReadAuthorized(_ context.Context, storeID, actorID, authority string) (Snapshot, error) {
	if storeID == "" || actorID == "" || authority == "" {
		return Snapshot{}, ErrForbidden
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
		{"revoked identity", fakeIdentity{denied: true}, fakeGrant{}, ErrUnauthorized},
		{"other store", fakeIdentity{actor: VerifiedActor{Subject: "merchant-a", Role: MerchantRole}}, fakeGrant{denied: true}, ErrForbidden},
		{"unauthorized customer", fakeIdentity{actor: VerifiedActor{Subject: "customer-a", Role: "CUSTOMER"}}, fakeGrant{}, ErrForbidden},
		{"operator without operations", fakeIdentity{actor: VerifiedActor{Subject: "operator-a", Role: OperatorRole}, permissionDenied: true}, fakeGrant{}, ErrForbidden},
	}
	for _, tc := range denyCases {
		t.Run(tc.name, func(t *testing.T) {
			count := 0
			s, _ := NewService(tc.identity, tc.grant, fakePolicy{}, fakeRepo{&count})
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
	s, _ := NewService(fakeIdentity{actor: VerifiedActor{Subject: "merchant-a", Role: MerchantRole}}, fakeGrant{}, fakePolicy{}, fakeRepo{&count})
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
	if !errors.Is(err, ErrInvalidChange) || count != 1 {
		t.Fatalf("pause beyond DSH limit: %v", err)
	}
	bad = change
	bad.Timezone = "Pacific/Honolulu"
	_, _, err = s.Change(context.Background(), "verified-token", bad)
	if !errors.Is(err, ErrInvalidChange) || count != 1 {
		t.Fatalf("client-chosen Store timezone bypassed DSH: %v", err)
	}
	bad = change
	bad.PreparationMinutes = 100
	_, _, err = s.Change(context.Background(), "verified-token", bad)
	if !errors.Is(err, ErrInvalidChange) || count != 1 {
		t.Fatalf("bad prep: %v", err)
	}
}
func TestHostLocalStoreTimezoneCannotReachPersistence(t *testing.T) {
	count := 0
	s, err := NewService(fakeIdentity{actor: VerifiedActor{Subject: "merchant-a", Role: MerchantRole}},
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

func TestNewServiceFailsClosedWithoutOwnerAdapters(t *testing.T) {
	if _, err := NewService(nil, fakeGrant{}, fakePolicy{}, fakeRepo{new(int)}); !errors.Is(err, ErrUnauthorized) {
		t.Fatal(err)
	}
}

type readAuthorizationRecorder struct {
	calls     int
	actor     string
	authority string
}

func (r *readAuthorizationRecorder) Read(context.Context, string) (Snapshot, error) {
	panic("unscoped Store availability read reached from authenticated handler")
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
	svc, err := NewService(fakeIdentity{actor: VerifiedActor{Subject: "merchant-a", Role: MerchantRole}}, fakeGrant{}, fakePolicy{}, repo)
	if err != nil {
		t.Fatal(err)
	}
	got, err := svc.ReadForActor(context.Background(), "current-session", "store-one")
	if err != nil || got.StoreID != "store-one" || repo.calls != 1 ||
		repo.actor != "merchant-a" || repo.authority != "MERCHANT_STORE_GRANT" {
		t.Fatalf("read did not use verified actor/Store transaction: %+v err=%v repo=%+v", got, err, repo)
	}
	svc.identity = fakeIdentity{denied: true}
	if _, err := svc.ReadForActor(context.Background(), "revoked-session", "store-one"); !errors.Is(err, ErrUnauthorized) || repo.calls != 1 {
		t.Fatalf("revoked Identity read reached Store database: %v calls=%d", err, repo.calls)
	}
}

func TestNewPauseMustBeExactlyRepresentableWithoutBreakingHistoricalReplay(t *testing.T) {
	writes := 0
	repo := &historicalReplayRepo{fakeRepo: fakeRepo{&writes}}
	svc, err := NewService(fakeIdentity{actor: VerifiedActor{Subject: "merchant-a", Role: MerchantRole}}, fakeGrant{}, fakePolicy{}, repo)
	if err != nil {
		t.Fatal(err)
	}
	svc.now = func() time.Time { return moment(t, "2026-11-16T10:00:00+03:00") }
	change := validChange()
	pause := svc.now().Add(30*time.Minute + 123456789*time.Nanosecond)
	change.PausedUntil = &pause
	if _, _, err := svc.Change(t.Context(), "current", change); !errors.Is(err, ErrInvalidChange) || writes != 0 {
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
			for _, role := range []ActorRole{MerchantRole, OperatorRole} {
				reads := &readAuthorizationRecorder{}
				identity := fakeIdentity{actor: VerifiedActor{Subject: tc.actor, Role: role}, permission: "operations"}
				svc, err := NewService(identity, fakeGrant{}, fakePolicy{}, reads)
				if err != nil {
					t.Fatal(err)
				}
				_, err = svc.ReadForActor(t.Context(), "current-token", "store-one")
				if tc.valid {
					if err != nil || reads.calls != 1 || reads.actor != tc.actor {
						t.Errorf("valid %s: err=%v reads=%d", role, err, reads.calls)
					}
				} else if !errors.Is(err, ErrUnauthorized) || reads.calls != 0 {
					t.Errorf("invalid %s: err=%v reads=%d", role, err, reads.calls)
				}
				writes := 0
				svc, err = NewService(identity, fakeGrant{}, fakePolicy{}, fakeRepo{&writes})
				if err != nil {
					t.Fatal(err)
				}
				_, _, err = svc.Change(t.Context(), "current-token", validChange())
				if tc.valid {
					if err != nil || writes != 1 {
						t.Errorf("valid %s: err=%v writes=%d", role, err, writes)
					}
				} else if !errors.Is(err, ErrUnauthorized) || writes != 0 {
					t.Errorf("invalid %s: err=%v writes=%d", role, err, writes)
				}
			}
		})
	}
}

func TestStorePersistenceRejectsInvalidActorBeforeDatabaseAccess(t *testing.T) {
	// No database is attached: malformed representation must fail before any query.
	repo := &PostgresRepository{}
	grants := &PostgresStoreGrants{}
	for _, actor := range []string{"", strings.Repeat("x", 129), strings.Repeat("\u0639", 65), strings.Repeat("\U0001f600", 33), "actor ", "\u00a0actor", "a\u0085b", "a\x00b", "a\xff"} {
		for _, authority := range []string{"MERCHANT_STORE_GRANT", "OPERATOR_OPERATIONS"} {
			c := AuthorizedChange{Change: validChange(), ActorID: actor, AuthoritySource: authority, PolicyVersion: 1}
			if _, err := repo.ReadAuthorized(t.Context(), c.StoreID, actor, authority); !errors.Is(err, ErrForbidden) {
				t.Fatalf("read malformed actor: %v", err)
			}
			if _, _, err := repo.ReplayAuthorized(t.Context(), c); !errors.Is(err, ErrForbidden) {
				t.Fatalf("replay malformed actor: %v", err)
			}
			if _, _, err := repo.Apply(t.Context(), c); !errors.Is(err, ErrInvalidChange) {
				t.Fatalf("write malformed actor: %v", err)
			}
			if err := grants.RequireStoreAction(t.Context(), actor, c.StoreID, "store_operations"); !errors.Is(err, ErrForbidden) {
				t.Fatalf("grant malformed actor: %v", err)
			}
		}
	}
}

type exactOperationalPolicy int64

func (version exactOperationalPolicy) CurrentLimits(context.Context, string) (Limits, error) {
	return Limits{Version: int64(version), MaxPause: time.Hour, MaxPreparationMinutes: 1440}, nil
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
		{"zero version", 0, 1, 0, ErrInvalidChange},
		{"exhausted version", maxExact, 1, 0, ErrInvalidChange},
		{"unsafe version", maxExact + 1, 1, 0, ErrInvalidChange},
		{"int64 overflow", 9223372036854775807, 1, 0, ErrInvalidChange},
		{"unsafe policy", 1, maxExact + 1, 0, ErrPolicyUnavailable},
		{"preparation outside durable domain", 1, 1, 1441, ErrInvalidChange},
	} {
		t.Run(tc.name, func(t *testing.T) {
			writes := 0
			s, err := NewService(fakeIdentity{actor: VerifiedActor{Subject: "merchant-a", Role: MerchantRole}}, fakeGrant{}, exactOperationalPolicy(tc.policy), fakeRepo{&writes})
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
