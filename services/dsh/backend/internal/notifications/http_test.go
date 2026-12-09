package notifications

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/testfixture"
)

type testIdentity struct {
	actors []identityaccess.VerifiedActor
	calls  int
}

func (i *testIdentity) ResolveCurrentSession(_ context.Context, _ string) (identityaccess.VerifiedActor, error) {
	if i.calls >= len(i.actors) {
		return identityaccess.VerifiedActor{}, identityaccess.ErrUnauthorized
	}
	a := i.actors[i.calls]
	i.calls++
	return a, nil
}

type testStore struct {
	actor, id      string
	calls, commits int
	err            error
}

func (s *testStore) List(_ context.Context, a identityaccess.VerifiedActor, id string, _ bool) (Page, error) {
	s.calls++
	s.actor, s.id = a.Subject, id
	return Page{ActorID: a.Subject, Items: []Item{}}, s.err
}
func (s *testStore) MarkRead(ctx context.Context, a identityaccess.VerifiedActor, id string, confirm func(context.Context) error) (Receipt, error) {
	s.calls++
	s.actor, s.id = a.Subject, id
	if s.err != nil {
		return Receipt{}, s.err
	}
	if err := confirm(ctx); err != nil {
		return Receipt{}, &recipientAuthorityError{cause: err}
	}
	s.commits++
	return Receipt{ActorID: a.Subject, ID: id, Read: true}, nil
}
func TestInboxBoundary(t *testing.T) {
	a := identityaccess.VerifiedActor{Subject: "recipient-a", Role: identityaccess.CustomerRole}
	b := identityaccess.VerifiedActor{Subject: "recipient-b", Role: identityaccess.CaptainRole}
	operator := identityaccess.VerifiedActor{Subject: "operator", Role: identityaccess.OperatorRole}
	for _, tc := range []struct {
		name, method, path, body, auth string
		actors                         []identityaccess.VerifiedActor
		err                            error
		status, calls                  int
		want                           string
	}{
		{"read", "GET", InboxPath, "", "Bearer " + testfixture.Bearer("valid"), []identityaccess.VerifiedActor{a, a}, nil, 200, 1, "recipient-a"},
		{"captain", "GET", InboxPath + "?after=captain-standing-2", "", "Bearer " + testfixture.Bearer("valid"), []identityaccess.VerifiedActor{b, b}, nil, 200, 1, "recipient-b"},
		{"ack", "POST", InboxPath + "/captain-standing-2/read", "", "Bearer " + testfixture.Bearer("valid"), []identityaccess.VerifiedActor{a, a, a}, nil, 200, 1, "\"read\":true"},
		{"noncanonical token", "GET", InboxPath, "", "Bearer " + strings.Repeat("A", 42) + "B", []identityaccess.VerifiedActor{a, a}, nil, 401, 0, "UNAUTHORIZED"},
		{"no bearer", "GET", InboxPath, "", "", nil, nil, 401, 0, "UNAUTHORIZED"},
		{"operator", "GET", InboxPath, "", "Bearer " + testfixture.Bearer("valid"), []identityaccess.VerifiedActor{operator}, nil, 403, 0, "FORBIDDEN"},
		{"changed actor", "GET", InboxPath, "", "Bearer " + testfixture.Bearer("valid"), []identityaccess.VerifiedActor{a, b}, nil, 403, 1, "FORBIDDEN"},
		{"expired read", "GET", InboxPath, "", "Bearer " + testfixture.Bearer("valid"), []identityaccess.VerifiedActor{a}, nil, 401, 1, "UNAUTHORIZED"},
		{"revoked before ack commit", "POST", InboxPath + "/captain-standing-2/read", "", "Bearer " + testfixture.Bearer("valid"), []identityaccess.VerifiedActor{a}, nil, 401, 1, "UNAUTHORIZED"},
		{"changed before ack commit", "POST", InboxPath + "/captain-standing-2/read", "", "Bearer " + testfixture.Bearer("valid"), []identityaccess.VerifiedActor{a, b}, nil, 403, 1, "FORBIDDEN"},
		{"unknown ack", "POST", InboxPath + "/captain-standing-2/read", "", "Bearer " + testfixture.Bearer("valid"), []identityaccess.VerifiedActor{a, a}, nil, 503, 1, "OPERATION_RESULT_UNKNOWN"},
		{"foreign ack", "POST", InboxPath + "/captain-standing-2/read", "", "Bearer " + testfixture.Bearer("valid"), []identityaccess.VerifiedActor{a, a}, ErrNotFound, 404, 1, "NOT_FOUND"},
		{"foreign cursor", "GET", InboxPath + "?after=captain-standing-2", "", "Bearer " + testfixture.Bearer("valid"), []identityaccess.VerifiedActor{a, a}, ErrInvalid, 400, 1, "INVALID_REQUEST"},
		{"query empty", "GET", InboxPath + "?", "", "Bearer " + testfixture.Bearer("valid"), nil, nil, 400, 0, "INVALID_REQUEST"},
		{"actor selector", "GET", InboxPath + "?actorId=recipient-b", "", "Bearer " + testfixture.Bearer("valid"), nil, nil, 400, 0, "INVALID_REQUEST"},
		{"duplicate", "GET", InboxPath + "?after=captain-standing-2&after=captain-standing-3", "", "Bearer " + testfixture.Bearer("valid"), nil, nil, 400, 0, "INVALID_REQUEST"},
		{"readiness requested", "GET", InboxPath + "?includeOrderReadiness=1", "", "Bearer " + testfixture.Bearer("valid"), []identityaccess.VerifiedActor{a, a}, nil, 200, 1, "recipient-a"},
		{"invalid readiness selector", "GET", InboxPath + "?includeOrderReadiness=true", "", "Bearer " + testfixture.Bearer("valid"), nil, nil, 400, 0, "INVALID_REQUEST"},
		{"ack with readiness selector", "POST", InboxPath + "/captain-standing-2/read?includeOrderReadiness=1", "", "Bearer " + testfixture.Bearer("valid"), nil, nil, 400, 0, "INVALID_REQUEST"},
		{"bad version", "POST", InboxPath + "/captain-standing-1/read", "", "Bearer " + testfixture.Bearer("valid"), nil, nil, 404, 0, "NOT_FOUND"},
		{"body", "POST", InboxPath + "/captain-standing-2/read", "{}", "Bearer " + testfixture.Bearer("valid"), nil, nil, 400, 0, "INVALID_REQUEST"},
		{"method", "PUT", InboxPath, "", "Bearer " + testfixture.Bearer("valid"), nil, nil, 405, 0, "METHOD_NOT_ALLOWED"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			identity := &testIdentity{actors: tc.actors}
			store := &testStore{err: tc.err}
			req := httptest.NewRequest(tc.method, tc.path, strings.NewReader(tc.body))
			req.Header.Set("Authorization", tc.auth)
			req.Header.Set("X-Actor-Id", "forged")
			w := httptest.NewRecorder()
			NewHandler(identity, store).ServeHTTP(w, req)
			if w.Code != tc.status || store.calls != tc.calls || !strings.Contains(w.Body.String(), tc.want) || w.Header().Get("Cache-Control") != "no-store" {
				t.Fatalf("status=%d calls=%d body=%s", w.Code, store.calls, w.Body.String())
			}
			if tc.name == "noncanonical token" && identity.calls != 0 {
				t.Fatal("malformed credential reached Identity")
			}
			if store.calls > 0 && store.actor != tc.actors[0].Subject {
				t.Fatalf("wrong recipient %q", store.actor)
			}
		})
	}
}
func TestNotificationIDAndMethodAdmission(t *testing.T) {
	for _, v := range []string{"captain-standing-1", "captain-standing-02", "captain-standing-9223372036854775808", "captain-standing-2/", "other-2"} {
		if validID(v) {
			t.Fatal(v)
		}
	}
	for _, v := range []string{"captain-standing-2", "captain-standing-9223372036854775807"} {
		if !validID(v) {
			t.Fatal(v)
		}
	}
	h := NewHandler(&testIdentity{}, &testStore{})
	req := httptest.NewRequest(http.MethodOptions, InboxPath+"/captain-standing-2/read", nil)
	if !h.AllowsMethod(req, http.MethodPost) || h.AllowsMethod(req, http.MethodGet) {
		t.Fatal("preflight diverges")
	}
}

