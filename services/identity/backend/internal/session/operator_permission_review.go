package session

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"time"
)

type OperatorPermissionRevision struct {
	Permission string `json:"permission"`
	State      string `json:"state"`
	Version    int64  `json:"version"`
}

type OperatorPermissionReview struct {
	TargetActorID string                       `json:"targetActorId"`
	Permissions   []OperatorPermissionRevision `json:"permissions"`
}

// ReviewOperatorPermissions gives the current original Operator a consistent
// read of an active Operator's scope revisions, including their own.
func (r *PostgresReader) ReviewOperatorPermissions(
	ctx context.Context, authorization, target string, allowOtherOperators bool,
) (OperatorPermissionReview, error) {
	return r.reviewOperatorPermissions(ctx, operatorPermissionAuthority{nativeAuthorization: authorization}, target, allowOtherOperators)
}

func (r *PostgresReader) reviewOperatorPermissions(ctx context.Context, authority operatorPermissionAuthority, target string, allowOtherOperators bool) (OperatorPermissionReview, error) {
	if !operatorAdminID.MatchString(target) {
		return OperatorPermissionReview{}, ErrOperatorAdminInvalid
	}
	digest, err := authority.accessDigest()
	if err != nil {
		return OperatorPermissionReview{}, err
	}
	tx, err := r.beginRead(ctx)
	if err != nil {
		return OperatorPermissionReview{}, err
	}
	defer tx.Rollback()

	principal, err := authority.lookup(ctx, tx, digest)
	if err != nil {
		return OperatorPermissionReview{}, err
	}
	if principal.Role != "operator" {
		return OperatorPermissionReview{}, ErrOperatorAdminForbidden
	}
	original, err := readOriginalOperatorMarker(ctx, tx, principal.ActorID)
	if err != nil {
		return OperatorPermissionReview{}, err
	}
	if !original || (!allowOtherOperators && principal.ActorID != target) {
		return OperatorPermissionReview{}, ErrOperatorAdminForbidden
	}

	var active bool
	err = tx.QueryRowContext(ctx, `SELECT EXISTS (
        SELECT 1 FROM actors a JOIN actor_roles ar ON ar.actor_id=a.id
        WHERE a.id=$1 AND a.status='ACTIVE' AND ar.role='operator' AND ar.status='ACTIVE')`,
		target).Scan(&active)
	if err != nil {
		return OperatorPermissionReview{}, err
	}
	if !active {
		return OperatorPermissionReview{}, ErrOperatorAdminTargetNotFound
	}

	permissions, err := readOperatorPermissionRevisions(ctx, tx, target)
	if err != nil {
		return OperatorPermissionReview{}, err
	}
	if err := tx.Commit(); err != nil {
		return OperatorPermissionReview{}, err
	}
	return OperatorPermissionReview{TargetActorID: target, Permissions: permissions}, nil
}

func readOriginalOperatorMarker(ctx context.Context, tx *sql.Tx, actorID string) (bool, error) {
	var original bool
	err := tx.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM operator_bootstrap WHERE singleton AND actor_id=$1)", actorID).Scan(&original)
	return original, err
}

func readOperatorPermissionRevisions(ctx context.Context, tx *sql.Tx, target string) ([]OperatorPermissionRevision, error) {
	rows, err := tx.QueryContext(ctx, `SELECT permission,state,version
        FROM operator_permissions WHERE actor_id=$1 ORDER BY permission`, target)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := []OperatorPermissionRevision{}
	for rows.Next() {
		var entry OperatorPermissionRevision
		if err := rows.Scan(&entry.Permission, &entry.State, &entry.Version); err != nil {
			return nil, err
		}
		if !isOperatorPermission(entry.Permission) ||
			!validOperatorPermissionRevision(entry.State, entry.Version) {
			return nil, errors.New("unexpected Operator permission revision")
		}
		result = append(result, entry)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return result, nil
}

type browserOperatorAccess struct {
	Session          Principal `json:"session"`
	FamilyID         string    `json:"familyId"`
	Grants           []string  `json:"grants"`
	OriginalOperator bool      `json:"originalOperator"`
}

// Presentation only. Receiving owners still authorize each operation.
func (r *PostgresReader) readBrowserOperatorAccess(ctx context.Context, scope browserSessionScope, credentials browserSessionCredentials, expected *SessionContext, expectedFamily string) (browserOperatorAccess, error) {
	if scope.role != "operator" || expected == nil || expected.Role != scope.role || expectedFamily == "" {
		return browserOperatorAccess{}, ErrForbidden
	}
	if credentials.access == nil {
		return browserOperatorAccess{}, ErrUnauthorized
	}
	tx, err := r.beginRead(ctx)
	if err != nil {
		return browserOperatorAccess{}, err
	}
	defer tx.Rollback()
	p, family, err := lookupBrowserSession(ctx, tx, scope, credentials)
	if err != nil {
		return browserOperatorAccess{}, err
	}
	if p.ActorID != expected.ActorID || family != expectedFamily {
		return browserOperatorAccess{}, ErrPersistentContextChanged
	}
	result := browserOperatorAccess{Session: p, FamilyID: family, Grants: []string{}}
	result.OriginalOperator, err = readOriginalOperatorMarker(ctx, tx, p.ActorID)
	if err != nil {
		return browserOperatorAccess{}, err
	}
	revisions, err := readOperatorPermissionRevisions(ctx, tx, p.ActorID)
	if err != nil {
		return browserOperatorAccess{}, err
	}
	for _, revision := range revisions {
		if revision.State == "ACTIVE" {
			result.Grants = append(result.Grants, revision.Permission)
		}
	}
	if err := tx.Commit(); err != nil {
		return browserOperatorAccess{}, err
	}
	if !validPrincipal(p) {
		return browserOperatorAccess{}, ErrUnauthorized
	}
	return result, nil
}

func NewOperatorPermissionReviewHandler(owner *PostgresReader, allowOtherOperators bool) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !admitNativeTransport(w, r) {
			return
		}
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", "GET")
			respond(w, http.StatusMethodNotAllowed, map[string]string{"error": "METHOD_NOT_ALLOWED"})
			return
		}
		if !admitEmptyRequest(r) {
			respond(w, http.StatusBadRequest, map[string]string{"error": "INVALID_REQUEST"})
			return
		}
		authorization, _, admitted := admitAuthorization(w, r.Header)
		if !admitted {
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
		defer cancel()
		result, err := owner.ReviewOperatorPermissions(ctx, authorization, r.PathValue("actorId"), allowOtherOperators)
		switch {
		case errors.Is(err, ErrOperatorAdminInvalid):
			respond(w, http.StatusBadRequest, map[string]string{"error": "INVALID_REQUEST"})
		case errors.Is(err, ErrUnauthorized):
			w.Header().Set("WWW-Authenticate", `Bearer realm="identity"`)
			respond(w, http.StatusUnauthorized, map[string]string{"error": "UNAUTHORIZED"})
		case errors.Is(err, ErrOperatorAdminForbidden):
			respond(w, http.StatusForbidden, map[string]string{"error": "FORBIDDEN"})
		case errors.Is(err, ErrOperatorAdminTargetNotFound):
			respond(w, http.StatusNotFound, map[string]string{"error": "NOT_FOUND"})
		case err != nil:
			respond(w, http.StatusServiceUnavailable, map[string]string{"error": "OWNER_UNAVAILABLE"})
		default:
			respond(w, http.StatusOK, result)
		}
	})
}
