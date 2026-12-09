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
	caller := isolatedBrowserOrigin(origin, role+".bthwani.localhost")
	if role == "operator" {
		caller = origin == localOperatorOrigin
	}
	if !validSessionContext("scope", role) || !caller ||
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
	native, err := credentialDigest(token)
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

func (r *PostgresReader) observeBrowserSession(ctx context.Context, scope browserSessionScope, credentials browserSessionCredentials) (Principal, string, error) {
	if credentials.access == nil {
		return Principal{}, "", ErrUnauthorized
	}
	tx, err := r.beginRead(ctx)
	if err != nil {
		return Principal{}, "", err
	}
	defer tx.Rollback()
	p, family, err := lookupBrowserSession(ctx, tx, scope, credentials)
	if err != nil {
		return Principal{}, "", err
	}
	if err = tx.Commit(); err != nil {
		return Principal{}, "", err
	}
	return p, family, nil
}

// Shared read boundary for projections in the same owner snapshot.
func lookupBrowserSession(ctx context.Context, tx *sql.Tx, scope browserSessionScope, credentials browserSessionCredentials) (Principal, string, error) {
	if credentials.access == nil {
		return Principal{}, "", ErrUnauthorized
	}
	p, err := lookupPrincipal(ctx, tx, *credentials.access)
	if err != nil {
		return Principal{}, "", err
	}
	if p.Role != scope.role || !validPrincipal(p) {
		return Principal{}, "", ErrUnauthorized
	}
	var family string
	err = tx.QueryRowContext(ctx, `SELECT id::text FROM auth_session_families
		WHERE current_access_digest=$1 AND actor_id=$2 AND role=$3 AND revoked_at IS NULL
		  AND idle_expires_at>clock_timestamp() AND absolute_expires_at>clock_timestamp()`, credentials.access[:], p.ActorID, p.Role).Scan(&family)
	if errors.Is(err, sql.ErrNoRows) {
		return Principal{}, "", ErrUnauthorized
	}
	if err != nil {
		return Principal{}, "", err
	}
	if credentials.refresh != nil {
		var paired bool
		err = tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM auth_refresh_tokens
			WHERE token_digest=$1 AND family_id=$2::uuid AND consumed_at IS NULL)`, credentials.refresh[:], family).Scan(&paired)
		if err != nil {
			return Principal{}, "", err
		}
		if !paired {
			return Principal{}, "", ErrPersistentContextChanged
		}
	}
	return p, family, nil
}

func (r *PostgresReader) renewBrowserSession(ctx context.Context, scope browserSessionScope, credentials browserSessionCredentials, expected *SessionContext) (PersistentRotation, error) {
	if credentials.refresh == nil || (expected != nil && (!expected.exact() || expected.Role != scope.role)) {
		return PersistentRotation{}, ErrUnauthorized
	}
	return r.rotatePersistent(ctx, *credentials.refresh, expected, &scope, credentials.access)
}

func (r *PostgresReader) retireBrowserSession(ctx context.Context, scope browserSessionScope, credentials browserSessionCredentials, expected *SessionContext) error {
	if expected != nil && (!expected.exact() || expected.Role != scope.role) {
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

// Customer and Merchant issue the final browser credential in the phone-proof
// transaction. Captain still uses verified Customer authorization for the DSH
// standing call, which must run outside an Identity write transaction.
func (h *customerPhoneHandler) browserLogin(ctx context.Context, scope browserSessionScope, proof phoneProof, captain *CaptainAdmission) (PersistentRotation, error) {
	switch scope.role {
	case "customer", "merchant":
		return h.owner.issuePhoneBrowserSession(ctx, scope, h.key, proof)
	case "captain":
		if captain != nil {
			return h.captainBrowserLogin(ctx, scope, proof, captain)
		}
	}
	return PersistentRotation{}, ErrForbidden
}

func (r *PostgresReader) issuePhoneBrowserSession(ctx context.Context, scope browserSessionScope, key []byte, proof phoneProof) (PersistentRotation, error) {
	tx, err := r.begin(ctx, false)
	if err != nil {
		return PersistentRotation{}, err
	}
	defer tx.Rollback()
	actor, err := lockPhoneChallenge(ctx, tx, key, proof.Ticket, proof.Code)
	if err != nil {
		return PersistentRotation{}, err
	}
	roleVersion := actor.customerRoleVersion
	if scope.role == "merchant" {
		roleVersion, err = provisionMerchantRoleTx(ctx, tx, actor.id)
		if errors.Is(err, ErrMerchantAlreadyProvisioned) {
			roleVersion, err = lockActiveMerchantRole(ctx, tx, actor.id)
		}
		if errors.Is(err, ErrMerchantNotActive) {
			// An inactive role still consumes the proven one-time challenge.
			if commitErr := tx.Commit(); commitErr != nil {
				return PersistentRotation{}, commitErr
			}
		}
		if err != nil {
			return PersistentRotation{}, err
		}
	}
	return r.issueBrowserSessionTx(ctx, tx, scope, actor.id, actor.version, roleVersion)
}

func (r *PostgresReader) issueBrowserSessionTx(ctx context.Context, tx *sql.Tx, scope browserSessionScope, actorID string, actorVersion, roleVersion int64) (PersistentRotation, error) {
	access, digest, err := mintSessionToken(&scope, browserAccessPurpose)
	if err != nil {
		return PersistentRotation{}, err
	}
	var expires time.Time
	err = tx.QueryRowContext(ctx, `INSERT INTO auth_sessions
		(token_digest,actor_id,role,actor_version,role_version,issued_at,expires_at)
		VALUES($1,$2,$3,$4,$5,clock_timestamp(),clock_timestamp()+CASE WHEN $3='operator' THEN interval '30 minutes' ELSE interval '15 minutes' END)
		RETURNING expires_at`, digest[:], actorID, scope.role, actorVersion, roleVersion).Scan(&expires)
	if err != nil {
		return PersistentRotation{}, err
	}
	var original bool
	if scope.role == "operator" {
		original, err = readOriginalOperatorMarker(ctx, tx, actorID)
		if err != nil {
			return PersistentRotation{}, err
		}
	}
	idle, absolute := persistentLifetime(scope.role, original && IsIsolatedTestSchema(r.schema))
	grant, err := createSessionFamilyTx(ctx, tx, &scope, digest, actorID, scope.role, actorVersion, roleVersion, idle, absolute)
	if err != nil {
		return PersistentRotation{}, err
	}
	if err := tx.Commit(); err != nil {
		return PersistentRotation{}, err
	}
	return PersistentRotation{FamilyID: grant.FamilyID, AccessToken: access, SessionExpiresAt: expires,
		RefreshToken: grant.RefreshToken, RefreshExpiresAt: grant.RefreshExpiresAt}, nil
}

// The DSH standing contract verifies a current Customer credential. Retire
// that source in the same transaction as Captain admission and browser issuance.
func (h *customerPhoneHandler) captainBrowserLogin(ctx context.Context, scope browserSessionScope, proof phoneProof, captain *CaptainAdmission) (rotation PersistentRotation, resultErr error) {
	issued, err := h.owner.verifyPhoneChallenge(ctx, h.key, proof.Ticket, proof.Code)
	if err != nil {
		return PersistentRotation{}, err
	}
	bearer := "Bearer " + issued.AccessToken
	sourceDigest, err := bearerDigest(bearer)
	if err != nil {
		return PersistentRotation{}, err
	}
	defer func() {
		if resultErr == nil {
			return
		}
		cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
		defer cancel()
		if err := h.owner.Revoke(cleanup, sourceDigest); err != nil && !errors.Is(err, ErrUnauthorized) {
			// Report failure to retire the temporary source as owner unavailability.
			resultErr = err
		}
	}()
	_, checkedActorID, err := captain.checkStanding(ctx, bearer)
	if err != nil {
		return PersistentRotation{}, err
	}
	tx, err := h.owner.begin(ctx, false)
	if err != nil {
		return PersistentRotation{}, err
	}
	defer tx.Rollback()
	actorID, actorVersion, err := lockVerifiedCustomer(ctx, tx, sourceDigest)
	if err != nil {
		return PersistentRotation{}, err
	}
	if actorID != checkedActorID {
		return PersistentRotation{}, ErrUnauthorized
	}
	roleVersion, err := lockCaptainRole(ctx, tx, actorID, false)
	if errors.Is(err, ErrCaptainRoleAlreadyProvisioned) {
		roleVersion, err = lockCaptainRole(ctx, tx, actorID, true)
	}
	if err != nil {
		return PersistentRotation{}, err
	}
	if err := retireAccessTx(ctx, tx, sourceDigest[:]); err != nil {
		return PersistentRotation{}, err
	}
	return h.owner.issueBrowserSessionTx(ctx, tx, scope, actorID, actorVersion, roleVersion)
}
