package captainstanding

import (
	"context"
	"database/sql"
	"encoding/base64"
	"errors"
	"fmt"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"net/url"
	"strings"
	"testing"
)

func TestCaptainRepositoryRejectsMalformedActorBeforeSQL(t *testing.T) {
	db, err := sql.Open("postgres", "postgres://localhost/no-connect?sslmode=disable")
	if err != nil {
		t.Fatal(err)
	}
	if err = db.Close(); err != nil {
		t.Fatal(err)
	}
	repo, err := NewPostgresRepository(db, "dsh_test_captain_actor")
	if err != nil {
		t.Fatal(err)
	}
	interest, err := NewPostgresInterestRepository(db, "dsh_test_captain_actor")
	if err != nil {
		t.Fatal(err)
	}
	for _, actorID := range []string{"a\x00b", "a\x01b", "a\u0085b", "a\xffb", "a ", strings.Repeat("ع", 65)} {
		if _, err := repo.Read(t.Context(), actorID); !errors.Is(err, ErrInvalidChange) {
			t.Errorf("read did not reject %q before SQL: %v", actorID, err)
		}
		if _, err := repo.Apply(t.Context(), actorID, context.Context.Err); !errors.Is(err, ErrInvalidChange) {
			t.Errorf("apply did not reject %q before SQL: %v", actorID, err)
		}
		if _, err := interest.MarkContacted(t.Context(), 1, actorID, context.Context.Err); !errors.Is(err, ErrInvalidChange) {
			t.Errorf("contact audit did not reject %q before SQL: %v", actorID, err)
		}
		cursor := base64.RawURLEncoding.EncodeToString([]byte("PENDING\n" + actorID))
		if _, err := reviewAfter(Pending, cursor); !errors.Is(err, ErrInvalidChange) {
			t.Errorf("review cursor admitted %q: %v", actorID, err)
		}
	}
	for _, actorID := range []string{".", "..", "a/b", "a\\b"} {
		cmd := Change{ActorID: actorID, ActingActorID: "operator-test", Status: Approved, ExpectedVersion: 1, OperationID: "operation-123", Reason: "review"}
		if _, err := repo.Change(t.Context(), cmd, context.Context.Err); !errors.Is(err, ErrInvalidChange) {
			t.Errorf("path target %q reached SQL: %v", actorID, err)
		}
	}
}

func TestCaptainActorAdmissionAtEveryOwnerBoundary(t *testing.T) {
	for _, actorID := range []string{"a\x00b", "a\x01b", "a\u0085b", "a\xffb", "a ", strings.Repeat("ع", 65)} {
		t.Run(fmt.Sprintf("%q", actorID), func(t *testing.T) {
			id := &fakeIdentity{actor: identityaccess.VerifiedActor{Subject: actorID, Role: identityaccess.CustomerRole}}
			repo := &fakeStandingRepository{standing: Standing{ActorID: actorID, Status: Approved, Version: 1}}
			svc := NewService(id, repo)
			if _, err := svc.readSelf(t.Context(), "synthetic", identityaccess.CustomerRole, ""); !errors.Is(err, ErrOwnerUnavailable) {
				t.Errorf("invalid identity actor admitted: %v", err)
			}
			id.actor = identityaccess.VerifiedActor{Subject: "operator-test", Role: identityaccess.OperatorRole}
			id.allow = true
			cmd := Change{ActorID: actorID, Status: Approved, ExpectedVersion: 1, OperationID: "operation-123", Reason: "review"}
			if _, err := svc.change(t.Context(), "synthetic", cmd, ""); !errors.Is(err, ErrInvalidChange) || repo.changes != 0 {
				t.Errorf("invalid target admitted: %v writes=%d", err, repo.changes)
			}
			cmd.ActingActorID = "operator-test"
			if validDecision(cmd) {
				t.Error("invalid target admitted at durable boundary")
			}
			cmd.ActorID, cmd.ActingActorID = "captain-test", actorID
			if validDecision(cmd) {
				t.Error("invalid audit actor admitted at durable boundary")
			}
			if reviewActorID(actorID) {
				t.Error("invalid review actor admitted")
			}
			id.actor = identityaccess.VerifiedActor{Subject: actorID, Role: identityaccess.OperatorRole}
			interest := &memoryInterestRepo{entries: []Interest{{ID: 1}}}
			if _, err := NewInterestService(id, interest).markContacted(t.Context(), "synthetic", 1, ""); !errors.Is(err, ErrOwnerUnavailable) || interest.entries[0].Contacted {
				t.Errorf("invalid contact audit actor admitted: %v", err)
			}
		})
	}
	for _, actorID := range []string{"actor-a", "\ufeffa", strings.Repeat("ع", 64), strings.Repeat("😀", 32), "\ufffd"} {
		id := &fakeIdentity{actor: identityaccess.VerifiedActor{Subject: actorID, Role: identityaccess.CaptainRole}}
		repo := &fakeStandingRepository{standing: Standing{ActorID: actorID, Status: Approved, Version: 1}}
		if _, err := NewService(id, repo).readSelf(t.Context(), "synthetic", identityaccess.CaptainRole, ""); err != nil || !reviewActorID(actorID) {
			t.Errorf("valid opaque actor %q rejected: %v", actorID, err)
		}
	}
	for _, actorID := range []string{".", "..", "a/b", "a\\b", "a\x00b", "a\x01b", "a\u0085b", "a\xffb"} {
		for _, method := range []string{"GET", "PATCH"} {
			if _, ok := resolveStandingRoute(&url.URL{Path: operatorCaptainPrefix + actorID + "/standing"}, method); ok {
				t.Errorf("%s admitted invalid path actor %q", method, actorID)
			}
		}
	}
}

