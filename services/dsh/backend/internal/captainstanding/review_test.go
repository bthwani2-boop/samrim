package captainstanding

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/testfixture"
)

type reviewRepository struct {
	fakeStandingRepository
	items []Standing
	reads int
}

func (r *reviewRepository) List(_ context.Context, status Status, after string, limit int) ([]Standing, error) {
	r.reads++
	var result []Standing
	for _, item := range r.items {
		if item.Status == status && item.ActorID > after {
			result = append(result, item)
		}
	}
	if len(result) > limit {
		result = result[:limit]
	}
	return result, nil
}
func reviewRequest(handler http.Handler, path, token string) *httptest.ResponseRecorder {
	req := httptest.NewRequest("GET", path, nil)
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+testfixture.Bearer(token))
	}
	req.Header.Set("X-Actor-ID", "forged-operator")
	req.Header.Set("X-Role", "operator")
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, req)
	return w
}
func TestOperatorCaptainReviewQueueAndCurrentDetail(t *testing.T) {
	repo := &reviewRepository{items: []Standing{{ActorID: "applicant-a", Status: Pending, Version: 1}, {ActorID: "applicant-b", Status: Pending, Version: 1}}}
	repo.standing = repo.items[0]
	id := &fakeIdentity{actor: identityaccess.VerifiedActor{Subject: "reviewer", Role: identityaccess.OperatorRole}, allow: true}
	h := NewHTTPHandler(NewService(id, repo))
	first := reviewRequest(h, "/v1/operators/captains?limit=1", "current-operator")
	if first.Code != 200 {
		t.Fatalf("queue unavailable: %d %s", first.Code, first.Body.String())
	}
	var page struct {
		Items []Standing `json:"items"`
		Next  string     `json:"nextCursor"`
	}
	if json.Unmarshal(first.Body.Bytes(), &page) != nil || len(page.Items) != 1 || page.Items[0].ActorID != "applicant-a" || page.Next == "" {
		t.Fatalf("invalid queue page: %s", first.Body.String())
	}
	if first.Header().Get("Cache-Control") != "no-store" {
		t.Fatal("private queue cached")
	}
	next := reviewRequest(h, "/v1/operators/captains?limit=1&cursor="+page.Next, "current-operator")
	if next.Code != 200 || !strings.Contains(next.Body.String(), "applicant-b") || strings.Contains(next.Body.String(), "nextCursor") {
		t.Fatalf("keyset page: %d %s", next.Code, next.Body.String())
	}
	detail := reviewRequest(h, "/v1/operators/captains/applicant-a/standing", "current-operator")
	var got map[string]any
	if detail.Code != 200 || json.Unmarshal(detail.Body.Bytes(), &got) != nil || len(got) != 3 || got["status"] != "PENDING" {
		t.Fatalf("private detail shape: %d %s", detail.Code, detail.Body.String())
	}
	if id.permissions != 6 || repo.changes != 0 {
		t.Fatalf("reviews bypassed authorization or wrote data: permissions=%d changes=%d", id.permissions, repo.changes)
	}
}
func TestOperatorCaptainReviewRejectsUntrustedQueries(t *testing.T) {
	repo := &reviewRepository{}
	h := NewHTTPHandler(NewService(&fakeIdentity{actor: identityaccess.VerifiedActor{Subject: "reviewer", Role: identityaccess.OperatorRole}, allow: true}, repo))
	crossStatus := base64.RawURLEncoding.EncodeToString([]byte("APPROVED\napplicant-a"))
	for _, query := range []string{"status=PENDING&status=APPROVED", "status=unknown", "limit=0", "limit=51", "limit=01", "limit=1.0", "limit=%FF", "limit=1&limit=2", "actorId=forged", "cursor=", "cursor=not-base64!", "cursor=" + crossStatus, "status=%FF", "status=%D8%A3%D9%87%D9%84%D8%A7", "cursor=" + strings.Repeat("a", 513)} {
		w := reviewRequest(h, "/v1/operators/captains?"+query, "operator")
		if w.Code != 400 {
			t.Errorf("unsafe query %q: status=%d body=%s", query, w.Code, w.Body.String())
		}
	}
	if repo.reads != 0 || repo.changes != 0 {
		t.Fatal("invalid query reached data owner")
	}
}
func TestOperatorCaptainReviewRequiresCurrentOperationsPermission(t *testing.T) {
	for _, role := range []string{"customer", "merchant", "captain", "operator"} {
		id := &fakeIdentity{actor: identityaccess.VerifiedActor{Subject: "actor", Role: identityaccess.ActorRole(strings.ToUpper(role))}}
		repo := &reviewRepository{}
		h := NewHTTPHandler(NewService(id, repo))
		for _, path := range []string{"/v1/operators/captains", "/v1/operators/captains/applicant/standing"} {
			if w := reviewRequest(h, path, "token"); w.Code != 403 {
				t.Errorf("role=%s status=%d", role, w.Code)
			}
			if w := reviewRequest(h, path, ""); w.Code != 401 {
				t.Errorf("noauth status=%d", w.Code)
			}
		}
		if repo.reads != 0 {
			t.Fatal("unauthorized review reached repository")
		}
	}
	id := &fakeIdentity{actor: identityaccess.VerifiedActor{Subject: "reviewer", Role: identityaccess.OperatorRole}, allow: true, err: identityaccess.ErrUnauthorized}
	h := NewHTTPHandler(NewService(id, &reviewRepository{}))
	if w := reviewRequest(h, "/v1/operators/captains", "revoked"); w.Code != 401 {
		t.Fatalf("revoked session: %d", w.Code)
	}
}

