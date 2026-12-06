package session

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/go-webauthn/webauthn/protocol"
	"github.com/go-webauthn/webauthn/webauthn"
)

// OperatorPasskeyAuth uses the signed WebAuthn library and canonical Identity
// sessions. This service never bootstraps or self-enrolls the original Owner.
type OperatorPasskeyAuth struct {
	owner *PostgresReader
	rp    *webauthn.WebAuthn
	rpID  string
	// Initial Root enrollment is a narrower opt-in than ordinary Passkey login.
	initialRootOrigin string
	// Exact local refoundation development only; never bypasses the original
	// owner singleton, WebAuthn verification or protected database gates.
	allowExistingSyntheticOperators bool
}

type OperatorPasskeyAssertionOptions struct {
	CeremonyID string                        `json:"ceremonyId"`
	Options    *protocol.CredentialAssertion `json:"options"`
}

func NewOperatorPasskeyAuth(owner *PostgresReader, policy OperatorPasskeyOriginPolicy, isolated bool) (*OperatorPasskeyAuth, error) {
	if owner == nil || owner.db == nil || !IsIsolatedTestSchema(owner.schema) {
		return nil, errors.New("isolated Identity owner unavailable")
	}
	if err := validateOperatorPasskeyOriginPolicy(policy, isolated); err != nil {
		return nil, err
	}
	rp, err := webauthn.New(&webauthn.Config{
		RPID: policy.RPID, RPDisplayName: "BThwani Operator",
		RPOrigins:              append([]string(nil), policy.Origins...),
		RPAllowCrossOrigin:     false,
		AuthenticatorSelection: protocol.AuthenticatorSelection{UserVerification: protocol.VerificationRequired},
		AttestationPreference:  protocol.PreferNoAttestation,
	})
	if err != nil {
		return nil, fmt.Errorf("invalid WebAuthn RP configuration: %w", err)
	}
	rootOrigin := ""
	if policy.AllowsInitialOperatorBootstrap() {
		rootOrigin = policy.Origins[0]
	}
	return &OperatorPasskeyAuth{owner: owner, rp: rp, rpID: policy.RPID, initialRootOrigin: rootOrigin}, nil
}

func operatorPasskeyRandom32() ([]byte, error) {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		return nil, err
	}
	return b, nil
}

func (s *OperatorPasskeyAuth) Begin(ctx context.Context) (OperatorPasskeyAssertionOptions, error) {
	return s.begin(ctx, nil)
}

func (s *OperatorPasskeyAuth) browserScopeAllowed(scope browserSessionScope) bool {
	return s != nil && s.rpID == "localhost" && s.initialRootOrigin == localOperatorOrigin &&
		scope.role == "operator" && scope.origin == s.initialRootOrigin &&
		isolatedBrowserOrigin(scope.owner, "identity.bthwani.localhost")
}

func operatorCeremonyKey(id []byte, scope *browserSessionScope) []byte {
	if scope == nil {
		return id
	}
	var nonce [32]byte
	copy(nonce[:], id)
	digest := scope.digest(nonce, "passkey-ceremony")
	return digest[:]
}

func (s *OperatorPasskeyAuth) begin(ctx context.Context, scope *browserSessionScope) (OperatorPasskeyAssertionOptions, error) {
	if scope != nil && !s.browserScopeAllowed(*scope) {
		return OperatorPasskeyAssertionOptions{}, ErrForbidden
	}
	if s == nil || s.owner == nil || s.rp == nil {
		return OperatorPasskeyAssertionOptions{}, errors.New("WebAuthn Identity owner not configured")
	}
	options, data, err := s.rp.BeginDiscoverableLogin(webauthn.WithUserVerification(protocol.VerificationRequired))
	if err != nil {
		return OperatorPasskeyAssertionOptions{}, err
	}
	if options.Response.UserVerification != protocol.VerificationRequired ||
		data.UserVerification != protocol.VerificationRequired || data.AuthorizeUVInitialization {
		return OperatorPasskeyAssertionOptions{}, ErrUnauthorized
	}
	challenge, err := base64.RawURLEncoding.Strict().DecodeString(data.Challenge)
	if err != nil || len(challenge) < 32 {
		return OperatorPasskeyAssertionOptions{}, ErrUnauthorized
	}
	id, err := operatorPasskeyRandom32()
	if err != nil {
		return OperatorPasskeyAssertionOptions{}, err
	}
	encoded, err := json.Marshal(data)
	if err != nil {
		return OperatorPasskeyAssertionOptions{}, err
	}
	tx, err := s.owner.begin(ctx, false)
	if err != nil {
		return OperatorPasskeyAssertionOptions{}, err
	}
	defer tx.Rollback()
	_, err = tx.ExecContext(ctx, `INSERT INTO operator_passkey_ceremonies
      (ceremony_id,challenge,kind,rp_id,session_data,expires_at)
      VALUES ($1,$2,'AUTHENTICATE',$3,$4,clock_timestamp()+interval '4 minutes')`,
		operatorCeremonyKey(id, scope), challenge, s.rpID, string(encoded))
	if err != nil {
		return OperatorPasskeyAssertionOptions{}, err
	}
	if err = tx.Commit(); err != nil {
		return OperatorPasskeyAssertionOptions{}, err
	}
	return OperatorPasskeyAssertionOptions{CeremonyID: base64.RawURLEncoding.EncodeToString(id), Options: options}, nil
}

