package catalog

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/ownerschema"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/publicid"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/storeaccess"
)

var errSharedDraftVerticalUnavailable = errors.New("shared Product draft vertical unavailable")

type sharedCatalogDraftChange struct {
	OperationID string `json:"operationId"`
	Name        string `json:"name"`
	Reason      string `json:"reason"`
}

type sharedCatalogDraftReceipt struct {
	ActorID     string `json:"actorId"`
	VerticalID  string `json:"verticalId"`
	OperationID string `json:"operationId"`
	ProductID   string `json:"productId"`
	VariantID   string `json:"variantId"`
	Name        string `json:"name"`
	Replay      bool   `json:"replay"`
}

func (g *Catalog) createSharedCatalogDraft(ctx context.Context, tx *sql.Tx, actor, vertical string, change sharedCatalogDraftChange) (sharedCatalogDraftReceipt, error) {
	receipt := sharedCatalogDraftReceipt{ActorID: actor, VerticalID: vertical, OperationID: change.OperationID, Name: change.Name}
	encoded, err := json.Marshal(struct {
		Vertical string
		Change   sharedCatalogDraftChange
	}{vertical, change})
	if err != nil {
		return receipt, ErrInvalidCatalogChange
	}
	digest := sha256.Sum256(encoded)
	fingerprint := hex.EncodeToString(digest[:])
	if err := ownerschema.BindTransaction(ctx, tx, g.schema); err != nil {
		return receipt, storeaccess.ErrStoreOwnerUnavailable
	}
	if _, err = tx.ExecContext(ctx, "SELECT pg_advisory_xact_lock(84934,hashtext($1))", actor); err != nil {
		return receipt, storeaccess.ErrStoreOwnerUnavailable
	}
	var priorHash, priorVertical, priorName string
	err = tx.QueryRowContext(ctx, `SELECT request_hash,vertical_id,product_id,variant_id,name FROM catalog_shared_product_commands
		WHERE actor_id=$1 AND operation_id=$2`, actor, change.OperationID).
		Scan(&priorHash, &priorVertical, &receipt.ProductID, &receipt.VariantID, &priorName)
	if err == nil {
		if priorHash != fingerprint || priorVertical != vertical || priorName != change.Name {
			return receipt, storeaccess.ErrOperationConflict
		}
		if !publicid.Valid(receipt.ProductID) || !publicid.Valid(receipt.VariantID) {
			return receipt, storeaccess.ErrStoreOwnerUnavailable
		}
		receipt.Replay = true
		return receipt, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return receipt, storeaccess.ErrStoreOwnerUnavailable
	}
	var active bool
	err = tx.QueryRowContext(ctx, "SELECT active FROM verticals WHERE id=$1 FOR SHARE", vertical).Scan(&active)
	if errors.Is(err, sql.ErrNoRows) || (err == nil && !active) {
		return receipt, errSharedDraftVerticalUnavailable
	}
	if err != nil {
		return receipt, storeaccess.ErrStoreOwnerUnavailable
	}
	if err = lockCatalogProductName(ctx, tx, vertical, change.Name); err != nil {
		return receipt, err
	}
	suffix, err := catalogCreationSuffix()
	if err != nil {
		return receipt, err
	}
	receipt.ProductID, receipt.VariantID = "p-shared-"+suffix, "v-shared-"+suffix
	if _, err = tx.ExecContext(ctx, "INSERT INTO products(id,shared_vertical_id,name) VALUES($1,$2,$3)",
		receipt.ProductID, vertical, change.Name); err != nil {
		return receipt, storeaccess.ErrStoreOwnerUnavailable
	}
	if _, err = tx.ExecContext(ctx, "INSERT INTO variants(id,product_id) VALUES($1,$2)", receipt.VariantID, receipt.ProductID); err != nil {
		return receipt, storeaccess.ErrStoreOwnerUnavailable
	}
	if _, err = tx.ExecContext(ctx, `INSERT INTO catalog_shared_product_commands
		(actor_id,operation_id,request_hash,vertical_id,product_id,variant_id,name,reason) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
		actor, change.OperationID, fingerprint, vertical, receipt.ProductID, receipt.VariantID, change.Name, change.Reason); err != nil {
		return receipt, storeaccess.ErrStoreOwnerUnavailable
	}
	return receipt, nil
}

func writeOperatorSharedCatalogDraft(ctx context.Context, w http.ResponseWriter, r *http.Request, identity identityaccess.Sessions, grants *Catalog, credential catalogCredential, vertical string) {
	var change sharedCatalogDraftChange
	if r.URL.RawQuery != "" || jsonwire.DecodeObject(w, r, 16*1024, &change) != nil || !publicid.ValidOperation(change.OperationID) ||
		!catalogText(change.Name, 160) || !catalogText(change.Reason, 500) {
		writeFailure(w, ErrInvalidCatalogChange)
		return
	}
	actor, err := currentCatalogOperator(ctx, identity, credential)
	if err != nil {
		writeFailure(w, err)
		return
	}
	receipt, err := commitCatalogCommand(ctx, grants, identity, credential, actor, func(tx *sql.Tx) (sharedCatalogDraftReceipt, error) {
		return grants.createSharedCatalogDraft(ctx, tx, actor, vertical, change)
	})
	if errors.Is(err, errSharedDraftVerticalUnavailable) {
		jsonwire.WriteJSON(w, http.StatusConflict, map[string]string{"code": "CATALOG_VERTICAL_UNAVAILABLE"})
		return
	}
	if err != nil {
		writeFailure(w, err)
		return
	}
	jsonwire.WriteJSON(w, http.StatusOK, receipt)
}