func TestInboxBodylessRepresentation(t *testing.T) {
	a := identityaccess.VerifiedActor{Subject: "recipient-a", Role: identityaccess.CustomerRole}
	for _, method := range []string{http.MethodGet, http.MethodPost} {
		for _, tc := range []struct {
			name  string
			alter func(*http.Request)
		}{
			{"content-type", func(r *http.Request) { r.Header.Set("Content-Type", "application/json") }},
			{"trailer-declaration", func(r *http.Request) { r.Header.Set("Trailer", "X-Actor-Id") }},
			{"trailer", func(r *http.Request) { r.Trailer = http.Header{"X-Actor-Id": []string{"foreign"}} }},
			{"undeclared-body", func(r *http.Request) { r.Body = io.NopCloser(strings.NewReader("{}")) }},
		} {
			t.Run(method+"/"+tc.name, func(t *testing.T) {
				identity := &testIdentity{actors: []identityaccess.VerifiedActor{a, a}}
				store := &testStore{}
				path := InboxPath
				if method == http.MethodPost {
					path += "/captain-standing-2/read"
				}
				req := httptest.NewRequest(method, path, nil)
				req.Header.Set("Authorization", "Bearer "+testfixture.Bearer("valid"))
				tc.alter(req)
				w := httptest.NewRecorder()
				NewHandler(identity, store).ServeHTTP(w, req)
				if w.Code != 400 || identity.calls != 0 || store.calls != 0 || !strings.Contains(w.Body.String(), "INVALID_REQUEST") {
					t.Fatalf("status=%d identity=%d store=%d body=%s", w.Code, identity.calls, store.calls, w.Body.String())
				}
			})
		}
	}
}