type operatorPasskeyUser struct {
	actorID    string
	handle     []byte
	credential webauthn.Credential
}

func (u *operatorPasskeyUser) WebAuthnID() []byte          { return append([]byte(nil), u.handle...) }
func (u *operatorPasskeyUser) WebAuthnName() string        { return "Operator" }
func (u *operatorPasskeyUser) WebAuthnDisplayName() string { return "Operator" }
func (u *operatorPasskeyUser) WebAuthnCredentials() []webauthn.Credential {
	return []webauthn.Credential{u.credential}
}

func (s *OperatorPasskeyAuth) Finish(ctx context.Context, ceremonyID string, assertionJSON []byte) (IssuedRoleSession, error) {
	return finishOperatorPasskey(s, ctx, ceremonyID, assertionJSON, nil, func(ctx context.Context, tx *sql.Tx, actor string, av, rv int64) (IssuedRoleSession, error) {
		return issueRoleSessionTx(ctx, tx, actor, "operator", av, rv)
	})
}

func (s *OperatorPasskeyAuth) finishBrowser(ctx context.Context, scope browserSessionScope, ceremonyID string, assertionJSON []byte) (PersistentRotation, error) {
	if !s.browserScopeAllowed(scope) {
		return PersistentRotation{}, ErrForbidden
	}
	return finishOperatorPasskey(s, ctx, ceremonyID, assertionJSON, &scope, func(ctx context.Context, tx *sql.Tx, actor string, av, rv int64) (PersistentRotation, error) {
		return s.owner.issueBrowserSessionTx(ctx, tx, scope, actor, av, rv)
	})
}

