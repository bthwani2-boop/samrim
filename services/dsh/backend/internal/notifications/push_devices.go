package notifications

import (
	"context"
	"database/sql"
	"encoding/json/v2"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
)

const (
	PushDevicesPath           = "/v1/actors/me/push-devices"
	pushDeviceMaxBodySize     = 2048
	revokeOtherPushBindingSQL = `UPDATE %s.actor_push_devices SET revoked_at=transaction_timestamp()
		WHERE provider=$1 AND push_token=$2 AND revoked_at IS NULL AND (actor_id<>$3 OR actor_role<>$4 OR device_id<>$5)`
	upsertPushBindingSQL = `INSERT INTO %s.actor_push_devices (actor_id, actor_role, device_id, platform, provider, push_token, registered_at, revoked_at)
		VALUES ($1, $2, $3, $4, $5, $6, transaction_timestamp(), NULL)
		ON CONFLICT (actor_id, actor_role, device_id) DO UPDATE
		SET platform=EXCLUDED.platform, provider=EXCLUDED.provider, push_token=EXCLUDED.push_token,
		    registered_at=transaction_timestamp(), revoked_at=NULL`
	revokePushBindingSQL = `UPDATE %s.actor_push_devices SET revoked_at=transaction_timestamp()
		WHERE actor_id=$1 AND actor_role=$2 AND device_id=$3 AND revoked_at IS NULL`
	listActivePushDevicesSQL = `SELECT device_id, platform, provider, push_token
		FROM %s.actor_push_devices
		WHERE actor_id=$1 AND actor_role=$2 AND revoked_at IS NULL
		ORDER BY registered_at DESC, device_id ASC
		LIMIT 50`
	revokeStalePushTokenSQL = `UPDATE %s.actor_push_devices SET revoked_at=transaction_timestamp()
		WHERE actor_id=$1 AND actor_role=$2 AND device_id=$3 AND provider=$4 AND push_token=$5 AND revoked_at IS NULL`
)

var pushDeviceIDPattern = regexp.MustCompile(`^[A-Za-z0-9._-]{8,128}$`)

// VerifyPushDeviceStorage plans the same statements used to register, rotate,
// list and revoke a binding under the connected role, without executing a write.
func (r *Repository) VerifyPushDeviceStorage(ctx context.Context) error {
	for _, statement := range []string{
		revokeOtherPushBindingSQL,
		upsertPushBindingSQL,
		revokePushBindingSQL,
		listActivePushDevicesSQL,
		revokeStalePushTokenSQL,
	} {
		if _, err := r.db.ExecContext(ctx, "EXPLAIN (GENERIC_PLAN TRUE) "+fmt.Sprintf(statement, r.schema)); err != nil {
			return ErrUnavailable
		}
	}
	return nil
}

type ActivePushDevice struct {
	ActorID   string
	Role      string
	DeviceID  string
	Platform  string
	Provider  string
	PushToken string
}

type PushDeviceStore interface {
	RegisterPushDevice(ctx context.Context, actor identityaccess.VerifiedActor, input PushDeviceInput, verify func(context.Context) error) (PushDeviceReceipt, error)
	RevokePushDevice(ctx context.Context, actor identityaccess.VerifiedActor, deviceID string, verify func(context.Context) error) (PushDeviceRevocation, error)
}

type PushDeviceInput struct {
	DeviceID  string
	Platform  string
	Provider  string
	PushToken string
}

type PushDeviceReceipt struct {
	ActorID  string `json:"actorId"`
	Role     string `json:"role"`
	DeviceID string `json:"deviceId"`
	Platform string `json:"platform"`
	Provider string `json:"provider"`
	Active   bool   `json:"active"`
}

type PushDeviceRevocation struct {
	ActorID  string `json:"actorId"`
	Role     string `json:"role"`
	DeviceID string `json:"deviceId"`
	Active   bool   `json:"active"`
}

func validPushDeviceID(id string) bool {
	return pushDeviceIDPattern.MatchString(id)
}

func validPushToken(provider, token string) bool {
	if !utf8.ValidString(token) || strings.TrimSpace(token) != token || strings.ContainsFunc(token, unicode.IsControl) {
		return false
	}
	count := utf8.RuneCountInString(token)
	if count < 16 || count > 512 {
		return false
	}
	if provider == "expo" {
		return (strings.HasPrefix(token, "ExponentPushToken[") || strings.HasPrefix(token, "ExpoPushToken[")) && strings.HasSuffix(token, "]")
	}
	return provider == "fcm"
}

