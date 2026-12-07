package session

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"errors"
	"time"
)

// Persistent login is owned by Identity. Access and refresh secrets are independent
// 256-bit values; only their SHA-256 digests reach the database.
type PersistentGrant struct {
	FamilyID         string    `json:"familyId"`
	RefreshToken     string    `json:"refreshToken"`
	RefreshExpiresAt time.Time `json:"refreshExpiresAt"`
}
type PersistentRotation struct {
	FamilyID         string    `json:"familyId"`
	AccessToken      string    `json:"accessToken"`
	SessionExpiresAt time.Time `json:"sessionExpiresAt"`
	RefreshToken     string    `json:"refreshToken"`
	RefreshExpiresAt time.Time `json:"refreshExpiresAt"`
}
type PersistentOwner interface {
	StartPersistent(context.Context, [32]byte) (PersistentGrant, error)
	RotatePersistent(context.Context, [32]byte, *SessionContext) (PersistentRotation, error)
	EndPersistent(context.Context, [32]byte, *SessionContext) error
}

var ErrPersistentContextChanged = errors.New("refresh family context changed")

var ErrPersistenceExists = errors.New("persistent session already registered")
var ErrRecentRefreshConflict = errors.New("refresh credential was just consumed")

// Consumption is a durable state; its age is evidence only when the owner
// clock can order the observation after that consumption. Both refresh
// mutations must use the same classification before any irreversible effect.
const refreshReplayGrace = time.Minute

type refreshUse uint8

const (
	refreshCurrent refreshUse = iota
	refreshSettlement
	refreshReplay
	refreshChronologyUncertain
)

var errRefreshChronologyUncertain = errors.New("refresh consumption chronology unavailable")

func classifyRefreshUse(consumed sql.NullTime, now time.Time) refreshUse {
	if !consumed.Valid {
		return refreshCurrent
	}
	if now.Before(consumed.Time) {
		return refreshChronologyUncertain
	}
	if now.Sub(consumed.Time) < refreshReplayGrace {
		return refreshSettlement
	}
	return refreshReplay
}

func randomPersistentToken() (string, [32]byte, error) {
	var secret [32]byte
	if _, err := rand.Read(secret[:]); err != nil {
		return "", [32]byte{}, err
	}
	digest := sha256.Sum256(secret[:])
	return base64.RawURLEncoding.EncodeToString(secret[:]), digest, nil
}

// Lifetimes are owner policy in minutes. Only the original Operator in the
// admitted isolated namespace receives the full development day.
func persistentLifetime(role string, isolatedOriginal bool) (int, int) {
	switch role {
	case "operator":
		if isolatedOriginal {
			return 24 * 60, 24 * 60
		}
		return 8 * 60, 12 * 60
	case "customer", "merchant", "captain":
		return 30 * 24 * 60, 90 * 24 * 60
	default:
		return 0, 0
	}
}
func (r *PostgresReader) StartPersistent(ctx context.Context, digest [32]byte) (PersistentGrant, error) {
	tx, err := r.begin(ctx, false)
	if err != nil {
		return PersistentGrant{}, err
	}
	defer tx.Rollback()
	if err = lockAccessActorTx(ctx, tx, digest); err != nil {
		return PersistentGrant{}, err
	}
	var actor, role, status, roleStatus string
	var actorVersion, roleVersion int64
	var issued, expires, now time.Time
	var original bool
	err = tx.QueryRowContext(ctx, `SELECT s.actor_id,s.role,s.actor_version,s.role_version,s.issued_at,s.expires_at,
      a.status,ar.status,(s.role='operator' AND EXISTS
        (SELECT 1 FROM operator_bootstrap b WHERE b.singleton AND b.actor_id=s.actor_id))
      FROM auth_sessions s
      JOIN actors a ON a.id=s.actor_id JOIN actor_roles ar ON ar.actor_id=s.actor_id AND ar.role=s.role
      WHERE s.token_digest=$1 AND s.revoked_at IS NULL AND
        s.actor_version=a.auth_version AND s.role_version=ar.version
      FOR UPDATE OF s FOR NO KEY UPDATE OF a,ar`, digest[:]).Scan(&actor, &role, &actorVersion, &roleVersion, &issued, &expires, &status, &roleStatus, &original)
	if errors.Is(err, sql.ErrNoRows) {
		return PersistentGrant{}, ErrUnauthorized
	}
	if err != nil {
		return PersistentGrant{}, err
	}
	if err = tx.QueryRowContext(ctx, "SELECT clock_timestamp()").Scan(&now); err != nil {
		return PersistentGrant{}, err
	}
	idleMinutes, absoluteMinutes := persistentLifetime(role, original && IsIsolatedTestSchema(r.schema))
	if status != "ACTIVE" || roleStatus != "ACTIVE" || idleMinutes == 0 || now.Before(issued) || !now.Before(expires) {
		return PersistentGrant{}, ErrUnauthorized
	}
	grant, err := createSessionFamilyTx(ctx, tx, nil, digest, actor, role, actorVersion, roleVersion, idleMinutes, absoluteMinutes)
	if err != nil {
		return PersistentGrant{}, err
	}
	if err = tx.Commit(); err != nil {
		return PersistentGrant{}, err
	}
	return grant, nil
}

