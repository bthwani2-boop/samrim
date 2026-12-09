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

// NewHandler mounts one canonical read/write serving mux in either isolated mode.
// Readiness uses the same admitted database and peer configuration; its database
// admission remains independent of financial authorization.
func NewHandler(db *sql.DB, identityOrigin, dshOrigin string, containerMode bool, browserOrigins, grantCA string) (http.Handler, error) {
	origins, err := parseBrowserOrigins(browserOrigins)
	if err != nil {
		return nil, err
	}
	peers, err := newOwnerPeers(identityOrigin, dshOrigin, containerMode)
	if err != nil {
		return nil, err
	}
	peers.identity, err = peers.identity.withGrantVerifier(grantCA, len(origins) != 0, containerMode)
	if err != nil {
		return nil, err
	}
	if db == nil {
		return nil, errors.New("WLT financial reader unavailable")
	}
	mux := newWalletReadRoutes(peers, func(ctx context.Context, actorID string) (walletAmounts, error) {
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
	mountCaptainCodReadRoutes(mux, peers.identity,
		func(ctx context.Context, actorID string) (captainCodCoverage, error) {
			return readAdmittedRuntime(ctx, db, func(tx *sql.Tx) (captainCodCoverage, error) {
				return readCaptainCodCoverage(ctx, tx, actorID)
			})
		},
		func(ctx context.Context, actorID, assignmentID string) (captainCodHoldReadback, error) {
			return readAdmittedRuntime(ctx, db, func(tx *sql.Tx) (captainCodHoldReadback, error) {
				return readCaptainCodHold(ctx, tx, actorID, assignmentID)
			})
		},
	)
	mountCommissionReceivablesReadRoutes(mux, peers, func(ctx context.Context, storeID string) (commissionReceivablesSummary, error) {
		return readAdmittedRuntime(ctx, db, func(tx *sql.Tx) (commissionReceivablesSummary, error) {
			return readStoreCommissionReceivables(ctx, tx, storeID)
		})
	})
	mountCommissionRemittanceCommandRoute(mux, func(ctx context.Context, auth string, cmd commissionRemittanceCommand) (commissionRemittanceReceipt, time.Time, error) {
		return recordStoreCommissionRemittance(ctx, db, peers, auth, cmd)
	})
	mountBeneficiarySettlementRoutes(mux, peers.identity,
		func(ctx context.Context, actor, role string) (beneficiaryDestinationReadback, error) {
			return readAdmittedRuntime(ctx, db, func(tx *sql.Tx) (beneficiaryDestinationReadback, error) {
				return readBeneficiaryDestination(ctx, tx, actor, role)
			})
		},
		func(ctx context.Context, auth string, cmd beneficiaryDestinationCommand) (beneficiaryDestinationReceipt, time.Time, error) {
			return recordBeneficiaryDestination(ctx, db, peers.identity, auth, cmd)
		},
	)
	mountCaptainSettlementIntakeRoutes(mux, peers.identity,
		func(ctx context.Context, actor string) (captainSettlementIntakeReadback, error) {
			return readAdmittedRuntime(ctx, db, func(tx *sql.Tx) (captainSettlementIntakeReadback, error) {
				return readCaptainSettlementIntake(ctx, tx, actor)
			})
		},
		func(ctx context.Context, auth string, cmd captainSettlementIntakeCommand) (captainSettlementIntakeReceipt, time.Time, error) {
			return recordCaptainSettlementIntake(ctx, db, peers.identity, auth, cmd)
		},
	)
	mountManualWithdrawalCompensationRoutes(mux, peers.identity,
		func(ctx context.Context, withdrawalID string) (customerManualWithdrawalReadback, error) {
			return readAdmittedRuntime(ctx, db, func(tx *sql.Tx) (customerManualWithdrawalReadback, error) {
				return readCustomerManualWithdrawal(ctx, tx, withdrawalID)
			})
		},
		func(ctx context.Context, auth string, cmd customerManualWithdrawalEventCommand) (customerManualWithdrawalEventReceipt, time.Time, error) {
			return recordCustomerManualWithdrawalEvent(ctx, db, peers.identity, auth, cmd)
		},
		func(ctx context.Context, orderID string) (orderRefundCompensationsReadback, error) {
			return readAdmittedRuntime(ctx, db, func(tx *sql.Tx) (orderRefundCompensationsReadback, error) {
				return listOrderRefundCompensations(ctx, tx, orderID)
			})
		},
		func(ctx context.Context, auth string, cmd orderRefundCompensationCommand) (orderRefundCompensationReceipt, time.Time, error) {
			return recordOrderRefundCompensation(ctx, db, peers.identity, auth, cmd)
		},
	)
	mountAgreementCommandRoutes(mux,
		func(ctx context.Context, token string, d AgreementDecision) (string, time.Time, error) {
			return recordAgreementDecision(ctx, db, peers, token, d, merchantStage)
		},
		func(ctx context.Context, token string, d AgreementDecision) (string, time.Time, error) {
			return recordAgreementDecision(ctx, db, peers, token, d, financeStage)
		},
		func(ctx context.Context, token string, p AgreementProposal) (AgreementProposalReceipt, time.Time, error) {
			return recordAgreementProposal(ctx, db, peers, token, p)
		},
	)
	mux.HandleFunc("GET /health", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", "GET")
			failure(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED")
			return
		}
		if _, valid := walletTargetPlain.admit(r); !valid {
			failure(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		// A retired probe cannot attest readiness. Distinguish cancellation
		// from an invalid live representation without consuming more input.
		if !admitWalletRead(r) {
			if r.Context().Err() != nil {
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
			failure(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), time.Second)
		defer cancel()
		if ctx.Err() != nil ||
			(len(origins) != 0 && peers.identity.checkGrantReadiness(ctx) != nil) ||
			VerifyRuntimeAdmission(ctx, db) != nil ||
			peers.identity.checkHealth(ctx) != nil ||
			peers.checkDSHHealth(ctx) != nil || ctx.Err() != nil {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		w.WriteHeader(http.StatusOK)
	})
	return walletTransport(mux, origins), nil
}
