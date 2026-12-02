package notifications

import (
	"context"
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
	actor, id string
	calls     int
	err       error
}

func (s *testStore) List(_ context.Context, a, id string) (Page, error) {
	s.calls++
	s.actor, s.id = a, id
	return Page{ActorID: a, Items: []Item{}}, s.err
}
func (s *testStore) MarkRead(_ context.Context, a, id string) (Receipt, error) {
	s.calls++
	s.actor, s.id = a, id
	return Receipt{ActorID: a, ID: id, Read: true}, s.err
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
		{"ack", "POST", InboxPath + "/captain-standing-2/read", "", "Bearer " + testfixture.Bearer("valid"), []identityaccess.VerifiedActor{a, a}, nil, 200, 1, "\"read\":true"},
		{"noncanonical token", "GET", InboxPath, "", "Bearer " + strings.Repeat("A", 42) + "B", []identityaccess.VerifiedActor{a, a}, nil, 401, 0, "UNAUTHORIZED"},
		{"no bearer", "GET", InboxPath, "", "", nil, nil, 401, 0, "UNAUTHORIZED"},
		{"operator", "GET", InboxPath, "", "Bearer " + testfixture.Bearer("valid"), []identityaccess.VerifiedActor{operator}, nil, 403, 0, "FORBIDDEN"},
		{"changed actor", "GET", InboxPath, "", "Bearer " + testfixture.Bearer("valid"), []identityaccess.VerifiedActor{a, b}, nil, 403, 1, "FORBIDDEN"},
		{"expired read", "GET", InboxPath, "", "Bearer " + testfixture.Bearer("valid"), []identityaccess.VerifiedActor{a}, nil, 401, 1, "UNAUTHORIZED"},
		{"unknown ack", "POST", InboxPath + "/captain-standing-2/read", "", "Bearer " + testfixture.Bearer("valid"), []identityaccess.VerifiedActor{a}, nil, 503, 1, "OPERATION_RESULT_UNKNOWN"},
		{"foreign ack", "POST", InboxPath + "/captain-standing-2/read", "", "Bearer " + testfixture.Bearer("valid"), []identityaccess.VerifiedActor{a, a}, ErrNotFound, 404, 1, "NOT_FOUND"},
		{"foreign cursor", "GET", InboxPath + "?after=captain-standing-2", "", "Bearer " + testfixture.Bearer("valid"), []identityaccess.VerifiedActor{a, a}, ErrInvalid, 400, 1, "INVALID_REQUEST"},
		{"query empty", "GET", InboxPath + "?", "", "Bearer " + testfixture.Bearer("valid"), nil, nil, 400, 0, "INVALID_REQUEST"},
		{"actor selector", "GET", InboxPath + "?actorId=recipient-b", "", "Bearer " + testfixture.Bearer("valid"), nil, nil, 400, 0, "INVALID_REQUEST"},
		{"duplicate", "GET", InboxPath + "?after=captain-standing-2&after=captain-standing-3", "", "Bearer " + testfixture.Bearer("valid"), nil, nil, 400, 0, "INVALID_REQUEST"},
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