func finishOperatorPasskey[T any](s *OperatorPasskeyAuth, ctx context.Context, ceremonyID string, assertionJSON []byte, scope *browserSessionScope,
	issue func(context.Context, *sql.Tx, string, int64, int64) (T, error)) (T, error) {
	var zero T
	if s == nil || s.owner == nil || s.rp == nil {
		return zero, errors.New("WebAuthn Identity owner not configured")
	}
	if len(assertionJSON) == 0 || len(assertionJSON) > 65536 {
		return zero, ErrUnauthorized
	}
	id, err := base64.RawURLEncoding.Strict().DecodeString(ceremonyID)
	if err != nil || len(id) != 32 || base64.RawURLEncoding.EncodeToString(id) != ceremonyID {
		return zero, ErrUnauthorized
	}
	id = operatorCeremonyKey(id, scope)
	tx, err := s.owner.begin(ctx, false)
	if err != nil {
		return zero, err
	}
	defer tx.Rollback()
	var storedSession, storedChallenge []byte
	err = tx.QueryRowContext(ctx, `SELECT session_data,challenge
        FROM operator_passkey_ceremonies
        WHERE ceremony_id=$1 AND kind='AUTHENTICATE' AND rp_id=$2
          AND consumed_at IS NULL AND expires_at>clock_timestamp()
        FOR UPDATE`, id, s.rpID).Scan(&storedSession, &storedChallenge)
	if errors.Is(err, sql.ErrNoRows) {
		return zero, ErrUnauthorized
	}
	if err != nil {
		return zero, err
	}
	var sessionData webauthn.SessionData
	if err = json.Unmarshal(storedSession, &sessionData); err != nil {
		return zero, err
	}
	challenge, err := base64.RawURLEncoding.Strict().DecodeString(sessionData.Challenge)
	if err != nil || !bytes.Equal(challenge, storedChallenge) ||
		sessionData.UserVerification != protocol.VerificationRequired ||
		sessionData.AuthorizeUVInitialization ||
		sessionData.GetRelyingPartyID(s.rpID) != s.rpID {
		return zero, ErrUnauthorized
	}
	parsed, parseErr := parseOperatorPasskeyAssertion(assertionJSON)

	var actorVersion, roleVersion int64
	var user *operatorPasskeyUser
	handler := func(rawID, userHandle []byte) (webauthn.User, error) {
		var actor string
		var storedHandle, rawCredential []byte
		var storedCounter int64
		var storedBE, storedBS bool
		err := tx.QueryRowContext(ctx, `SELECT c.actor_id,u.user_handle,c.credential_json,
            c.sign_count,c.backup_eligible,c.backup_state,a.auth_version,ar.version
            FROM operator_passkey_credentials c
            JOIN operator_passkey_users u ON u.rp_id=c.rp_id AND u.actor_id=c.actor_id
            JOIN actors a ON a.id=c.actor_id
            JOIN actor_roles ar ON ar.actor_id=a.id AND ar.role='operator'
            WHERE c.rp_id=$1 AND c.credential_id=$2 AND u.user_handle=$3
              AND c.revoked_at IS NULL AND NOT c.clone_warning
              AND a.status='ACTIVE' AND ar.status='ACTIVE'
            FOR UPDATE OF c FOR NO KEY UPDATE OF a,ar`, s.rpID, rawID, userHandle).Scan(
			&actor, &storedHandle, &rawCredential, &storedCounter, &storedBE, &storedBS,
			&actorVersion, &roleVersion)
		if err != nil {
			return nil, ErrUnauthorized
		}
		var credential webauthn.Credential
		if err = json.Unmarshal(rawCredential, &credential); err != nil {
			return nil, ErrUnauthorized
		}
		if !bytes.Equal(credential.ID, rawID) || !bytes.Equal(storedHandle, userHandle) ||
			int64(credential.Authenticator.SignCount) != storedCounter ||
			credential.Flags.BackupEligible != storedBE || credential.Flags.BackupState != storedBS ||
			!credential.Flags.UserVerified {
			return nil, ErrUnauthorized
		}
		user = &operatorPasskeyUser{actorID: actor, handle: storedHandle, credential: credential}
		return user, nil
	}
	var verifiedUser webauthn.User
	var verifiedCredential *webauthn.Credential
	var validationErr error
	if parseErr == nil {
		verifiedUser, verifiedCredential, validationErr = s.rp.ValidatePasskeyLogin(handler, sessionData, parsed)
	}
	if parseErr != nil || validationErr != nil || user == nil ||
		verifiedUser != user || verifiedCredential == nil ||
		!bytes.Equal(verifiedCredential.ID, user.credential.ID) {
		return zero, s.operatorPasskeyReject(ctx, tx, id)
	}
	// Clone detection is a critical failure, not an acceptable risk score.
	if verifiedCredential.Authenticator.CloneWarning {
		_, err = tx.ExecContext(ctx, `UPDATE operator_passkey_credentials SET
            clone_warning=true,revoked_at=clock_timestamp()
            WHERE rp_id=$1 AND credential_id=$2 AND revoked_at IS NULL`,
			s.rpID, verifiedCredential.ID)
		if err != nil {
			return zero, err
		}
		if err = invalidateOperatorSessionsTx(ctx, tx, user.actorID); err != nil {
			return zero, err
		}
		_, err = tx.ExecContext(ctx, `UPDATE operator_passkey_ceremonies
            SET consumed_at=clock_timestamp() WHERE ceremony_id=$1`, id)
		if err != nil {
			return zero, err
		}
		digest := sha256.Sum256(verifiedCredential.ID)
		if err = operatorPasskeyAudit(ctx, tx, user.actorID, digest[:], "CREDENTIAL_REVOKED"); err != nil {
			return zero, err
		}
		if err = tx.Commit(); err != nil {
			return zero, err
		}
		return zero, ErrUnauthorized
	}

	updatedCredential, err := json.Marshal(verifiedCredential)
	if err != nil {
		return zero, err
	}
	change, err := tx.ExecContext(ctx, `UPDATE operator_passkey_credentials
        SET credential_json=$3,sign_count=$4,backup_state=$5,last_used_at=clock_timestamp()
        WHERE rp_id=$1 AND credential_id=$2 AND revoked_at IS NULL
          AND NOT clone_warning AND sign_count<=$4`,
		s.rpID, verifiedCredential.ID, string(updatedCredential),
		verifiedCredential.Authenticator.SignCount, verifiedCredential.Flags.BackupState)
	if err != nil {
		return zero, err
	}
	count, err := change.RowsAffected()
	if err != nil {
		return zero, err
	}
	if count != 1 {
		return zero, ErrUnauthorized
	}
	_, err = tx.ExecContext(ctx, `UPDATE operator_passkey_ceremonies
        SET consumed_at=clock_timestamp() WHERE ceremony_id=$1 AND consumed_at IS NULL`, id)
	if err != nil {
		return zero, err
	}
	digest := sha256.Sum256(verifiedCredential.ID)
	if err = operatorPasskeyAudit(ctx, tx, user.actorID, digest[:], "AUTHENTICATED"); err != nil {
		return zero, err
	}
	// Canonical role issuer commits the same transaction as nonce consumption,
	// credential counter persistence and audit; no partial role issuance.
	return issue(ctx, tx, user.actorID, actorVersion, roleVersion)
}

func (s *OperatorPasskeyAuth) operatorPasskeyReject(ctx context.Context, tx *sql.Tx, id []byte) error {
	if _, err := tx.ExecContext(ctx, `UPDATE operator_passkey_ceremonies
        SET consumed_at=clock_timestamp() WHERE ceremony_id=$1 AND consumed_at IS NULL`, id); err != nil {
		return err
	}
	if err := operatorPasskeyAudit(ctx, tx, nil, nil, "AUTH_REJECTED"); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	return ErrUnauthorized
}

func operatorPasskeyAudit(ctx context.Context, tx *sql.Tx, actor any, credentialDigest []byte, event string) error {
	id, err := operatorPasskeyRandom32()
	if err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, `INSERT INTO operator_passkey_audit
        (event_id,actor_id,credential_id_digest,event_kind)
        VALUES($1,$2,$3,$4)`, id, actor, credentialDigest, event)
	return err
}
