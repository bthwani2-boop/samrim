package wallet

import (
	"context"
	"database/sql"
	"encoding/json/v2"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"
)

const agreementCommandMaxBody = 4096

type agreementDecisionWire struct {
	Version             int64  `json:"version"`
	ProposalOperationID string `json:"proposalOperationId"`
	OperationID         string `json:"operationId"`
	Decision            string `json:"decision"`
	Reason              string `json:"reason"`
}

type agreementDecisionReceipt struct {
	StoreID             string `json:"storeId"`
	Version             int64  `json:"version"`
	ProposalOperationID string `json:"proposalOperationId"`
	OperationID         string `json:"operationId"`
	State               string `json:"state"`
}

type agreementDecisionExecutor func(context.Context, string, AgreementDecision) (string, error)

// NewIsolatedServingHandler mounts the existing reader and command owner on
// one native mux. Separate credentials remain subject to their own admission.
func NewIsolatedServingHandler(reader, command *sql.DB, identityOrigin, dshOrigin string, containerMode bool) (http.Handler, error) {
	if command == nil {
		return nil, errors.New("isolated agreement command database unavailable")
	}
	peers, err := newAgreementPeers(identityOrigin, dshOrigin, containerMode)
	if err != nil {
		return nil, err
	}
	mux, err := newWalletHandler(reader, identityOrigin, containerMode, dshOrigin)
	if err != nil {
		return nil, err
	}
	mountAgreementCommandRoutes(mux,
		func(ctx context.Context, token string, d AgreementDecision) (string, error) {
			return recordAgreementDecision(ctx, command, peers, token, d, merchantStage)
		},
		func(ctx context.Context, token string, d AgreementDecision) (string, error) {
			return recordAgreementDecision(ctx, command, peers, token, d, financeStage)
		},
		func(ctx context.Context, token string, p AgreementProposal) (AgreementProposalReceipt, error) {
			return recordAgreementProposal(ctx, command, peers, token, p)
		},
	)
	return canonicalWalletPaths(mux), nil
}

func mountAgreementCommandRoutes(mux *http.ServeMux, merchant, finance agreementDecisionExecutor, propose agreementProposalExecutor) {
	mux.HandleFunc("/v1/merchants/stores/{storeID}/commercial-agreement/decisions", agreementDecisionHandler(merchantStage, merchant))
	mux.HandleFunc("/v1/operators/stores/{storeID}/commercial-agreement/decisions", agreementDecisionHandler(financeStage, finance))
	mux.HandleFunc("/v1/operators/stores/{storeID}/commercial-agreement/proposals", agreementProposalHandler(propose))
}

// Admit one complete bounded JSON document before invoking either command
// owner. Chunked/HTTP2 framing is supported, but not contradictory metadata
// or an uncontracted trailer (including one discovered only at EOF).
func decodeAgreementCommandBody(w http.ResponseWriter, r *http.Request, input any) bool {
	if !admitsWalletEnvelope(r, false) || !admitsJSONMedia(r.Header.Values("Content-Type")) ||
		r.Body == nil || r.ContentLength < -1 || r.ContentLength == 0 || r.ContentLength > agreementCommandMaxBody ||
		(len(r.TransferEncoding) != 0 && (len(r.TransferEncoding) != 1 || r.TransferEncoding[0] != "chunked" || r.ContentLength != -1)) {
		return false
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, agreementCommandMaxBody))
	if err != nil || len(body) == 0 || (r.ContentLength >= 0 && int64(len(body)) != r.ContentLength) || !admitsWalletEnvelope(r, false) {
		return false
	}
	return json.Unmarshal(body, input, json.RejectUnknownMembers(true)) == nil
}

func decodeAgreementDecision(w http.ResponseWriter, r *http.Request, stage decisionStage) (AgreementDecision, bool) {
	var wire agreementDecisionWire
	if !decodeAgreementCommandBody(w, r, &wire) {
		return AgreementDecision{}, false
	}
	d := AgreementDecision{StoreID: r.PathValue("storeID"), Version: wire.Version,
		ProposalOperationID: wire.ProposalOperationID, OperationID: wire.OperationID,
		Decision: wire.Decision, Reason: wire.Reason}
	return d, validAgreementDecision(d, stage)
}

func agreementDecisionHandler(stage decisionStage, execute agreementDecisionExecutor) http.HandlerFunc {
	return agreementCommandHandler("DECISION_CONFLICT", "DECISION_UNCONFIRMED",
		func(w http.ResponseWriter, r *http.Request) (AgreementDecision, bool) {
			return decodeAgreementDecision(w, r, stage)
		},
		func(ctx context.Context, token string, d AgreementDecision) (agreementDecisionReceipt, error) {
			if execute == nil {
				return agreementDecisionReceipt{}, ErrAgreementUnconfirmed
			}
			state, err := execute(ctx, token, d)
			if err != nil {
				return agreementDecisionReceipt{}, err
			}
			if state != "RECORDED" && state != "REPLAYED" {
				return agreementDecisionReceipt{}, ErrAgreementUnconfirmed
			}
			return agreementDecisionReceipt{StoreID: d.StoreID, Version: d.Version,
				ProposalOperationID: d.ProposalOperationID, OperationID: d.OperationID, State: state}, nil
		})
}

func agreementCommandHandler[I, R any](conflict, unconfirmed string,
	decode func(http.ResponseWriter, *http.Request) (I, bool),
	execute func(context.Context, string, I) (R, error)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !storeIDRule.MatchString(r.PathValue("storeID")) {
			failure(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", "POST")
			failure(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED")
			return
		}
		auth := r.Header.Values("Authorization")
		if len(auth) != 1 || !validBearer(auth[0]) {
			failure(w, http.StatusUnauthorized, "UNAUTHORIZED")
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 4*time.Second)
		defer cancel()
		input, valid := decode(w, r)
		if !valid {
			failure(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		if ctx.Err() != nil {
			failure(w, http.StatusServiceUnavailable, unconfirmed)
			return
		}
		result, err := execute(ctx, strings.TrimPrefix(auth[0], "Bearer "), input)
		switch {
		case errors.Is(err, ErrAgreementInvalid):
			failure(w, http.StatusBadRequest, "INVALID_REQUEST")
		case errors.Is(err, ErrAgreementUnauthorized):
			failure(w, http.StatusUnauthorized, "UNAUTHORIZED")
		case errors.Is(err, ErrAgreementForbidden):
			failure(w, http.StatusForbidden, "FORBIDDEN")
		case errors.Is(err, ErrAgreementConflict):
			failure(w, http.StatusConflict, conflict)
		case err != nil || ctx.Err() != nil:
			// The owner may have committed before transport confirmation was lost.
			// Never claim rejection, activate terms or retry with a new operation ID.
			failure(w, http.StatusServiceUnavailable, unconfirmed)
		default:
			reply(w, http.StatusOK, result)
		}
	}
}