type fakeIdentity struct {
	actor       identityaccess.VerifiedActor
	err         error
	allow       bool
	permissions int
}

func (f *fakeIdentity) ResolveCurrentSession(context.Context, string) (identityaccess.VerifiedActor, error) {
	return f.actor, f.err
}
func (f *fakeIdentity) RequireOperatorPermission(context.Context, string, string, string) error {
	f.permissions++
	if !f.allow {
		return identityaccess.ErrForbidden
	}
	return nil
}

type fakeStandingRepository struct {
	standing    Standing
	changeReply *Standing
	err         error
	changes     int
	lastChange  Change
}

func (f *fakeStandingRepository) Read(context.Context, string) (Standing, error) {
	return f.standing, f.err
}
func (f *fakeStandingRepository) List(context.Context, Status, string, int) ([]Standing, error) {
	return nil, f.err
}
func (f *fakeStandingRepository) Change(ctx context.Context, cmd Change, confirm func(context.Context) error) (Standing, error) {
	if f.err != nil {
		return Standing{}, f.err
	}
	if err := checkCommitAuthority(ctx, confirm); err != nil {
		return Standing{}, err
	}
	f.changes++
	f.lastChange = cmd
	if f.changeReply != nil {
		return *f.changeReply, nil
	}
	f.standing = Standing{ActorID: cmd.ActorID, Status: cmd.Status, Version: cmd.ExpectedVersion + 1}
	return f.standing, nil
}

func TestCaptainChangeConfirmsOnlyTheExpectedSuccessorVersion(t *testing.T) {
	identity := &fakeIdentity{actor: identityaccess.VerifiedActor{Subject: "operator-test", Role: identityaccess.OperatorRole}, allow: true}
	command := Change{ActorID: "captain-test", Status: Approved, ExpectedVersion: 3,
		OperationID: "decision-123", Reason: "Verified standing"}
	for _, version := range []int64{3, 5} {
		repo := &fakeStandingRepository{changeReply: &Standing{ActorID: command.ActorID, Status: Approved, Version: version}}
		if actual, err := NewService(identity, repo).change(t.Context(), "opaque-owner-token", command, ""); !errors.Is(err, ErrOwnerUnavailable) || actual != (Standing{}) {
			t.Errorf("unexpected version %d escaped as a confirmed mutation: %+v, %v", version, actual, err)
		}
	}
}

