package session

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"math/big"
	"regexp"
)

var (
	syntheticPhone = regexp.MustCompile(`^\+9677[01237][0-9]{7}$`)
	phoneTicket    = regexp.MustCompile(`^[a-f0-9]{48}$`)
	phoneCode      = regexp.MustCompile(`^[0-9]{6}$`)
)

type phoneChallengeLimit struct {
	retryAfterSeconds int
}

func (e *phoneChallengeLimit) Error() string { return "phone challenge rate limited" }

func digestPhoneCode(key []byte, ticket, code string) []byte {
	mac := hmac.New(sha256.New, key)
	mac.Write([]byte(ticket + ":" + code))
	return mac.Sum(nil)
}

func (r *PostgresReader) issuePhoneChallenge(ctx context.Context, key []byte, phone string) (string, string, error) {
	random := make([]byte, 24)
	if _, err := rand.Read(random); err != nil {
		return "", "", err
	}
	ticket := hex.EncodeToString(random)
	number, err := rand.Int(rand.Reader, big.NewInt(1_000_000))
	if err != nil {
		return "", "", err
	}
	code := fmt.Sprintf("%06d", number.Int64())
	tx, err := r.begin(ctx, false)
	if err != nil {
		return "", "", err
	}
	defer tx.Rollback()
	// One row per phone bounds generation across concurrent senders and
	// invalidates old tickets on resend. A consumed proof can skip the resend
	// cooldown while still spending from the same per-phone send window.
	err = tx.QueryRowContext(ctx, `
		INSERT INTO customer_phone_challenges AS c
		  (phone,ticket,code_digest,window_started_at,sends,issued_at,expires_at)
		VALUES ($1,$2,$3,clock_timestamp(),1,clock_timestamp(),clock_timestamp()+interval '5 minutes')
		ON CONFLICT (phone) DO UPDATE SET
		  ticket=EXCLUDED.ticket, code_digest=EXCLUDED.code_digest,
		  window_started_at=CASE WHEN c.window_started_at<=clock_timestamp()-interval '15 minutes'
		    THEN clock_timestamp() ELSE c.window_started_at END,
		  sends=CASE WHEN c.window_started_at<=clock_timestamp()-interval '15 minutes' THEN 1 ELSE c.sends+1 END,
		  attempts=0, consumed=false, issued_at=clock_timestamp(), expires_at=clock_timestamp()+interval '5 minutes'
		WHERE (c.issued_at<=clock_timestamp()-interval '1 minute' OR (c.consumed AND c.attempts>0))
		  AND (c.sends<3 OR c.window_started_at<=clock_timestamp()-interval '15 minutes')
		RETURNING ticket`, phone, ticket, digestPhoneCode(key, ticket, code)).Scan(&ticket)
	if errors.Is(err, sql.ErrNoRows) {
		// ON CONFLICT keeps the row locked even when the update is refused.
		var seconds int
		err = tx.QueryRowContext(ctx, `
			SELECT GREATEST(1,ceil(EXTRACT(EPOCH FROM (GREATEST(
				CASE WHEN consumed AND attempts>0 THEN issued_at ELSE issued_at+interval '1 minute' END,
				CASE WHEN sends>=3 THEN window_started_at+interval '15 minutes' ELSE issued_at END
			)-clock_timestamp()))))::integer
			FROM customer_phone_challenges WHERE phone=$1`, phone).Scan(&seconds)
		if err != nil {
			return "", "", err
		}
		return "", "", &phoneChallengeLimit{retryAfterSeconds: seconds}
	}
	if err != nil {
		return "", "", err
	}
	if err = tx.Commit(); err != nil {
		return "", "", err
	}
	return ticket, code, nil
}

// A delivery failure occurs after the durable challenge insert but before the
// caller receives the ticket. Invalidate that orphaned proof, permitting a
// prompt retry without refunding the send count or weakening rate limits.
// The ticket predicate prevents a delayed cleanup from cancelling a resend.
func (r *PostgresReader) cancelUndeliveredPhoneChallenge(ctx context.Context, ticket string) error {
	tx, err := r.begin(ctx, false)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	_, err = tx.ExecContext(ctx, `UPDATE customer_phone_challenges
		SET consumed=true, issued_at=clock_timestamp()-interval '2 minutes',
		    expires_at=clock_timestamp()
		WHERE ticket=$1 AND NOT consumed`, ticket)
	if err != nil {
		return err
	}
	return tx.Commit()
}