func validPushDeviceInput(in PushDeviceInput) bool {
	return validPushDeviceID(in.DeviceID) &&
		(in.Platform == "android" || in.Platform == "ios") &&
		(in.Provider == "expo" || in.Provider == "fcm") &&
		validPushToken(in.Provider, in.PushToken)
}

func pushActorRole(role identityaccess.ActorRole) (string, bool) {
	switch role {
	case identityaccess.CustomerRole:
		return "customer", true
	case identityaccess.MerchantRole:
		return "merchant", true
	case identityaccess.CaptainRole:
		return "captain", true
	default:
		return "", false
	}
}

func (r *Repository) RegisterPushDevice(ctx context.Context, actor identityaccess.VerifiedActor, input PushDeviceInput, verify func(context.Context) error) (PushDeviceReceipt, error) {
	role, ok := pushActorRole(actor.Role)
	if !ok || !identityaccess.ValidActorID(actor.Subject) || !validPushDeviceInput(input) {
		return PushDeviceReceipt{}, ErrInvalid
	}
	if r == nil || r.db == nil || verify == nil {
		return PushDeviceReceipt{}, ErrUnavailable
	}
	tx, err := r.db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
	if err != nil {
		return PushDeviceReceipt{}, ErrUnavailable
	}
	defer tx.Rollback()

	// Revoke any prior active binding of this push token to prevent cross-account delivery.
	if _, err := tx.ExecContext(ctx, fmt.Sprintf(revokeOtherPushBindingSQL, r.schema),
		input.Provider, input.PushToken, actor.Subject, role, input.DeviceID); err != nil {
		return PushDeviceReceipt{}, ErrUnavailable
	}
	if _, err := tx.ExecContext(ctx, fmt.Sprintf(upsertPushBindingSQL, r.schema),
		actor.Subject, role, input.DeviceID, input.Platform, input.Provider, input.PushToken); err != nil {
		return PushDeviceReceipt{}, ErrUnavailable
	}
	if err := verify(ctx); err != nil {
		return PushDeviceReceipt{}, err
	}
	if err := tx.Commit(); err != nil {
		return PushDeviceReceipt{}, ErrUnavailable
	}
	return PushDeviceReceipt{
		ActorID:  actor.Subject,
		Role:     role,
		DeviceID: input.DeviceID,
		Platform: input.Platform,
		Provider: input.Provider,
		Active:   true,
	}, nil
}

func (r *Repository) RevokePushDevice(ctx context.Context, actor identityaccess.VerifiedActor, deviceID string, verify func(context.Context) error) (PushDeviceRevocation, error) {
	role, ok := pushActorRole(actor.Role)
	if !ok || !identityaccess.ValidActorID(actor.Subject) || !validPushDeviceID(deviceID) {
		return PushDeviceRevocation{}, ErrInvalid
	}
	if r == nil || r.db == nil || verify == nil {
		return PushDeviceRevocation{}, ErrUnavailable
	}
	tx, err := r.db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
	if err != nil {
		return PushDeviceRevocation{}, ErrUnavailable
	}
	defer tx.Rollback()

	if _, err := tx.ExecContext(ctx, fmt.Sprintf(revokePushBindingSQL, r.schema),
		actor.Subject, role, deviceID); err != nil {
		return PushDeviceRevocation{}, ErrUnavailable
	}
	if err := verify(ctx); err != nil {
		return PushDeviceRevocation{}, err
	}
	if err := tx.Commit(); err != nil {
		return PushDeviceRevocation{}, ErrUnavailable
	}
	return PushDeviceRevocation{
		ActorID:  actor.Subject,
		Role:     role,
		DeviceID: deviceID,
		Active:   false,
	}, nil
}

type PushDeviceHandler struct {
	identity Identity
	store    PushDeviceStore
}

func NewPushDeviceHandler(identity Identity, store PushDeviceStore) *PushDeviceHandler {
	return &PushDeviceHandler{identity: identity, store: store}
}

