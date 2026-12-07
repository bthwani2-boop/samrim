package session

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

// A Principal comes exclusively from canonical Identity actor/role/session state.
// It is never a DSH Store grant and carries no token or private attributes.
type Principal struct {
	ActorID   string    `json:"actorId"`
	Role      string    `json:"role"`
	ExpiresAt time.Time `json:"sessionExpiresAt"`
	familyID  string
}

var (
	ErrUnauthorized = errors.New("unverified identity session")
	ErrForbidden    = errors.New("effective operator permission denied")
)

// Reader only accepts a digest; the caller never supplies an actor or role.
type Reader interface {
	Lookup(context.Context, [32]byte) (Principal, error)
}

// PermissionReader is optional for callers that need explicit effective
// Operator permissions. A valid role alone never grants a permission.
type PermissionReader interface {
	LookupPermissions(context.Context, [32]byte, []string) (Principal, error)
}

// SessionRevoker is the canonical Identity writer for authenticated logout.
// It must atomically check current actor, role, security versions and the
// active credential before making a durable revocation.
type SessionRevoker interface {
	Revoke(context.Context, [32]byte) error
}

type Verifier struct{ reader Reader }

func NewVerifier(reader Reader) *Verifier { return &Verifier{reader: reader} }

// decodeCanonicalBase64URL admits one unpadded wire representation.
// This is representation validation, not authentication or authorization.
func decodeCanonicalBase64URL(encoded string) ([]byte, error) {
	raw, err := base64.RawURLEncoding.Strict().DecodeString(encoded)
	if err != nil || base64.RawURLEncoding.EncodeToString(raw) != encoded {
		return nil, ErrUnauthorized
	}
	return raw, nil
}

func decodeOpaque256(encoded string) ([32]byte, bool) {
	var value [32]byte
	if len(encoded) != base64.RawURLEncoding.EncodedLen(len(value)) {
		return value, false
	}
	raw, err := decodeCanonicalBase64URL(encoded)
	if err != nil || len(raw) != len(value) {
		return value, false
	}
	copy(value[:], raw)
	return value, true
}

func credentialDigest(encoded string) ([32]byte, error) {
	raw, ok := decodeOpaque256(encoded)
	if !ok {
		return [32]byte{}, ErrUnauthorized
	}
	return sha256.Sum256(raw[:]), nil
}

func bearerDigest(authorization string) ([32]byte, error) {
	const prefix = "Bearer "
	if len(authorization) != len(prefix)+43 || !strings.HasPrefix(authorization, prefix) {
		return [32]byte{}, ErrUnauthorized
	}
	return credentialDigest(authorization[len(prefix):])
}

// Verify accepts exactly 32 random bytes as canonical unpadded base64url
// Bearer authorization. Raw credentials are never logged or persisted.
func (v *Verifier) Verify(ctx context.Context, authorization string) (Principal, error) {
	digest, err := bearerDigest(authorization)
	if err != nil {
		return Principal{}, err
	}
	if v == nil || v.reader == nil {
		return Principal{}, errors.New("identity session reader unavailable")
	}
	principal, err := v.reader.Lookup(ctx, digest)
	if err != nil {
		return Principal{}, err
	}
	if !validPrincipal(principal) {
		return Principal{}, ErrUnauthorized
	}
	return principal, nil
}

// An unexpected, incomplete, or expired owner response is never a
// current authenticated principal, even when an adapter returns nil error.
func validPrincipal(p Principal) bool {
	return p.ExpiresAt.After(time.Now().UTC()) && validSessionContext(p.ActorID, p.Role) &&
		(p.familyID == "" || sessionFamilyID.MatchString(p.familyID))
}

func validSessionContext(actor, role string) bool {
	if actor == "" || len(actor) > 128 || !utf8.ValidString(actor) ||
		strings.TrimSpace(actor) != actor || strings.ContainsFunc(actor, unicode.IsControl) {
		return false
	}
	switch role {
	case "customer", "merchant", "captain", "operator":
		return true
	default:
		return false
	}
}

// Revoke never trusts a caller's actor or role, nor performs a separate
// read-then-write authorization check that could race a role revocation.
func (v *Verifier) Revoke(ctx context.Context, authorization string) error {
	digest, err := bearerDigest(authorization)
	if err != nil {
		return err
	}
	if v == nil || v.reader == nil {
		return errors.New("identity session owner unavailable")
	}
	owner, ok := v.reader.(SessionRevoker)
	if !ok {
		return errors.New("identity session revocation owner unavailable")
	}
	return owner.Revoke(ctx, digest)
}

func isOperatorPermission(permission string) bool {
	switch permission {
	case "operations", "merchant", "catalog", "marketing", "finance", "hr", "platform_policies":
		return true
	default:
		return false
	}
}

// VerifyPermission obtains the effective decision in the Identity owner;
// it never synthesizes a grant from an operator role or caller header.
func (v *Verifier) VerifyPermission(ctx context.Context, authorization, permission string) (Principal, error) {
	return v.VerifyPermissions(ctx, authorization, []string{permission})
}

func validOperatorPermissions(permissions []string) bool {
	if len(permissions) == 0 || len(permissions) > 7 {
		return false
	}
	seen := make(map[string]bool, len(permissions))
	for _, permission := range permissions {
		if !isOperatorPermission(permission) || seen[permission] {
			return false
		}
		seen[permission] = true
	}
	return true
}

// VerifyPermissions admits all required scopes through one owner snapshot.
func (v *Verifier) VerifyPermissions(ctx context.Context, authorization string, permissions []string) (Principal, error) {
	if !validOperatorPermissions(permissions) {
		return Principal{}, ErrForbidden
	}
	digest, err := bearerDigest(authorization)
	if err != nil {
		return Principal{}, err
	}
	if v == nil || v.reader == nil {
		return Principal{}, errors.New("identity session reader unavailable")
	}
	owner, ok := v.reader.(PermissionReader)
	if !ok {
		return Principal{}, errors.New("identity permissions owner unavailable")
	}
	principal, err := owner.LookupPermissions(ctx, digest, permissions)
	if err != nil {
		return Principal{}, err
	}
	if !validPrincipal(principal) {
		return Principal{}, ErrUnauthorized
	}
	if principal.Role != "operator" {
		return Principal{}, ErrForbidden
	}
	return principal, nil
}