func (r *PostgresReader) verifyPhoneChallenge(ctx context.Context, key []byte, ticket, code string) (IssuedRoleSession, error) {
	tx, err := r.begin(ctx, false)
	if err != nil {
		return IssuedRoleSession{}, err
	}
	defer tx.Rollback()
	actor, err := lockPhoneChallenge(ctx, tx, key, ticket, code)
	if err != nil {
		return IssuedRoleSession{}, err
	}
	return issueRoleSessionTx(ctx, tx, actor.id, "customer", actor.version, actor.customerRoleVersion)
}

type verifiedPhoneActor struct {
	id                           string
	version, customerRoleVersion int64
}

// A valid proof leaves the challenge and verified actor locked for issuance.
// Denials that count against the challenge commit before returning.
func lockPhoneChallenge(ctx context.Context, tx *sql.Tx, key []byte, ticket, code string) (verifiedPhoneActor, error) {
	var phone string
	var digest []byte
	err := tx.QueryRowContext(ctx, `SELECT phone,code_digest FROM customer_phone_challenges
		WHERE ticket=$1 FOR UPDATE`, ticket).Scan(&phone, &digest)
	if errors.Is(err, sql.ErrNoRows) {
		return verifiedPhoneActor{}, ErrUnauthorized
	}
	if err != nil {
		return verifiedPhoneActor{}, err
	}
	valid := hmac.Equal(digest, digestPhoneCode(key, ticket, code))
	res, err := tx.ExecContext(ctx, `UPDATE customer_phone_challenges SET attempts=attempts+1,consumed=$2
		WHERE ticket=$1 AND NOT consumed AND attempts<5 AND expires_at>clock_timestamp()`, ticket, valid)
	if err != nil {
		return verifiedPhoneActor{}, err
	}
	count, err := res.RowsAffected()
	if err != nil {
		return verifiedPhoneActor{}, err
	}
	if count == 0 {
		return verifiedPhoneActor{}, ErrUnauthorized
	}
	if !valid {
		return commitPhoneDenial(tx)
	}

	// The verified phone is unique. Existing actors keep their ID and standing.
	// An actor with an old unbound record cannot be claimed by a caller-provided ID.
	var actorID string
	err = tx.QueryRowContext(ctx, `INSERT INTO actors(id,status,verified_phone,verified_at)
		VALUES (gen_random_uuid()::text,'ACTIVE',$1,clock_timestamp())
		ON CONFLICT (verified_phone) DO NOTHING RETURNING id`, phone).Scan(&actorID)
	if err == nil {
		_, err = tx.ExecContext(ctx, `INSERT INTO actor_roles(actor_id,role,status) VALUES ($1,'customer','ACTIVE')`, actorID)
	}
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return verifiedPhoneActor{}, err
	}
	var actorVersion, roleVersion int64
	err = tx.QueryRowContext(ctx, `SELECT a.id,a.auth_version,r.version FROM actors a
		JOIN actor_roles r ON r.actor_id=a.id AND r.role='customer'
		WHERE a.verified_phone=$1 AND a.verified_at<=clock_timestamp()
		  AND a.status='ACTIVE' AND r.status='ACTIVE' FOR UPDATE OF a,r`, phone).
		Scan(&actorID, &actorVersion, &roleVersion)
	if errors.Is(err, sql.ErrNoRows) {
		return commitPhoneDenial(tx)
	}
	if err != nil {
		return verifiedPhoneActor{}, err
	}
	var stillCurrent bool
	err = tx.QueryRowContext(ctx, `SELECT expires_at>clock_timestamp()
		FROM customer_phone_challenges WHERE ticket=$1`, ticket).Scan(&stillCurrent)
	if err != nil {
		return verifiedPhoneActor{}, err
	}
	if !stillCurrent {
		return verifiedPhoneActor{}, ErrUnauthorized
	}
	return verifiedPhoneActor{actorID, actorVersion, roleVersion}, nil
}

func commitPhoneDenial(tx *sql.Tx) (verifiedPhoneActor, error) {
	if err := tx.Commit(); err != nil {
		return verifiedPhoneActor{}, err
	}
	return verifiedPhoneActor{}, ErrUnauthorized
}