type cancellingIdentity struct {
	actor     identityaccess.VerifiedActor
	cancel    context.CancelFunc
	at, calls int
}

func (i *cancellingIdentity) ResolveCurrentSession(context.Context, string) (identityaccess.VerifiedActor, error) {
	i.calls++
	if i.calls == i.at {
		i.cancel()
	}
	return i.actor, nil
}

func TestInboxCancellationDuringIdentity(t *testing.T) {
	for _, method := range []string{http.MethodGet, http.MethodPost} {
		last := 2
		if method == http.MethodPost {
			last = 3
		}
		for at := 1; at <= last; at++ {
			t.Run(fmt.Sprintf("%s/%d", method, at), func(t *testing.T) {
				ctx, cancel := context.WithCancel(context.Background())
				defer cancel()
				identity := &cancellingIdentity{actor: identityaccess.VerifiedActor{Subject: "recipient-a", Role: identityaccess.CustomerRole}, cancel: cancel, at: at}
				store := &testStore{}
				path := InboxPath
				if method == http.MethodPost {
					path += "/captain-standing-2/read"
				}
				req := httptest.NewRequest(method, path, nil).WithContext(ctx)
				req.Header.Set("Authorization", "Bearer "+testfixture.Bearer("valid"))
				w := httptest.NewRecorder()
				NewHandler(identity, store).ServeHTTP(w, req)
				want := "OWNER_UNAVAILABLE"
				if method == http.MethodPost && at == 3 {
					want = "OPERATION_RESULT_UNKNOWN"
				}
				wantStore, wantCommits := 0, 0
				if at > 1 {
					wantStore = 1
				}
				if method == http.MethodPost && at == 3 {
					wantCommits = 1
				}
				if w.Code != 503 || identity.calls != at || store.calls != wantStore || store.commits != wantCommits || !strings.Contains(w.Body.String(), want) {
					t.Fatalf("status=%d identity=%d store=%d body=%s", w.Code, identity.calls, store.calls, w.Body.String())
				}
			})
		}
	}
}

type grantIdentity struct {
	testIdentity
	operation string
	selected  []string
}

func (i *grantIdentity) ResolveBrowserOwnerGrant(ctx context.Context, grant, operation string) (identityaccess.VerifiedActor, error) {
	i.selected = append(i.selected, operation)
	if grant != strings.Repeat("A", 91) || operation != i.operation {
		return identityaccess.VerifiedActor{}, identityaccess.ErrUnauthorized
	}
	return i.testIdentity.ResolveCurrentSession(ctx, grant)
}

