package session

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"errors"
	"net/url"
	"strconv"
	"time"
)

type browserSessionScope struct {
	origin string
	owner  string
	role   string
}

const (
	browserAccessPurpose  = "access"
	browserRefreshPurpose = "refresh"
)

// The local development topology uses distinct DNS hosts, not different ports
// of the same host. The caller must prove the exact deployment separately.
func isolatedBrowserOrigin(raw, host string) bool {
	u, err := url.Parse(raw)
	if err != nil || u == nil || u.Scheme != "http" || u.Hostname() != host ||
		u.User != nil || u.Path != "" || u.RawPath != "" || u.RawQuery != "" ||
		u.ForceQuery || u.Fragment != "" || u.Opaque != "" || u.String() != raw {
		return false
	}
	port, err := strconv.ParseUint(u.Port(), 10, 16)
	return err == nil && port > 0 && port != 80 && strconv.FormatUint(port, 10) == u.Port()
}

func newBrowserSessionScope(origin, owner, role string) (browserSessionScope, error) {
	if !validSessionContext("scope", role) ||
		!isolatedBrowserOrigin(origin, role+".bthwani.localhost") ||
		!isolatedBrowserOrigin(owner, "identity.bthwani.localhost") {
		return browserSessionScope{}, errors.New("invalid isolated browser session scope")
	}
	return browserSessionScope{origin, owner, role}, nil
}

func (s browserSessionScope) digest(native [32]byte, purpose string) [32]byte {
	// Distinct purpose, app/role and intended owner are part of the stored
	// credential digest; copying the secret cannot turn it into native Bearer,
	// a refresh token, or another browser application's credential.
	domain := "bthwani.identity.browser.v1\x00" + s.origin + "\x00" + s.owner + "\x00" + s.role + "\x00" + purpose + "\x00"
	return sha256.Sum256(append([]byte(domain), native[:]...))
}

func (s browserSessionScope) credential(token, purpose string) ([32]byte, error) {
	native, err := bearerDigest("Bearer " + token)
	if err != nil {
		return [32]byte{}, err
	}
	return s.digest(native, purpose), nil
}

func mintSessionToken(scope *browserSessionScope, purpose string) (string, [32]byte, error) {
	token, native, err := randomPersistentToken()
	if err != nil || scope == nil {
		return token, native, err
	}
	return token, scope.digest(native, purpose), nil
}

type browserSessionCredentials struct {
	access  *[32]byte
	refresh *[32]byte
}

func (s browserSessionScope) credentials(access, refresh string) (browserSessionCredentials, error) {
	var result browserSessionCredentials
	for _, part := range []struct {
		token, purpose string
		destination    **[32]byte
	}{{access, browserAccessPurpose, &result.access}, {refresh, browserRefreshPurpose, &result.refresh}} {
		if part.token == "" {
			continue
		}
		digest, err := s.credential(part.token, part.purpose)
		if err != nil {
			return browserSessionCredentials{}, ErrUnauthorized
		}
		*part.destination = &digest
	}
	return result, nil
}