func pushDeviceIDFromPath(path string) (string, bool) {
	prefix := PushDevicesPath + "/"
	if !strings.HasPrefix(path, prefix) {
		return "", false
	}
	id := strings.TrimPrefix(path, prefix)
	if strings.Contains(id, "/") || !validPushDeviceID(id) {
		return "", false
	}
	return id, true
}

func (h *PushDeviceHandler) AllowsMethod(r *http.Request, method string) bool {
	if h == nil || h.identity == nil || h.store == nil || r.URL.RawPath != "" {
		return false
	}
	_, ok := pushDeviceIDFromPath(r.URL.Path)
	return ok && (method == http.MethodPut || method == http.MethodDelete)
}

func (h *PushDeviceHandler) resolvePushActor(ctx context.Context, bearer string) (identityaccess.VerifiedActor, error) {
	if ctx.Err() != nil {
		return identityaccess.VerifiedActor{}, ErrUnavailable
	}
	actor, err := h.identity.ResolveCurrentSession(ctx, bearer)
	if ctx.Err() != nil {
		return identityaccess.VerifiedActor{}, ErrUnavailable
	}
	if err != nil {
		return identityaccess.VerifiedActor{}, err
	}
	if !identityaccess.ValidActorID(actor.Subject) {
		return identityaccess.VerifiedActor{}, ErrUnavailable
	}
	if _, ok := pushActorRole(actor.Role); !ok {
		return identityaccess.VerifiedActor{}, identityaccess.ErrForbidden
	}
	return actor, nil
}

func (h *PushDeviceHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if h == nil || h.identity == nil || h.store == nil {
		fail(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
		return
	}
	deviceID, validPath := pushDeviceIDFromPath(r.URL.Path)
	if !validPath || r.URL.RawPath != "" {
		fail(w, http.StatusNotFound, "NOT_FOUND")
		return
	}
	if r.Method != http.MethodPut && r.Method != http.MethodDelete {
		w.Header().Set("Allow", "PUT, DELETE")
		fail(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED")
		return
	}
	bearer, ok := identityaccess.Bearer(r.Header)
	if !ok {
		fail(w, http.StatusUnauthorized, "UNAUTHORIZED")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()

	var putWire struct {
		Platform  string `json:"platform"`
		Provider  string `json:"provider"`
		PushToken string `json:"pushToken"`
	}
	if r.Method == http.MethodPut {
		raw, admitted := jsonwire.ReadCommand(w, r, pushDeviceMaxBodySize)
		if !admitted || json.Unmarshal(raw, &putWire, json.RejectUnknownMembers(true)) != nil {
			fail(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		if !validPushDeviceInput(PushDeviceInput{DeviceID: deviceID, Platform: putWire.Platform, Provider: putWire.Provider, PushToken: putWire.PushToken}) {
			fail(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
	} else if !jsonwire.ReadEmpty(r) || r.URL.RawQuery != "" {
		fail(w, http.StatusBadRequest, "INVALID_REQUEST")
		return
	}

	actor, err := h.resolvePushActor(ctx, bearer)
	if err != nil {
		identityFailure(w, err)
		return
	}
	verify := func(checkCtx context.Context) error {
		after, afterErr := h.resolvePushActor(checkCtx, bearer)
		if afterErr != nil {
			return afterErr
		}
		if after.Subject != actor.Subject || after.Role != actor.Role {
			return identityaccess.ErrForbidden
		}
		return nil
	}

	if r.Method == http.MethodPut {
		receipt, err := h.store.RegisterPushDevice(ctx, actor, PushDeviceInput{
			DeviceID:  deviceID,
			Platform:  putWire.Platform,
			Provider:  putWire.Provider,
			PushToken: putWire.PushToken,
		}, verify)
		if err != nil {
			if errors.Is(err, ErrInvalid) {
				fail(w, http.StatusBadRequest, "INVALID_REQUEST")
				return
			}
			identityFailure(w, err)
			return
		}
		jsonwire.WriteJSON(w, http.StatusOK, receipt, jsonwire.ErrorResponse)
		return
	}

	revocation, err := h.store.RevokePushDevice(ctx, actor, deviceID, verify)
	if err != nil {
		if errors.Is(err, ErrInvalid) {
			fail(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		identityFailure(w, err)
		return
	}
	jsonwire.WriteJSON(w, http.StatusOK, revocation, jsonwire.ErrorResponse)
}