func TestBrowserInboxGrantsBoundToRouteAndRechecked(t *testing.T) {
	for _, role := range []identityaccess.ActorRole{identityaccess.CustomerRole, identityaccess.CaptainRole} {
		for _, tc := range []struct{ method, path, operation string }{
			{"GET", InboxPath, "listCurrentActorNotifications"},
			{"POST", InboxPath + "/captain-standing-2/read", "markCurrentActorNotificationRead"},
		} {
			a := identityaccess.VerifiedActor{Subject: "recipient-a", Role: role}
			modes := []string{"ok", "wrong-operation", "revoked-after"}
			if tc.method == http.MethodPost {
				modes = append(modes, "revoked-before-commit", "changed-before-commit")
			}
			for _, mode := range modes {
				t.Run(string(role)+"/"+tc.method+"/"+mode, func(t *testing.T) {
					actors := []identityaccess.VerifiedActor{a, a}
					want, calls, checks, commits := 200, 1, 2, 0
					if tc.method == http.MethodPost {
						actors = append(actors, a)
						checks = 3
						commits = 1
					}
					identity := &grantIdentity{testIdentity: testIdentity{actors: actors}, operation: tc.operation}
					switch mode {
					case "wrong-operation":
						identity.operation = "getCurrentCaptainStanding"
						want, calls, checks, commits = 401, 0, 1, 0
					case "revoked-before-commit":
						identity.actors = identity.actors[:1]
						want, checks, commits = 401, 2, 0
					case "changed-before-commit":
						identity.actors[1].Subject = "other-recipient"
						want, checks, commits = 403, 2, 0
					case "revoked-after":
						identity.actors = identity.actors[:checks-1]
						want = 401
						if tc.method == http.MethodPost {
							want = 503
						}
					}
					store := &testStore{}
					request := httptest.NewRequest(tc.method, tc.path, nil)
					request.Header.Set("Authorization", "Bearer "+strings.Repeat("A", 91))
					request.Header.Set("X-Bthwani-Owner-Operation", "getCurrentCaptainStanding")
					w := httptest.NewRecorder()
					NewHandler(identity, store).ServeHTTP(w, request)
					if w.Code != want || store.calls != calls || store.commits != commits || len(identity.selected) != checks {
						t.Fatalf("status=%d store=%d selected=%v response=%s", w.Code, store.calls, identity.selected, w.Body.String())
					}
					for _, operation := range identity.selected {
						if operation != tc.operation {
							t.Fatal("grant selected by caller instead of route")
						}
					}
				})
			}
		}
	}
}

func TestInboxRejectsEmptyQueryFieldsBeforeAuthority(t *testing.T) {
	a := identityaccess.VerifiedActor{Subject: "recipient-a", Role: identityaccess.CustomerRole}
	for _, tc := range []struct {
		query string
		want  int
	}{
		{"&", 400},
		{"&after=captain-standing-2", 400},
		{"after=captain-standing-2&", 400},
		{"after=captain-standing-2&&includeOrderReadiness=1", 400},
		{"after=captain-standing-2&includeOrderReadiness=1", 200},
	} {
		t.Run(tc.query, func(t *testing.T) {
			identity := &testIdentity{actors: []identityaccess.VerifiedActor{a, a}}
			store := &testStore{}
			r := httptest.NewRequest(http.MethodGet, InboxPath+"?"+tc.query, nil)
			r.Header.Set("Authorization", "Bearer "+testfixture.Bearer("valid"))
			w := httptest.NewRecorder()
			NewHandler(identity, store).ServeHTTP(w, r)
			wantIdentity, wantStore := 0, 0
			if tc.want == 200 {
				wantIdentity, wantStore = 2, 1
			}
			if w.Code != tc.want || identity.calls != wantIdentity || store.calls != wantStore {
				t.Errorf("status=%d identity=%d store=%d", w.Code, identity.calls, store.calls)
			}
		})
	}
}

type projectionStore struct {
	testStore
	page Page
}

func (s *projectionStore) List(context.Context, identityaccess.VerifiedActor, string, bool) (Page, error) {
	s.calls++
	return s.page, nil
}