// createSessionFamilyTx is the single enrollment boundary. The caller holds
// the actor fence and either owns a newly inserted access row or locks the
// verified existing row. An enrolled access cannot start a second family,
// whether it is the original credential or the current rotated credential.
// The unique database constraints remain independent integrity enforcement.
func createSessionFamilyTx(ctx context.Context, tx *sql.Tx, scope *browserSessionScope, digest [32]byte, actor, role string, actorVersion, roleVersion int64, idleMinutes, absoluteMinutes int) (PersistentGrant, error) {
	var enrolled bool
	if err := tx.QueryRowContext(ctx, `SELECT EXISTS (
		SELECT 1 FROM auth_session_families WHERE first_access_digest=$1
		OR (current_access_digest=$1 AND revoked_at IS NULL))`, digest[:]).Scan(&enrolled); err != nil {
		return PersistentGrant{}, err
	}
	if enrolled {
		return PersistentGrant{}, ErrPersistenceExists
	}
	token, refreshDigest, err := mintSessionToken(scope, browserRefreshPurpose)
	if err != nil {
		return PersistentGrant{}, err
	}
	var familyID string
	var refreshExpiry time.Time
	err = tx.QueryRowContext(ctx, `INSERT INTO auth_session_families
      (first_access_digest,current_access_digest,actor_id,role,actor_version,role_version,
       created_at,idle_expires_at,absolute_expires_at)
      VALUES($1,$1,$2,$3,$4,$5,clock_timestamp(),
        clock_timestamp()+make_interval(mins=>$6),clock_timestamp()+make_interval(mins=>$7))
      RETURNING id::text,LEAST(idle_expires_at,absolute_expires_at)`,
		digest[:], actor, role, actorVersion, roleVersion, idleMinutes, absoluteMinutes).Scan(&familyID, &refreshExpiry)
	if err != nil {
		return PersistentGrant{}, err
	}
	_, err = tx.ExecContext(ctx, `INSERT INTO auth_refresh_tokens(token_digest,family_id)
      VALUES($1,$2::uuid)`, refreshDigest[:], familyID)
	if err != nil {
		return PersistentGrant{}, err
	}
	return PersistentGrant{FamilyID: familyID, RefreshToken: token, RefreshExpiresAt: refreshExpiry}, nil
}

type lockedRefreshFamily struct {
	id, actor, role            string
	actorVersion, roleVersion  int64
	access                     []byte
	idleExpiry, absoluteExpiry time.Time
	revoked, consumed          sql.NullTime
}

// All refresh mutations share the same lock order and context admission.
// A known foreign family is a context conflict even when its credential is
// consumed, expired or revoked. Denial of that credential cannot settle the
// caller's expected family. The opaque credential still supplies authority.
func lockRefreshFamilyTx(ctx context.Context, tx *sql.Tx, digest [32]byte, expected *SessionContext, scope *browserSessionScope) (lockedRefreshFamily, error) {
	var family lockedRefreshFamily
	if err := lockRefreshActorTx(ctx, tx, digest); err != nil {
		return family, err
	}
	// Actor fence, then current access, then family and refresh token. The
	// access revoke trigger takes the family lock in this same order.
	var observedAccess []byte
	err := tx.QueryRowContext(ctx, `SELECT f.current_access_digest
      FROM auth_refresh_tokens t JOIN auth_session_families f ON f.id=t.family_id
      WHERE t.token_digest=$1`, digest[:]).Scan(&observedAccess)
	if errors.Is(err, sql.ErrNoRows) {
		return family, ErrUnauthorized
	}
	if err != nil {
		return family, err
	}
	var lockedAccess []byte
	err = tx.QueryRowContext(ctx, `SELECT token_digest FROM auth_sessions
      WHERE token_digest=$1 FOR UPDATE`, observedAccess).Scan(&lockedAccess)
	if errors.Is(err, sql.ErrNoRows) {
		return family, ErrUnauthorized
	}
	if err != nil {
		return family, err
	}
	err = tx.QueryRowContext(ctx, `SELECT f.id::text,f.actor_id,f.role,f.actor_version,f.role_version,
      f.current_access_digest,f.idle_expires_at,f.absolute_expires_at,f.revoked_at,t.consumed_at
      FROM auth_refresh_tokens t JOIN auth_session_families f ON f.id=t.family_id
      WHERE t.token_digest=$1 FOR UPDATE OF f,t`, digest[:]).Scan(
		&family.id, &family.actor, &family.role, &family.actorVersion, &family.roleVersion,
		&family.access, &family.idleExpiry, &family.absoluteExpiry, &family.revoked, &family.consumed)
	if errors.Is(err, sql.ErrNoRows) {
		return family, ErrUnauthorized
	}
	if err != nil {
		return family, err
	}
	if !expected.matches(family.actor, family.role, family.id) || (scope != nil && scope.role != family.role) {
		return family, ErrPersistentContextChanged
	}
	if !bytes.Equal(family.access, lockedAccess) {
		return family, ErrUnauthorized
	}
	return family, nil
}