func TestCaptainStandingSelfReadUsesCurrentIdentityAndDSHApproval(t *testing.T) {
	repo := &fakeStandingRepository{standing: Standing{ActorID: "captain-17", Status: Approved, Version: 2}}
	id := &fakeIdentity{actor: identityaccess.VerifiedActor{Subject: "captain-17", Role: identityaccess.CustomerRole}}
	svc := NewService(id, repo)
	got, err := svc.readSelf(context.Background(), "opaque-owner-token", identityaccess.CustomerRole, "")
	if err != nil || got.ActorID != "captain-17" || got.Version != 2 || got.Status != Approved {
		t.Fatalf("approved standing not read from owner: %+v, %v", got, err)
	}
	id.actor.Role = identityaccess.CaptainRole
	if _, err = svc.readSelf(context.Background(), "opaque-owner-token", identityaccess.CustomerRole, ""); !errors.Is(err, ErrForbidden) {
		t.Fatalf("wrong-role credential bypassed role boundary: %v", err)
	}
	repo.standing.Status = Suspended
	if _, err = svc.readSelf(context.Background(), "opaque-owner-token", identityaccess.CaptainRole, ""); !errors.Is(err, ErrNotEligible) {
		t.Fatalf("suspended Captain was admitted: %v", err)
	}
	repo.standing.Status = Approved
	repo.standing.ActorID = "another-actor"
	if _, err = svc.readSelf(context.Background(), "opaque-owner-token", identityaccess.CaptainRole, ""); !errors.Is(err, ErrOwnerUnavailable) {
		t.Fatalf("cross-actor DSH response accepted: %v", err)
	}
	id.err = identityaccess.ErrUnauthorized
	if _, err = svc.readSelf(context.Background(), "opaque-owner-token", identityaccess.CaptainRole, ""); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("invalid Identity session accepted: %v", err)
	}
}

func TestOnlyCurrentOperatorWithOperationsCanApproveStanding(t *testing.T) {
	repo := &fakeStandingRepository{}
	id := &fakeIdentity{actor: identityaccess.VerifiedActor{Subject: "operator-1", Role: identityaccess.OperatorRole}}
	svc := NewService(id, repo)
	cmd := Change{ActorID: "captain-17", Status: Approved, ExpectedVersion: 1, OperationID: "admit-000017", Reason: "reviewed identity and eligibility"}
	if _, err := svc.change(context.Background(), "operator-token", cmd, ""); !errors.Is(err, ErrForbidden) || repo.changes != 0 {
		t.Fatalf("role-only operator mutated DSH standing: %v, changes=%d", err, repo.changes)
	}
	id.allow = true
	if got, err := svc.change(context.Background(), "operator-token", cmd, ""); err != nil || got.Version != 2 || got.Status != Approved || repo.changes != 1 {
		t.Fatalf("authorized standing mutation failed: %+v, %v", got, err)
	}
	id.actor.Role = identityaccess.MerchantRole
	if _, err := svc.change(context.Background(), "merchant-token", cmd, ""); !errors.Is(err, ErrForbidden) || repo.changes != 1 {
		t.Fatalf("merchant changed Captain standing: %v, changes=%d", err, repo.changes)
	}
	id.actor.Role = identityaccess.OperatorRole
	cmd.ActorID = " "
	if _, err := svc.change(context.Background(), "operator-token", cmd, ""); !errors.Is(err, ErrInvalidChange) || repo.changes != 1 {
		t.Fatalf("invalid target mutated state: %v", err)
	}
}

func TestOperatorCannotApproveOwnCaptainStanding(t *testing.T) {
	id := &fakeIdentity{actor: identityaccess.VerifiedActor{Subject: "operator-self", Role: identityaccess.OperatorRole}, allow: true}
	repo := &fakeStandingRepository{}
	svc := NewService(id, repo)
	cmd := Change{
		ActorID: "operator-self", Status: Approved, ExpectedVersion: 1,
		OperationID: "self-approval-0001", Reason: "only separate actor may approve",
	}
	if _, err := svc.change(context.Background(), "operator-token", cmd, ""); !errors.Is(err, ErrForbidden) || repo.changes != 0 {
		t.Fatalf("Operator approved own Captain standing: %v, writes=%d", err, repo.changes)
	}
	if id.permissions != 1 {
		t.Fatalf("must evaluate real operations permission before denying self-grant, checks=%d", id.permissions)
	}
}

