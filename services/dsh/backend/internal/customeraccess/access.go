package customeraccess

import (
	"context"
	"database/sql"
	"errors"
	"net/http"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/ownerschema"
)

type Identity interface {
	ResolveCurrentSession(context.Context, string) (identityaccess.VerifiedActor, error)
}

// Scope owns current Customer authority and the isolated database boundary.
// Business facts and writes belong to the respective domain packages.
type Scope struct {
	db       *sql.DB
	schema   string
	identity Identity
}

func New(db *sql.DB, schema string, identity Identity) (*Scope, error) {
	if db == nil || identity == nil || !ownerschema.Isolated(schema) {
		return nil, errors.New("Customer access requires isolated DSH owner and Identity")
	}
	return &Scope{db: db, schema: schema, identity: identity}, nil
}

// Actor admits one current Identity observation in the lifetime of the
// caller's request. Native sessions and operation-bound browser grants
// are distinct credentials, not fallback authentication mechanisms.
func (h *Scope) Actor(ctx context.Context, token string) (string, int) {
	if token == "" {
		return "", http.StatusUnauthorized
	}
	if ctx.Err() != nil {
		return "", http.StatusServiceUnavailable
	}
	var subject identityaccess.VerifiedActor
	var err error
	if grant, ok := ctx.Value(browserCustomerContext{}).(browserCustomerCredential); ok {
		if grant.token != token || grant.operation == "" {
			return "", http.StatusUnauthorized
		}
		owner, ok := h.identity.(browserCustomerResolver)
		if !ok {
			return "", http.StatusServiceUnavailable
		}
		subject, err = owner.ResolveBrowserOwnerGrant(ctx, token, grant.operation)
	} else {
		subject, err = h.identity.ResolveCurrentSession(ctx, token)
	}
	// The response from Identity is usable only while the original
	// observation is live, even if an injected resolver ignores cancellation.
	if ctx.Err() != nil {
		return "", http.StatusServiceUnavailable
	}
	return customerActor(subject, err)
}

func customerActor(subject identityaccess.VerifiedActor, err error) (string, int) {
	switch {
	case errors.Is(err, identityaccess.ErrIdentityUnavailable):
		return "", http.StatusServiceUnavailable
	case err != nil:
		return "", http.StatusUnauthorized
	case subject.Role != identityaccess.CustomerRole:
		return "", http.StatusForbidden
	case !identityaccess.ValidActorID(subject.Subject):
		return "", http.StatusUnauthorized
	default:
		return subject.Subject, http.StatusOK
	}
}
func (h *Scope) StillCurrent(ctx context.Context, token, actor string) int {
	current, status := h.Actor(ctx, token)
	if status != http.StatusOK {
		return status
	}
	if current != actor {
		return http.StatusUnauthorized
	}
	return http.StatusOK
}

// Owner-derived rejections disclose private resource and command state too.
// Release them only to the same current Customer, never to a revoked or
// switched session. A rejected operation has not attempted a commit.
func (h *Scope) RejectDecision(w http.ResponseWriter, ctx context.Context, token, actor string, status int, code string) {
	if current := h.StillCurrent(ctx, token, actor); current != http.StatusOK {
		jsonwire.WriteJSON(w, current, map[string]string{"error": "UNAUTHORIZED_OR_OWNER_UNAVAILABLE"}, jsonwire.PlainErrorResponse)
		return
	}
	jsonwire.WriteJSON(w, status, map[string]string{"error": code}, jsonwire.PlainErrorResponse)
}

// CompleteWrite is the common private mutation completion boundary. Before
// attempting commit, a withdrawn or unavailable actor prevents the write.
// After an attempted commit, neither a lost acknowledgement nor withdrawn
// authority is proof of rollback. The caller must reconcile at its owner.
// The caller retains the transaction, rollback and domain receipt ownership.
func (h *Scope) CompleteWrite(ctx context.Context, token, actor string, commit func() error) (status int, code string) {
	if status = h.StillCurrent(ctx, token, actor); status != http.StatusOK {
		return status, "UNAUTHORIZED_OR_OWNER_UNAVAILABLE"
	}
	if commit() != nil || h.StillCurrent(ctx, token, actor) != http.StatusOK {
		return http.StatusServiceUnavailable, "OPERATION_RESULT_UNKNOWN"
	}
	return http.StatusOK, ""
}

func (h *Scope) Begin(ctx context.Context, write bool) (*sql.Tx, error) {
	level := sql.LevelReadCommitted
	if !write {
		level = sql.LevelRepeatableRead
	}
	return h.BeginAt(ctx, write, level)
}

func (h *Scope) BeginAt(ctx context.Context, write bool, level sql.IsolationLevel) (*sql.Tx, error) {
	tx, err := h.db.BeginTx(ctx, &sql.TxOptions{Isolation: level, ReadOnly: !write})
	if err != nil {
		return nil, err
	}
	// A test schema name and a process toggle do not prove database isolation.
	// Never run Customer draft reads/writes against a protected or donor DB.
	if err = ownerschema.VerifyCheckoutTransaction(ctx, tx); err != nil {
		_ = tx.Rollback()
		return nil, errors.New("Customer access requires an isolated DSH database and role")
	}
	if err = ownerschema.BindTransaction(ctx, tx, h.schema); err != nil {
		_ = tx.Rollback()
		return nil, err
	}
	return tx, nil
}