func (r *PostgresReader) RotatePersistent(ctx context.Context, digest [32]byte, expected *SessionContext) (PersistentRotation, error) {
	if !expected.exact() {
		return PersistentRotation{}, ErrPersistentContextChanged
	}
	return r.rotatePersistent(ctx, digest, expected, nil, nil)
}

func (r *PostgresReader) rotatePersistent(ctx context.Context, digest [32]byte, expected *SessionContext, scope *browserSessionScope, access *[32]byte) (PersistentRotation, error) {
	tx, err := r.begin(ctx, false)
	if err != nil {
		return PersistentRotation{}, err
	}
	defer tx.Rollback()
	family, err := lockRefreshFamilyTx(ctx, tx, digest, expected, scope)
	if err != nil {
		return PersistentRotation{}, err
	}
	if scope != nil && access != nil {
		if !bytes.Equal(access[:], family.access) {
			return PersistentRotation{}, ErrPersistentContextChanged
		}
		if expected == nil {
			if _, err := lookupPrincipal(ctx, tx, *access); !errors.Is(err, ErrUnauthorized) {
				if err != nil {
					return PersistentRotation{}, err
				}
				return PersistentRotation{}, ErrPersistentContextChanged
			}
		}
	}
	if family.revoked.Valid {
		return PersistentRotation{}, ErrUnauthorized
	}
	var actorStatus, roleStatus string
	var currentActorVersion, currentRoleVersion int64
	var original bool
	var now time.Time
	if err = tx.QueryRowContext(ctx, "SELECT clock_timestamp()").Scan(&now); err != nil {
		return PersistentRotation{}, err
	}
	// Only a chronologically established late reuse compromises the family.
	// A racing duplicate or an unavailable clock must preserve the winner.
	switch classifyRefreshUse(family.consumed, now) {
	case refreshChronologyUncertain:
		return PersistentRotation{}, errRefreshChronologyUncertain
	case refreshSettlement:
		return PersistentRotation{}, ErrRecentRefreshConflict
	case refreshReplay:
		if _, err = tx.ExecContext(ctx, `UPDATE auth_session_families SET revoked_at=clock_timestamp()
        WHERE id=$1::uuid AND revoked_at IS NULL`, family.id); err != nil {
			return PersistentRotation{}, err
		}
		if err = retireAccessTx(ctx, tx, family.access); err != nil {
			return PersistentRotation{}, err
		}
		if err = tx.Commit(); err != nil {
			return PersistentRotation{}, err
		}
		return PersistentRotation{}, ErrUnauthorized
	}
	if !now.Before(family.idleExpiry) || !now.Before(family.absoluteExpiry) {
		return PersistentRotation{}, ErrUnauthorized
	}
	err = tx.QueryRowContext(ctx, `SELECT a.status,ar.status,a.auth_version,ar.version,
      ($2='operator' AND EXISTS (SELECT 1 FROM operator_bootstrap b WHERE b.singleton AND b.actor_id=a.id))
      FROM actors a JOIN actor_roles ar ON ar.actor_id=a.id AND ar.role=$2
      WHERE a.id=$1`, family.actor, family.role).
		Scan(&actorStatus, &roleStatus, &currentActorVersion, &currentRoleVersion, &original)
	if errors.Is(err, sql.ErrNoRows) {
		return PersistentRotation{}, ErrUnauthorized
	}
	if err != nil {
		return PersistentRotation{}, err
	}
	if actorStatus != "ACTIVE" || roleStatus != "ACTIVE" ||
		currentActorVersion != family.actorVersion || currentRoleVersion != family.roleVersion {
		return PersistentRotation{}, ErrUnauthorized
	}
	accessToken, accessDigest, err := mintSessionToken(scope, browserAccessPurpose)
	if err != nil {
		return PersistentRotation{}, err
	}
	refresh, refreshDigest, err := mintSessionToken(scope, browserRefreshPurpose)
	if err != nil {
		return PersistentRotation{}, err
	}
	idleMinutes, _ := persistentLifetime(family.role, original && IsIsolatedTestSchema(r.schema))
	if idleMinutes <= 0 {
		return PersistentRotation{}, ErrUnauthorized
	}
	var accessExpiry, refreshExpiry time.Time
	err = tx.QueryRowContext(ctx, `INSERT INTO auth_sessions
      (token_digest,actor_id,role,actor_version,role_version,issued_at,expires_at)
      VALUES($1,$2,$3,$4,$5,clock_timestamp(),LEAST($6,clock_timestamp()+CASE WHEN $3='operator' THEN interval '5 minutes' ELSE interval '15 minutes' END))
      RETURNING expires_at`, accessDigest[:], family.actor, family.role, family.actorVersion, family.roleVersion, family.absoluteExpiry).Scan(&accessExpiry)
	if err != nil {
		return PersistentRotation{}, err
	}
	err = tx.QueryRowContext(ctx, `UPDATE auth_session_families
      SET current_access_digest=$2,
          idle_expires_at=LEAST(absolute_expires_at,clock_timestamp()+make_interval(mins=>$3))
      WHERE id=$1::uuid AND revoked_at IS NULL
      RETURNING LEAST(idle_expires_at,absolute_expires_at)`, family.id, accessDigest[:], idleMinutes).Scan(&refreshExpiry)
	if err != nil {
		return PersistentRotation{}, err
	}
	if _, err = tx.ExecContext(ctx, `UPDATE auth_refresh_tokens SET consumed_at=clock_timestamp()
      WHERE token_digest=$1 AND consumed_at IS NULL`, digest[:]); err != nil {
		return PersistentRotation{}, err
	}
	if _, err = tx.ExecContext(ctx, `INSERT INTO auth_refresh_tokens(token_digest,family_id)
      VALUES($1,$2::uuid)`, refreshDigest[:], family.id); err != nil {
		return PersistentRotation{}, err
	}
	// The baseline revoke trigger will not retire this family: it points at
	// the newly issued access digest in this same atomic transaction.
	if err = retireAccessTx(ctx, tx, family.access); err != nil {
		return PersistentRotation{}, err
	}
	if err = tx.Commit(); err != nil {
		return PersistentRotation{}, err
	}
	return PersistentRotation{FamilyID: family.id, AccessToken: accessToken, SessionExpiresAt: accessExpiry,
		RefreshToken: refresh, RefreshExpiresAt: refreshExpiry}, nil
}