// The public owner boundary must admit the complete inbox projection, not
// merely the recipient and a nonnil list. A corrupt store response must
// never escape as authoritative HTTP success or reveal a different scope.
func TestInboxProjectionAdmission(t *testing.T) {
	customer := identityaccess.VerifiedActor{Subject: "recipient-a", Role: identityaccess.CustomerRole}
	captain := identityaccess.VerifiedActor{Subject: "recipient-a", Role: identityaccess.CaptainRole}
	standing := Item{ID: "captain-standing-2", Kind: "CAPTAIN_STANDING_APPROVED", OccurredAt: "2026-12-07T00:01:00.000000Z"}
	older := Item{ID: "captain-standing-3", Kind: "CAPTAIN_STANDING_SUSPENDED", OccurredAt: "2026-12-07T00:00:00.000000Z", Read: true}
	ready := Item{ID: "order-ready-0123456789abcdef0123456789abcdef", Kind: "ORDER_READY", OccurredAt: "2026-12-07T00:02:00.000000Z"}
	page := func(items []Item, unread int64, cursor string) Page {
		return Page{ActorID: customer.Subject, Items: items, UnreadCount: unread, NextCursor: cursor}
	}
	full := make([]Item, PageSize)
	for i := range full {
		full[i] = Item{ID: fmt.Sprintf("captain-standing-%d", 99-i), Kind: "CAPTAIN_STANDING_APPROVED", OccurredAt: standing.OccurredAt, Read: true}
	}
	invalidID := standing
	invalidID.ID = "captain-standing-1"
	invalidKind := standing
	invalidKind.Kind = "ORDER_READY"
	invalidDate := standing
	invalidDate.OccurredAt = "2026-02-30T00:00:00.000000Z"
	invalidPrecision := standing
	invalidPrecision.OccurredAt = "2026-12-07T00:01:00.000Z"
	zeroYear := standing
	zeroYear.OccurredAt = "0000-12-07T00:01:00.000000Z"
	tie := older
	tie.OccurredAt = standing.OccurredAt
	for _, tc := range []struct {
		name   string
		actor  identityaccess.VerifiedActor
		query  string
		page   Page
		status int
	}{
		{"valid-complete", customer, "", page([]Item{standing, older}, 1, ""), 200},
		{"valid-readiness", customer, "?includeOrderReadiness=1", page([]Item{ready, standing, older}, 2, ""), 200},
		{"valid-later-page", captain, "?after=captain-standing-5", page([]Item{standing}, 4, ""), 200},
		{"valid-continuation", customer, "", page(full, 4, full[PageSize-1].ID), 200},
		{"invalid-id", customer, "", page([]Item{invalidID}, 1, ""), 503},
		{"invalid-kind", customer, "", page([]Item{invalidKind}, 1, ""), 503},
		{"invalid-date", customer, "", page([]Item{invalidDate}, 1, ""), 503},
		{"invalid-precision", customer, "", page([]Item{invalidPrecision}, 1, ""), 503},
		{"zero-year", customer, "", page([]Item{zeroYear}, 1, ""), 503},
		{"duplicate", customer, "", page([]Item{standing, standing}, 2, ""), 503},
		{"wrong-order", customer, "", page([]Item{older, standing}, 1, ""), 503},
		{"wrong-tie-order", customer, "", page([]Item{standing, tie}, 1, ""), 503},
		{"repeated-anchor", customer, "?after=captain-standing-2", page([]Item{standing}, 1, ""), 503},
		{"unrequested-readiness", customer, "", page([]Item{ready}, 1, ""), 503},
		{"captain-readiness", captain, "?includeOrderReadiness=1", page([]Item{ready}, 1, ""), 503},
		{"negative-unread", customer, "", page([]Item{}, -1, ""), 503},
		{"overflow-unread", customer, "", page([]Item{}, 9007199254740992, ""), 503},
		{"unread-too-low", customer, "", page([]Item{standing}, 0, ""), 503},
		{"complete-unread-mismatch", customer, "", page([]Item{standing}, 2, ""), 503},
		{"later-unread-too-low", customer, "?after=captain-standing-5", page([]Item{standing}, 0, ""), 503},
		{"short-continuation", customer, "", page([]Item{standing}, 1, standing.ID), 503},
		{"wrong-continuation", customer, "", page(full, 0, full[0].ID), 503},
		{"oversized", customer, "", page(append(append([]Item{}, full...), older), 0, ""), 503},
	} {
		t.Run(tc.name, func(t *testing.T) {
			identity := &testIdentity{actors: []identityaccess.VerifiedActor{tc.actor, tc.actor}}
			store := &projectionStore{page: tc.page}
			request := httptest.NewRequest(http.MethodGet, InboxPath+tc.query, nil)
			request.Header.Set("Authorization", "Bearer "+testfixture.Bearer("valid"))
			w := httptest.NewRecorder()
			NewHandler(identity, store).ServeHTTP(w, request)
			if w.Code != tc.status || store.calls != 1 || identity.calls != 2 {
				t.Fatalf("status=%d want=%d store=%d identity=%d body=%s", w.Code, tc.status, store.calls, identity.calls, w.Body.String())
			}
			if tc.status == 503 && w.Body.String() != "{\"error\":\"OWNER_UNAVAILABLE\"}\n" {
				t.Fatalf("invalid projection escaped: %s", w.Body.String())
			}
		})
	}
}