func (f *fakeStandingRepository) Apply(ctx context.Context, actorID string, confirm func(context.Context) error) (Standing, error) {
	if f.err != nil {
		return Standing{}, f.err
	}
	if err := checkCommitAuthority(ctx, confirm); err != nil {
		return Standing{}, err
	}
	if f.standing.ActorID != "" {
		return f.standing, nil
	}
	f.standing = Standing{ActorID: actorID, Status: Pending, Version: 1}
	return f.standing, nil
}

func TestVerifiedCustomerApplicationNeverSelfApprovesCaptainRole(t *testing.T) {
	id := &fakeIdentity{actor: identityaccess.VerifiedActor{Subject: "captain-17", Role: identityaccess.CustomerRole}}
	repo := &fakeStandingRepository{}
	svc := NewService(id, repo)
	first, err := svc.Apply(context.Background(), "customer-token")
	if err != nil || first.ActorID != "captain-17" || first.Status != Pending || first.Version != 1 {
		t.Fatalf("applicant may only enter a persistent pending standing: %+v %v", first, err)
	}
	second, err := svc.Apply(context.Background(), "customer-token")
	if err != nil || second != first {
		t.Fatalf("retry must not duplicate or change current standing: %+v %v", second, err)
	}
	if _, err = svc.readSelf(context.Background(), "customer-token", identityaccess.CustomerRole, ""); !errors.Is(err, ErrNotEligible) {
		t.Fatalf("pending applicant gained approved role eligibility: %v", err)
	}
	cmd := Change{ActorID: "captain-17", Status: Approved, ExpectedVersion: 1, OperationID: "approve-001", Reason: "independent background and identity review"}
	if _, err = svc.change(context.Background(), "customer-token", cmd, ""); !errors.Is(err, ErrForbidden) || repo.changes != 0 {
		t.Fatalf("applicant approved own standing: %v", err)
	}
	id.actor = identityaccess.VerifiedActor{Subject: "operator-1", Role: identityaccess.OperatorRole}
	id.allow = true
	result, err := svc.change(context.Background(), "operator-token", cmd, "")
	if err != nil || result.Status != Approved || result.Version != 2 {
		t.Fatalf("authorized approval failed: %+v %v", result, err)
	}
	id.actor = identityaccess.VerifiedActor{Subject: "captain-17", Role: identityaccess.CustomerRole}
	if read, err := svc.readSelf(context.Background(), "customer-token", identityaccess.CustomerRole, ""); err != nil || read.Status != Approved {
		t.Fatalf("approved applicant not readable at owner: %+v %v", read, err)
	}
}

func TestSuspendedAndRevokedApplicantCannotRecoverAnApprovedCaptainStanding(t *testing.T) {
	for _, status := range []Status{Suspended, Revoked} {
		t.Run(string(status), func(t *testing.T) {
			existing := Standing{ActorID: "captain-17", Status: status, Version: 3}
			repo := &fakeStandingRepository{standing: existing}
			svc := NewService(&fakeIdentity{actor: identityaccess.VerifiedActor{Subject: "captain-17", Role: identityaccess.CustomerRole}}, repo)
			if _, err := svc.Apply(context.Background(), "verified-customer"); !errors.Is(err, ErrNotEligible) {
				t.Fatalf("inactive applicant should be denied, got %v", err)
			}
			if repo.standing != existing || repo.changes != 0 {
				t.Fatalf("application changed previously inactive standing: %+v", repo.standing)
			}
		})
	}
}

type transitionAuthority struct {
	initial               identityaccess.VerifiedActor
	next                  identityaccess.VerifiedActor
	nextError             error
	revokePermission      bool
	at                    int
	resolves, permissions int
}

