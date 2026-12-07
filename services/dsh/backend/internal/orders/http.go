package orders

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/browseraccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/ownerschema"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/publicid"
)

const PreparationPath = "/v1/stores/{storeID}/orders/{orderID}/preparation"

type sessionResolver interface {
	ResolveCurrentSession(context.Context, string) (identityaccess.VerifiedActor, error)
}

type browserOrderResolver interface {
	ResolveBrowserOwnerGrant(context.Context, string, string) (identityaccess.VerifiedActor, error)
}

type operationsPermissionReader interface {
	RequireOperatorPermission(context.Context, string, string, string) error
}

type preparationView struct {
	OrderID         string          `json:"orderId"`
	StoreID         string          `json:"storeId"`
	FulfillmentMode FulfillmentMode `json:"fulfillmentMode"`
	Stage           Stage           `json:"stage"`
	Version         int64           `json:"version"`
}

type orderReadKind uint8

const (
	preparationRead orderReadKind = iota
	customerDirectoryRead
	merchantDirectoryRead
	stageTargetRead
	stageTargetWrite
)

func prepareOrderRead(w http.ResponseWriter, r *http.Request) bool {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Type", "application/json")
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", http.MethodGet)
		orderReadFailure(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED")
		return false
	}
	if r.URL.RawPath != "" || !jsonwire.ReadEmpty(r) {
		orderReadFailure(w, http.StatusBadRequest, "INVALID_REQUEST")
		return false
	}
	return true
}

func orderReadFailure(w http.ResponseWriter, status int, code string) {
	if status == http.StatusUnauthorized {
		w.Header().Set("WWW-Authenticate", `Bearer realm="dsh"`)
	}
	jsonwire.WriteJSON(w, status, map[string]string{"error": code}, jsonwire.PlainErrorResponse)
}