func (r *PostgresReader) EndPersistent(ctx context.Context, digest [32]byte, expected *SessionContext) error {
	if !expected.exact() {
		return ErrPersistentContextChanged
	}
	return r.endPersistent(ctx, digest, expected, nil, nil)
}

func (r *PostgresReader) endPersistent(ctx context.Context, digest [32]byte, expected *SessionContext, scope *browserSessionScope, access *[32]byte) error {
	tx, err := r.begin(ctx, false)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	family, err := lockRefreshFamilyTx(ctx, tx, digest, expected, scope)
	if err != nil {
		return err
	}
	if family.revoked.Valid {
		return ErrUnauthorized
	}
	// Current refresh credentials may retire their own family regardless of
	// expiry. A consumed credential may settle only within a proven window;
	// clock uncertainty is not an authoritative refusal or completed logout.
	if family.consumed.Valid {
		var now time.Time
		if err = tx.QueryRowContext(ctx, "SELECT clock_timestamp()").Scan(&now); err != nil {
			return err
		}
		switch classifyRefreshUse(family.consumed, now) {
		case refreshChronologyUncertain:
			return errRefreshChronologyUncertain
		case refreshReplay:
			return ErrUnauthorized
		}
	}
	if scope != nil {
		if access != nil && !bytes.Equal(access[:], family.access) {
			// If a rotation committed but its response was lost, the browser
			// can still present both old cookies. Recover through its consumed
			// refresh record only while it is inside the settlement window and
			// the accompanying access credential is independently denied.
			if !family.consumed.Valid {
				return ErrPersistentContextChanged
			}
			if _, err := lookupPrincipal(ctx, tx, *access); !errors.Is(err, ErrUnauthorized) {
				if err != nil {
					return err
				}
				return ErrPersistentContextChanged
			}
		}
	}

	// A caller holding the just-consumed refresh token can still explicitly
	// sign out the family after a response was lost during rotation.
	if _, err = tx.ExecContext(ctx, `UPDATE auth_session_families SET revoked_at=clock_timestamp()
      WHERE id=$1::uuid AND revoked_at IS NULL`, family.id); err != nil {
		return err
	}
	if err = retireAccessTx(ctx, tx, family.access); err != nil {
		return err
	}
	return tx.Commit()
}