func TestOperatorCaptainReviewUnicodeDetailAndInactiveStates(t *testing.T) {
	repo := &reviewRepository{}
	id := &fakeIdentity{actor: identityaccess.VerifiedActor{Subject: "reviewer", Role: identityaccess.OperatorRole}, allow: true}
	h := NewHTTPHandler(NewService(id, repo))
	for _, status := range []Status{Pending, Approved, Suspended, Revoked} {
		repo.standing = Standing{ActorID: "كابتن-اختبار", Status: status, Version: 3}
		w := reviewRequest(h, "/v1/operators/captains/كابتن-اختبار/standing", "operator")
		if w.Code != 200 || !strings.Contains(w.Body.String(), string(status)) {
			t.Fatalf("Unicode detail/status lost: %d %s", w.Code, w.Body.String())
		}
	}
	repo.err = ErrNotEligible
	if w := reviewRequest(h, "/v1/operators/captains/missing/standing", "operator"); w.Code != 404 {
		t.Fatalf("missing detail status=%d", w.Code)
	}
	for _, actor := range []string{"%FF", "%00", "%5C", ".", ".."} {
		if w := reviewRequest(h, "/v1/operators/captains/"+actor+"/standing", "operator"); w.Code != 404 {
			t.Fatalf("malformed actor %s accepted status=%d", actor, w.Code)
		}
	}
}

type uncheckedReviewRepository struct {
	fakeStandingRepository
	items []Standing
}

func (r *uncheckedReviewRepository) List(context.Context, Status, string, int) ([]Standing, error) {
	return r.items, nil
}

func TestOperatorCaptainReviewRejectsNonAdvancingOwnerPage(t *testing.T) {
	id := &fakeIdentity{actor: identityaccess.VerifiedActor{Subject: "reviewer", Role: identityaccess.OperatorRole}, allow: true}
	cursor := base64.RawURLEncoding.EncodeToString([]byte("PENDING\napplicant-b"))
	row := func(actor string) Standing { return Standing{ActorID: actor, Status: Pending, Version: 1} }
	for _, tc := range []struct {
		name  string
		items []Standing
	}{
		{"cursor equality", []Standing{row("applicant-b")}},
		{"before cursor", []Standing{row("applicant-a")}},
		{"out of order", []Standing{row("applicant-d"), row("applicant-c")}},
		{"duplicate", []Standing{row("applicant-c"), row("applicant-c")}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := NewHTTPHandler(NewService(id, &uncheckedReviewRepository{items: tc.items}))
			if w := reviewRequest(h, "/v1/operators/captains?limit=1&cursor="+cursor, "operator"); w.Code != 503 {
				t.Fatalf("invalid owner page admitted: %d %s", w.Code, w.Body.String())
			}
		})
	}
}

func TestOperatorCaptainReviewCanonicalCursorAndUnicodeOrder(t *testing.T) {
	id := &fakeIdentity{actor: identityaccess.VerifiedActor{Subject: "reviewer", Role: identityaccess.OperatorRole}, allow: true}
	items := []Standing{
		{ActorID: "a", Status: Pending, Version: 1},
		{ActorID: "aa", Status: Pending, Version: 1},
		{ActorID: "\ue000", Status: Pending, Version: 1},
		{ActorID: "\U0001f600", Status: Pending, Version: 1},
	}
	svc := NewService(id, &reviewRepository{items: items})
	first, err := svc.listForOperator(context.Background(), "operator", Pending, 2, "", "")
	if err != nil || len(first.Items) != 2 || first.Items[1] != items[1] || first.NextCursor == "" {
		t.Fatalf("first page: %+v %v", first, err)
	}
	second, err := svc.listForOperator(context.Background(), "operator", Pending, 2, first.NextCursor, "")
	if err != nil || len(second.Items) != 2 || second.Items[0] != items[2] || second.Items[1] != items[3] || second.NextCursor != "" {
		t.Fatalf("second page: %+v %v", second, err)
	}
	for _, malformed := range []string{first.NextCursor + "\n", first.NextCursor + "\r", first.NextCursor + "="} {
		if _, err := reviewAfter(Pending, malformed); err != ErrInvalidChange {
			t.Fatalf("noncanonical cursor admitted: %q %v", malformed, err)
		}
	}
}