func (a *transitionAuthority) transitionAt() int {
	if a.at == 0 {
		return 2
	}
	return a.at
}
func (a *transitionAuthority) ResolveCurrentSession(context.Context, string) (identityaccess.VerifiedActor, error) {
	a.resolves++
	if a.resolves < a.transitionAt() {
		return a.initial, nil
	}
	return a.next, a.nextError
}
func (a *transitionAuthority) RequireOperatorPermission(context.Context, string, string, string) error {
	a.permissions++
	if a.revokePermission && a.resolves >= a.transitionAt() {
		return identityaccess.ErrForbidden
	}
	return nil
}

func TestPrivateCaptainAuthorityMustSurviveOwnerOperation(t *testing.T) {
	for _, op := range []struct {
		name, role string
		mutation   bool
	}{
		{"standing", "captain", false},
		{"eligibility", "customer", false},
		{"application-read", "customer", false},
		{"application-submit", "customer", true},
		{"review-list", "operator", false},
		{"review-detail", "operator", false},
		{"review-change", "operator", true},
		{"contact-list", "operator", false},
		{"contact-mark", "operator", true},
	} {
		modes := []string{"current", "revoked", "changed-actor", "changed-role", "owner-unavailable", "permission-revoked"}
		if op.mutation {
			for _, mode := range modes[1:] {
				modes = append(modes, "before-"+mode)
			}
		}
		for _, scenario := range modes {
			before := strings.HasPrefix(scenario, "before-")
			mode := strings.TrimPrefix(scenario, "before-")
			if mode == "permission-revoked" && op.role != "operator" {
				continue
			}
			t.Run(op.name+"/"+scenario, func(t *testing.T) {
				a := identityaccess.VerifiedActor{Subject: "current-actor", Role: identityaccess.ActorRole(strings.ToUpper(op.role))}
				id := &transitionAuthority{initial: a, next: a}
				if op.mutation && !before {
					id.at = 3
				}
				want := error(nil)
				switch mode {
				case "revoked":
					id.nextError, want = identityaccess.ErrUnauthorized, ErrUnauthorized
				case "changed-actor":
					id.next.Subject, want = "different-actor", ErrForbidden
				case "changed-role":
					id.next.Role, want = identityaccess.MerchantRole, ErrForbidden
				case "owner-unavailable":
					id.nextError, want = identityaccess.ErrIdentityUnavailable, ErrOwnerUnavailable
				case "permission-revoked":
					id.revokePermission, want = true, ErrForbidden
				}
				if op.mutation && !before && want != nil {
					want = ErrUnknownResult
				}
				row := Standing{ActorID: a.Subject, Status: Approved, Version: 1}
				if op.role == "operator" {
					row.ActorID = "applicant"
				}
				if op.name == "application-submit" {
					row = Standing{}
				}
				repo := &reviewRepository{fakeStandingRepository: fakeStandingRepository{standing: row}, items: []Standing{row}}
				contact := &memoryInterestRepo{entries: []Interest{{ID: 42}}}
				svc := NewService(id, repo)
				interest := NewInterestService(id, contact)
				var err error
				var disclosed bool
				switch op.name {
				case "standing", "eligibility":
					var result Standing
					result, err = svc.readSelf(t.Context(), "synthetic-bearer", identityaccess.ActorRole(strings.ToUpper(op.role)), "")
					disclosed = result != (Standing{})
				case "application-read":
					var result Standing
					result, err = svc.ReadSelfApplication(t.Context(), "synthetic-bearer")
					disclosed = result != (Standing{})
				case "application-submit":
					var result Standing
					result, err = svc.Apply(t.Context(), "synthetic-bearer")
					disclosed = result != (Standing{})
					if before {
						if repo.standing != (Standing{}) {
							t.Fatal("denied application committed")
						}
					} else if repo.standing.ActorID != a.Subject || repo.standing.Status != Pending {
						t.Fatal("application owner result not retained")
					}
				case "review-list":
					var result StandingPage
					result, err = svc.listForOperator(t.Context(), "synthetic-bearer", Approved, 20, "", "")
					disclosed = len(result.Items) != 0 || result.NextCursor != ""
				case "review-detail":
					var result Standing
					result, err = svc.readForOperator(t.Context(), "synthetic-bearer", row.ActorID, "")
					disclosed = result != (Standing{})
				case "review-change":
					var result Standing
					result, err = svc.change(t.Context(), "synthetic-bearer", Change{ActorID: row.ActorID, Status: Suspended, ExpectedVersion: 1, OperationID: "decision-123", Reason: "owner test"}, "")
					disclosed = result != (Standing{})
					if before {
						if repo.changes != 0 || repo.standing != row {
							t.Fatal("denied decision committed")
						}
					} else if repo.changes != 1 || repo.standing.Status != Suspended {
						t.Fatal("decision owner result not retained")
					}
				case "contact-list":
					var result InterestPage
					result, err = interest.list(t.Context(), "synthetic-bearer", InterestFilter{Limit: 20}, "")
					disclosed = len(result.Items) != 0 || result.NextCursor != ""
				case "contact-mark":
					var result Interest
					result, err = interest.markContacted(t.Context(), "synthetic-bearer", 42, "")
					disclosed = result != (Interest{})
					if contact.entries[0].Contacted == before {
						t.Fatal("contact owner result did not match commit boundary")
					}
				}
				if !errors.Is(err, want) || disclosed != (want == nil) {
					t.Fatalf("error=%v want=%v private projection returned=%t", err, want, disclosed)
				}
				if id.resolves != id.transitionAt() {
					t.Fatalf("expected %d Identity observations, got %d", id.transitionAt(), id.resolves)
				}
			})
		}
	}
}