func admitOrderIdentityResult(ctx context.Context, w http.ResponseWriter, err error) bool {
	switch {
	case ctx.Err() != nil:
		orderReadFailure(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
	case errors.Is(err, identityaccess.ErrUnauthorized):
		orderReadFailure(w, http.StatusUnauthorized, "UNAUTHORIZED")
	case errors.Is(err, identityaccess.ErrForbidden):
		orderReadFailure(w, http.StatusForbidden, "FORBIDDEN")
	case err != nil:
		orderReadFailure(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
	default:
		return true
	}
	return false
}

// The matched order route selects the only acceptable browser grant purpose.
// Native credentials keep their original role and permission semantics.
type orderReadCredential struct {
	token, operation string
}

func orderCredential(r *http.Request, kind orderReadKind) (orderReadCredential, bool) {
	if token, ok := identityaccess.Bearer(r.Header); ok {
		return orderReadCredential{token: token}, true
	}
	token, ok := identityaccess.BrowserOwnerGrant(r.Header)
	if !ok {
		return orderReadCredential{}, false
	}
	switch kind {
	case customerDirectoryRead:
		return orderReadCredential{token, "listCurrentCustomerOrders"}, true
	case preparationRead:
		return orderReadCredential{token, "readOrderPreparation"}, true
	case stageTargetRead:
		return orderReadCredential{token, "readOrderStageTarget"}, true
	case stageTargetWrite:
		return orderReadCredential{token, "approveOrderStageTarget"}, true
	default:
		return orderReadCredential{}, false
	}
}

func verifyOrderViewer(ctx context.Context, w http.ResponseWriter, identity sessionResolver, credential orderReadCredential, kind orderReadKind) (identityaccess.VerifiedActor, bool) {
	var actor identityaccess.VerifiedActor
	var err error
	if credential.operation == "" {
		actor, err = identity.ResolveCurrentSession(ctx, credential.token)
	} else if resolver, ok := identity.(browserOrderResolver); ok {
		actor, err = resolver.ResolveBrowserOwnerGrant(ctx, credential.token, credential.operation)
		if err == nil {
			allowed := (kind == customerDirectoryRead && actor.Role == identityaccess.CustomerRole) ||
				(kind == preparationRead && (actor.Role == identityaccess.CustomerRole || actor.Role == identityaccess.OperatorRole)) ||
				((kind == stageTargetRead || kind == stageTargetWrite) && actor.Role == identityaccess.OperatorRole)
			if !allowed {
				err = identityaccess.ErrForbidden
			}
		}
	} else {
		err = identityaccess.ErrIdentityUnavailable
	}
	if err == nil && !identityaccess.ValidActorID(actor.Subject) {
		err = identityaccess.ErrIdentityUnavailable
	}
	if !admitOrderIdentityResult(ctx, w, err) {
		return identityaccess.VerifiedActor{}, false
	}
	if kind == stageTargetRead || kind == stageTargetWrite {
		if actor.Role != identityaccess.OperatorRole {
			orderReadFailure(w, http.StatusForbidden, "FORBIDDEN")
			return identityaccess.VerifiedActor{}, false
		}
		operation := "readOrderStageTarget"
		if kind == stageTargetWrite {
			operation = "approveOrderStageTarget"
		}
		permissions := identityaccess.OperatorPermissionsForOperation(operation)
		if len(permissions) == 0 {
			orderReadFailure(w, http.StatusForbidden, "FORBIDDEN")
			return identityaccess.VerifiedActor{}, false
		}
		if credential.operation == operation {
			return actor, true
		}
		if credential.operation != "" {
			orderReadFailure(w, http.StatusForbidden, "FORBIDDEN")
			return identityaccess.VerifiedActor{}, false
		}
		if !admitOrderIdentityResult(ctx, w, identityaccess.RequireOperatorPermissions(ctx, identity, credential.token, actor.Subject, permissions)) {
			return identityaccess.VerifiedActor{}, false
		}
		return actor, true
	}
	switch actor.Role {
	case identityaccess.CustomerRole, identityaccess.MerchantRole:
		return actor, true
	case identityaccess.OperatorRole:
		if kind == preparationRead {
			// The matched preparation grant already proves the current Operations
			// permission at Identity. Native bearers still require the explicit read.
			if credential.operation == "readOrderPreparation" {
				return actor, true
			}
			permissions, ok := identity.(operationsPermissionReader)
			if !ok {
				orderReadFailure(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
				return identityaccess.VerifiedActor{}, false
			}
			return actor, admitOrderIdentityResult(ctx, w, permissions.RequireOperatorPermission(ctx, credential.token, actor.Subject, "operations"))
		}
	}
	orderReadFailure(w, http.StatusForbidden, "FORBIDDEN")
	return identityaccess.VerifiedActor{}, false
}

func readPreparation(ctx context.Context, db *sql.DB, schema, storeID, orderID string, actor identityaccess.VerifiedActor) (preparationView, error) {
	tx, err := db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelRepeatableRead, ReadOnly: true})
	if err != nil {
		return preparationView{}, err
	}
	defer tx.Rollback()
	// Operator admission, including the live scope, has already been verified
	// by this transport. The exported persistence reader keeps its own limit.
	progress, err := readPreparationProgress(ctx, tx, schema, orderID, storeID, actor, actor.Role == identityaccess.OperatorRole)
	if err != nil {
		return preparationView{}, err
	}
	return preparationView{orderID, storeID, progress.Mode, progress.Stage, progress.Version}, tx.Commit()
}

// All order reads share admission, request lifetime and publication
// authority. The selectors and owner snapshots remain specific to each read.
func newOrderReadHandler(db *sql.DB, schema string, identity sessionResolver, kind orderReadKind) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !prepareOrderRead(w, r) {
			return
		}
		storeID, orderID := r.PathValue("storeID"), r.PathValue("orderID")
		if kind == stageTargetRead && !browseraccess.NativeOrAdmitted(r) {
			orderReadFailure(w, http.StatusForbidden, "FORBIDDEN")
			return
		}
		after := ""
		mode, stage := FulfillmentMode(r.PathValue("mode")), Stage(r.PathValue("stage"))
		var targetVersion int64
		var role identityaccess.ActorRole
		valid := false
		switch kind {
		case preparationRead:
			valid = r.URL.RawQuery == "" && publicid.Valid(storeID) && orderIDRule.MatchString(orderID)
		case stageTargetRead:
			role = identityaccess.OperatorRole
			var raw string
			raw, valid = jsonwire.SingleSelector(r.URL.RawQuery, "version", true)
			valid = valid && validTargetScope(mode, stage)
			if raw != "" {
				var err error
				targetVersion, err = strconv.ParseInt(raw, 10, 64)
				valid = valid && err == nil && jsonwire.ValidVersion(targetVersion) &&
					r.URL.RawQuery == "version="+strconv.FormatInt(targetVersion, 10)
			}
		case customerDirectoryRead, merchantDirectoryRead:
			role = identityaccess.CustomerRole
			valid = storeID == ""
			if kind == merchantDirectoryRead {
				role = identityaccess.MerchantRole
				valid = publicid.Valid(storeID)
			}
			if r.URL.RawQuery != "" {
				value, ok := strings.CutPrefix(r.URL.RawQuery, "after=")
				valid = valid && ok && orderIDRule.MatchString(value)
				after = value
			}
		}
		if !valid {
			orderReadFailure(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		credential, ok := orderCredential(r, kind)
		if !ok {
			orderReadFailure(w, http.StatusUnauthorized, "UNAUTHORIZED")
			return
		}
		if db == nil || identity == nil || !ownerschema.Isolated(schema) {
			orderReadFailure(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 4*time.Second)
		defer cancel()
		actor, ok := verifyOrderViewer(ctx, w, identity, credential, kind)
		if !ok {
			return
		}
		if role != "" && actor.Role != role {
			orderReadFailure(w, http.StatusForbidden, "FORBIDDEN")
			return
		}
		read := func() (any, error) {
			if kind == preparationRead {
				return readPreparation(ctx, db, schema, storeID, orderID, actor)
			}
			if kind == stageTargetRead {
				return readStageTarget(ctx, db, schema, mode, stage, targetVersion)
			}
			return readDirectory(ctx, db, schema, actor, storeID, after)
		}
		value, err := read()
		if err != nil && !errors.Is(err, ErrOrderScope) {
			orderReadFailure(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
			return
		}
		current, ok := verifyOrderViewer(ctx, w, identity, credential, kind)
		if !ok {
			return
		}
		if current != actor {
			orderReadFailure(w, http.StatusUnauthorized, "UNAUTHORIZED")
			return
		}
		// Purchaser identity is immutable. Store ownership may change while
		// Identity is reverified; take a new Merchant-scoped owner snapshot.
		if err == nil && actor.Role == identityaccess.MerchantRole {
			value, err = read()
		}
		if errors.Is(err, ErrOrderScope) {
			orderReadFailure(w, http.StatusNotFound, "NOT_FOUND")
			return
		}
		if err != nil || ctx.Err() != nil {
			orderReadFailure(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
			return
		}
		jsonwire.WriteJSON(w, http.StatusOK, value, jsonwire.PlainErrorResponse)
	})
}

func NewPreparationHandler(db *sql.DB, schema string, identity sessionResolver) http.Handler {
	return newOrderReadHandler(db, schema, identity, preparationRead)
}

func NewCustomerDirectoryHandler(db *sql.DB, schema string, identity sessionResolver) http.Handler {
	return newOrderReadHandler(db, schema, identity, customerDirectoryRead)
}

func NewMerchantDirectoryHandler(db *sql.DB, schema string, identity sessionResolver) http.Handler {
	return newOrderReadHandler(db, schema, identity, merchantDirectoryRead)
}

func NewStageTargetHandler(db *sql.DB, schema string, identity sessionResolver) http.Handler {
	return newOrderReadHandler(db, schema, identity, stageTargetRead)
}