func (r *PostgresReader) observeBrowserSession(ctx context.Context, scope browserSessionScope, credentials browserSessionCredentials) (Principal, error) {
	if credentials.access == nil {
		return Principal{}, ErrUnauthorized
	}
	tx, err := r.beginRead(ctx)
	if err != nil {
		return Principal{}, err
	}
	defer tx.Rollback()
	p, err := lookupPrincipal(ctx, tx, *credentials.access)
	if err != nil {
		return Principal{}, err
	}
	if p.Role != scope.role || !validPrincipal(p) {
		return Principal{}, ErrUnauthorized
	}
	var family string
	err = tx.QueryRowContext(ctx, `SELECT id::text FROM auth_session_families
		WHERE current_access_digest=$1 AND actor_id=$2 AND role=$3 AND revoked_at IS NULL
		  AND idle_expires_at>clock_timestamp() AND absolute_expires_at>clock_timestamp()`, credentials.access[:], p.ActorID, p.Role).Scan(&family)
	if errors.Is(err, sql.ErrNoRows) {
		return Principal{}, ErrUnauthorized
	}
	if err != nil {
		return Principal{}, err
	}
	if credentials.refresh != nil {
		var paired bool
		err = tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM auth_refresh_tokens
			WHERE token_digest=$1 AND family_id=$2::uuid AND consumed_at IS NULL)`, credentials.refresh[:], family).Scan(&paired)
		if err != nil {
			return Principal{}, err
		}
		if !paired {
			return Principal{}, ErrPersistentContextChanged
		}
	}
	if err = tx.Commit(); err != nil {
		return Principal{}, err
	}
	return p, nil
}

func (r *PostgresReader) renewBrowserSession(ctx context.Context, scope browserSessionScope, credentials browserSessionCredentials, expected *SessionContext) (PersistentRotation, error) {
	if credentials.refresh == nil || (expected != nil && expected.Role != scope.role) {
		return PersistentRotation{}, ErrUnauthorized
	}
	return r.rotatePersistent(ctx, *credentials.refresh, expected, &scope, credentials.access)
}

func (r *PostgresReader) retireBrowserSession(ctx context.Context, scope browserSessionScope, credentials browserSessionCredentials, expected *SessionContext) error {
	if expected != nil && expected.Role != scope.role {
		return ErrPersistentContextChanged
	}
	if credentials.refresh == nil {
		// An access-only credential is not a refresh-family recovery proof.
		// The access-only revocation path checks the same canonical owner.
		if credentials.access == nil || expected == nil {
			return ErrUnauthorized
		}
		return r.revokeExpected(ctx, *credentials.access, expected)
	}
	return r.endPersistent(ctx, *credentials.refresh, expected, &scope, credentials.access)
}

func phoneBrowserAppHost(host string) bool {
	switch host {
	case "customer.bthwani.localhost", "merchant.bthwani.localhost", "captain.bthwani.localhost":
		return true
	default:
		return false
	}
}

// The native proof and role admission stay inside Identity. Only the scoped
// browser family leaves this function, after the temporary proof is retired.
func (h *customerPhoneHandler) browserLogin(ctx context.Context, scope browserSessionScope, proof phoneProof, captain *CaptainAdmission) (PersistentRotation, Principal, error) {
	if scope.role == "operator" || (scope.role == "captain" && captain == nil) {
		return PersistentRotation{}, Principal{}, ErrForbidden
	}
	issued, err := h.owner.verifyPhoneChallenge(ctx, h.key, proof.Ticket, proof.Code)
	if err != nil {
		return PersistentRotation{}, Principal{}, err
	}
	sourceDigest, err := bearerDigest("Bearer " + issued.AccessToken)
	if err != nil {
		return PersistentRotation{}, Principal{}, err
	}
	retire := func(digest [32]byte) error {
		cleanup, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		e := h.owner.Revoke(cleanup, digest)
		if errors.Is(e, ErrUnauthorized) {
			return nil
		}
		return e
	}
	sourcePending := true
	defer func() {
		if sourcePending {
			_ = retire(sourceDigest)
		}
	}()
	source, err := h.owner.Lookup(ctx, sourceDigest)
	if err != nil || source.Role != "customer" || !validPrincipal(source) {
		if err == nil {
			err = ErrUnauthorized
		}
		return PersistentRotation{}, Principal{}, err
	}
	targetDigest := sourceDigest
	targetPending := false
	defer func() {
		if targetPending {
			_ = retire(targetDigest)
		}
	}()
	switch scope.role {
	case "customer":
	case "merchant":
		issued, err = h.owner.AdmitMerchant(ctx, sourceDigest)
		if errors.Is(err, ErrMerchantAlreadyProvisioned) && ctx.Err() == nil {
			issued, err = h.owner.ResumeMerchant(ctx, sourceDigest)
		}
	case "captain":
		customerAuthorization := "Bearer " + issued.AccessToken
		issued, err = captain.Admit(ctx, customerAuthorization)
		if errors.Is(err, ErrCaptainRoleAlreadyProvisioned) && ctx.Err() == nil {
			issued, err = captain.Resume(ctx, customerAuthorization)
		}
	default:
		return PersistentRotation{}, Principal{}, ErrForbidden
	}
	if err != nil {
		return PersistentRotation{}, Principal{}, err
	}
	if scope.role != "customer" {
		targetDigest, err = bearerDigest("Bearer " + issued.AccessToken)
		if err != nil {
			return PersistentRotation{}, Principal{}, err
		}
		targetPending = true
		target, e := h.owner.Lookup(ctx, targetDigest)
		if e != nil {
			return PersistentRotation{}, Principal{}, e
		}
		if target.ActorID != source.ActorID || target.Role != scope.role || !validPrincipal(target) {
			return PersistentRotation{}, Principal{}, ErrUnauthorized
		}
		if err = retire(sourceDigest); err != nil {
			return PersistentRotation{}, Principal{}, err
		}
		sourcePending = false
	}
	rotation, principal, err := h.owner.startPersistent(ctx, targetDigest, &scope)
	if err != nil {
		return PersistentRotation{}, Principal{}, err
	}
	sourcePending, targetPending = false, false
	return rotation, principal, nil
}