func TestCaptainPrivateReadDoesNotDiscloseMissingRecordAfterRevocation(t *testing.T) {
	a := identityaccess.VerifiedActor{Subject: "current-actor", Role: identityaccess.CustomerRole}
	id := &transitionAuthority{initial: a, next: a, nextError: identityaccess.ErrUnauthorized}
	repo := &fakeStandingRepository{err: ErrNotEligible}
	if result, err := NewService(id, repo).ReadSelfApplication(t.Context(), "synthetic-bearer"); result != (Standing{}) || !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("missing record disclosure after revocation: %+v %v", result, err)
	}
}

func TestCaptainRevisionDomain(t *testing.T) {
	const max int64 = 9007199254740991
	id := &fakeIdentity{actor: identityaccess.VerifiedActor{Subject: "captain-test", Role: identityaccess.CaptainRole}}
	for _, v := range []int64{0, max + 1, 9223372036854775807} {
		repo := &fakeStandingRepository{standing: Standing{ActorID: "captain-test", Status: Approved, Version: v}}
		if _, err := NewService(id, repo).readSelf(t.Context(), "opaque", identityaccess.CaptainRole, ""); !errors.Is(err, ErrOwnerUnavailable) {
			t.Errorf("unrepresentable standing %d: %v", v, err)
		}
	}
	id.actor = identityaccess.VerifiedActor{Subject: "operator-test", Role: identityaccess.OperatorRole}
	id.allow = true
	for _, v := range []int64{0, max, max + 1, 9223372036854775807} {
		repo := &fakeStandingRepository{}
		cmd := Change{ActorID: "captain-test", Status: Revoked, ExpectedVersion: v, OperationID: "operation-1234", Reason: "synthetic review"}
		if _, err := NewService(id, repo).change(t.Context(), "opaque", cmd, ""); !errors.Is(err, ErrInvalidChange) || repo.changes != 0 {
			t.Errorf("inadmissible expected version %d reached repository: %v / %d", v, err, repo.changes)
		}
		cmd.ActingActorID = id.actor.Subject
		if validDecision(cmd) {
			t.Errorf("repository admitted %d", v)
		}
	}
	// Keep exact last-version revocation and replay representable.
	cmd := Change{ActorID: "captain-test", Status: Revoked, ExpectedVersion: max - 1, OperationID: "operation-1234", Reason: "synthetic review"}
	if got, err := NewService(id, &fakeStandingRepository{}).change(t.Context(), "opaque", cmd, ""); err != nil || got.Version != max {
		t.Errorf("last exact successor unavailable: %+v %v", got, err)
	}
}
