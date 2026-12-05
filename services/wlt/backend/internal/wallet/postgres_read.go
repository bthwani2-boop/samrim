package wallet

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"time"
)

const balanceSQL = `SELECT COALESCE(b.balance_yer,0)::text,COALESCE(b.available_yer,0)::text
	FROM (SELECT $1::text AS actor_id) a
	LEFT JOIN wlt.customer_wallet_availability b ON b.actor_id=a.actor_id
	LIMIT 2`

const captainPersonalFundingSQL = `SELECT COALESCE(b.balance_yer,0)::text
    FROM (SELECT $1::text AS actor_id) a
    LEFT JOIN wlt.captain_personal_funding_balances b ON b.actor_id=a.actor_id
    LIMIT 2`

// Singleton owner facts and table-valued command receipts must not select
// an arbitrary first row. The caller bounds the query to two rows; the
// second row is evidence of an invalid owner result, never a fallback.
func scanUniqueOwnerRow(ctx context.Context, tx *sql.Tx, query string, args []any, dest ...any) error {
	rows, err := tx.QueryContext(ctx, query, args...)
	if err != nil {
		return err
	}
	defer rows.Close()
	if !rows.Next() {
		if err := rows.Err(); err != nil {
			return err
		}
		return sql.ErrNoRows
	}
	if err := rows.Scan(dest...); err != nil {
		return err
	}
	if rows.Next() {
		return errors.New("ambiguous WLT owner result")
	}
	return rows.Err()
}

// Financial writes may commit only within the narrowest observed authority
// lifetime. The transaction itself is bound to the first observation; a
// later, shorter observation also bounds the final owner-catalog check.
// This is admission before dispatch, not atomic cross-owner revocation.
// Once COMMIT is dispatched, an uncertain result requires owner readback.
func commitFinancialTransaction(ctx context.Context, actor principal, verify func(context.Context) error, commit func() error) error {
	bounded, cancel := context.WithDeadline(ctx, actor.Expires)
	defer cancel()
	deadline, _ := bounded.Deadline()
	current := func() error {
		if err := bounded.Err(); err != nil {
			return err
		}
		if !time.Now().Before(deadline) {
			return context.DeadlineExceeded
		}
		return nil
	}
	if err := current(); err != nil {
		return err
	}
	if err := verify(bounded); err != nil {
		return err
	}
	if err := current(); err != nil {
		return err
	}
	return commit()
}

// Financial instants must be exact PostgreSQL microseconds and nonzero
// UTC RFC 3339 dates. Rounding changes replay and keyset identity.
func validFinancialInstant(at time.Time) bool {
	at = at.UTC()
	return !at.IsZero() && at.Year() >= 1 && at.Year() <= 9999 && at.Nanosecond()%1000 == 0
}

// NewHandler mounts one canonical read/write serving mux in either isolated mode.
// The entrypoint supplies the existing readiness callback; its database
// admission remains independent of financial authorization.
func NewHandler(db *sql.DB, identityOrigin, dshOrigin string, containerMode bool, health http.HandlerFunc, browserOrigins, grantCA string) (http.Handler, error) {
	origins, err := parseBrowserOrigins(browserOrigins)
	if err != nil {
		return nil, err
	}
	peers, err := newAgreementPeers(identityOrigin, dshOrigin, containerMode)
	if err != nil {
		return nil, err
	}
	peers.identity, err = peers.identity.withGrantVerifier(grantCA, len(origins) != 0, containerMode)
	if err != nil {
		return nil, err
	}
	mux, err := newWalletHandler(db, peers)
	if err != nil {
		return nil, err
	}
	mountAgreementCommandRoutes(mux,
		func(ctx context.Context, token string, d AgreementDecision) (string, error) {
			return recordAgreementDecision(ctx, db, peers, token, d, merchantStage)
		},
		func(ctx context.Context, token string, d AgreementDecision) (string, error) {
			return recordAgreementDecision(ctx, db, peers, token, d, financeStage)
		},
		func(ctx context.Context, token string, p AgreementProposal) (AgreementProposalReceipt, error) {
			return recordAgreementProposal(ctx, db, peers, token, p)
		},
	)
	if health != nil {
		mux.HandleFunc("GET /health", func(w http.ResponseWriter, r *http.Request) {
			if r.Method != http.MethodGet {
				w.Header().Set("Allow", "GET")
				failure(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED")
				return
			}
			if !admitWalletRead(r, false) {
				failure(w, http.StatusBadRequest, "INVALID_REQUEST")
				return
			}
			if len(origins) != 0 {
				// The configured browser resolver and existing owner checks
				// share the original bounded readiness lifetime.
				ctx, cancel := context.WithTimeout(r.Context(), time.Second)
				defer cancel()
				if peers.identity.checkGrantReadiness(ctx) != nil {
					w.Header().Set("Cache-Control", "no-store")
					w.WriteHeader(http.StatusServiceUnavailable)
					return
				}
				r = r.WithContext(ctx)
			}
			health(w, r)
		})
	}
	return walletTransport(mux, origins), nil
}

// The projection and its catalog admission use one actual PostgreSQL
// connection. READ COMMITTED provides fresh observations around the bounded
// projection read, including after a lock wait. No financial read can publish
// a result from a rejected transaction. Identity and DSH are still checked
// independently by the existing HTTP authority boundary.
func readAdmittedRuntime[T any](ctx context.Context, db *sql.DB, read func(*sql.Tx) (T, error)) (T, error) {
	var empty T
	tx, err := db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted, ReadOnly: true})
	if err != nil {
		return empty, err
	}
	defer tx.Rollback()
	if err := VerifyRuntimeAdmission(ctx, tx); err != nil {
		return empty, err
	}
	result, err := read(tx)
	if err != nil {
		return empty, err
	}
	if err := VerifyRuntimeAdmission(ctx, tx); err != nil {
		return empty, err
	}
	if err := tx.Commit(); err != nil {
		return empty, err
	}
	return result, nil
}

func newWalletHandler(db *sql.DB, peers agreementPeers) (*http.ServeMux, error) {
	if db == nil {
		return nil, errors.New("WLT financial reader unavailable")
	}
	return newHandlerWithPeers(peers, func(ctx context.Context, actorID string) (walletAmounts, error) {
		return readAdmittedRuntime(ctx, db, func(tx *sql.Tx) (walletAmounts, error) {
			var balance walletAmounts
			err := scanUniqueOwnerRow(ctx, tx, balanceSQL, []any{actorID}, &balance.Posted, &balance.Available)
			return balance, err
		})
	}, func(ctx context.Context, actorID, role string, cursor *historyCursor) (fundingHistory, error) {
		return readAdmittedRuntime(ctx, db, func(tx *sql.Tx) (fundingHistory, error) {
			return readFundingHistory(ctx, tx, actorID, role, cursor)
		})
	}, func(ctx context.Context, storeID string) (agreementResult, error) {
		return readAdmittedRuntime(ctx, db, func(tx *sql.Tx) (agreementResult, error) {
			return readAgreement(ctx, tx, storeID)
		})
	}, func(ctx context.Context, actor, checkout string) (allocationReadback, error) {
		return readAdmittedRuntime(ctx, db, func(tx *sql.Tx) (allocationReadback, error) {
			return readOrderPaymentAllocation(ctx, tx, actor, checkout)
		})
	}, func(ctx context.Context, actorID string) (string, error) {
		return readAdmittedRuntime(ctx, db, func(tx *sql.Tx) (string, error) {
			var posted string
			err := scanUniqueOwnerRow(ctx, tx, captainPersonalFundingSQL, []any{actorID}, &posted)
			return posted, err
		})
	})
}
