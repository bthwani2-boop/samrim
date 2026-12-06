package catalog

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/publicid"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/storeaccess"
	"github.com/lib/pq"
)

var errVerticalConflict = errors.New("catalog vertical version conflict")

type catalogVertical struct {
	ID      string `json:"id"`
	Active  bool   `json:"active"`
	Version int64  `json:"version"`
}
type catalogVerticalPage struct {
	ActorID    string            `json:"actorId"`
	Items      []catalogVertical `json:"items"`
	NextCursor string            `json:"nextCursor,omitempty"`
}
type catalogVerticalChange struct {
	OperationID     string `json:"operationId"`
	ExpectedVersion *int64 `json:"expectedVersion"`
	Active          *bool  `json:"active"`
	Reason          string `json:"reason"`
}
type catalogVerticalReceipt struct {
	ActorID     string          `json:"actorId"`
	OperationID string          `json:"operationId"`
	Vertical    catalogVertical `json:"vertical"`
	Replay      bool            `json:"replay"`
}

func (c catalogVerticalChange) valid() bool {
	return publicid.ValidOperation(c.OperationID) && c.ExpectedVersion != nil && *c.ExpectedVersion >= 0 && *c.ExpectedVersion < categoryMaxVersion && c.Active != nil && catalogText(c.Reason, 500)
}
func (g *Catalog) listCatalogVerticals(ctx context.Context, actor, after string) (catalogVerticalPage, error) {
	page := catalogVerticalPage{ActorID: actor, Items: []catalogVertical{}}
	if g == nil || g.db == nil {
		return page, storeaccess.ErrStoreOwnerUnavailable
	}
	rows, err := g.db.QueryContext(ctx, "SELECT id,active,version FROM "+pq.QuoteIdentifier(g.schema)+".verticals WHERE id COLLATE \"C\">$1 COLLATE \"C\" ORDER BY id COLLATE \"C\" LIMIT $2", after, categoryPageLimit+1)
	if err != nil {
		return page, storeaccess.ErrStoreOwnerUnavailable
	}
	defer rows.Close()
	for rows.Next() {
		var item catalogVertical
		if err := rows.Scan(&item.ID, &item.Active, &item.Version); err != nil {
			return page, storeaccess.ErrStoreOwnerUnavailable
		}
		if len(page.Items) == categoryPageLimit {
			page.NextCursor = page.Items[len(page.Items)-1].ID
			break
		}
		page.Items = append(page.Items, item)
	}
	if rows.Err() != nil || rows.Close() != nil {
		return page, storeaccess.ErrStoreOwnerUnavailable
	}
	return page, nil
}
func (g *Catalog) changeCatalogVerticalInTransaction(ctx context.Context, tx *sql.Tx, actor, id string, c catalogVerticalChange) (catalogVerticalReceipt, error) {
	r := catalogVerticalReceipt{ActorID: actor, OperationID: c.OperationID}
	encoded, err := json.Marshal(struct {
		ID     string
		Change catalogVerticalChange
	}{id, c})
	if err != nil {
		return r, ErrInvalidCatalogChange
	}
	digest := sha256.Sum256(encoded)
	hash := hex.EncodeToString(digest[:])
	ns := pq.QuoteIdentifier(g.schema)
	// Serialize the actor's operation identity before any resource mutation;
	// a different actor creating the same ID is resolved by the unique key.
	if _, err := tx.ExecContext(ctx, "SELECT pg_advisory_xact_lock(84934,hashtext($1))", actor); err != nil {
		return r, storeaccess.ErrStoreOwnerUnavailable
	}
	var prior string
	err = tx.QueryRowContext(ctx, "SELECT request_hash,vertical_id,active,version FROM "+ns+".catalog_vertical_commands WHERE actor_id=$1 AND operation_id=$2", actor, c.OperationID).Scan(&prior, &r.Vertical.ID, &r.Vertical.Active, &r.Vertical.Version)
	if err == nil {
		if prior != hash {
			return r, storeaccess.ErrOperationConflict
		}
		r.Replay = true
		return r, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return r, storeaccess.ErrStoreOwnerUnavailable
	}
	if *c.ExpectedVersion == 0 {
		err = tx.QueryRowContext(ctx, "INSERT INTO "+ns+".verticals(id,active) VALUES($1,$2) ON CONFLICT(id) DO NOTHING RETURNING id,active,version", id, *c.Active).Scan(&r.Vertical.ID, &r.Vertical.Active, &r.Vertical.Version)
	} else {
		err = tx.QueryRowContext(ctx, "UPDATE "+ns+".verticals SET active=$2 WHERE id=$1 AND version=$3 RETURNING id,active,version", id, *c.Active, *c.ExpectedVersion).Scan(&r.Vertical.ID, &r.Vertical.Active, &r.Vertical.Version)
	}
	if errors.Is(err, sql.ErrNoRows) {
		return r, errVerticalConflict
	}
	if err != nil {
		return r, storeaccess.ErrStoreOwnerUnavailable
	}
	// Revision invalidation and receipt share the registry transaction.
	var revision int64
	if err := tx.QueryRowContext(ctx, "SELECT "+ns+".advance_public_revision()").Scan(&revision); err != nil {
		return r, storeaccess.ErrStoreOwnerUnavailable
	}
	if _, err := tx.ExecContext(ctx, "INSERT INTO "+ns+".catalog_vertical_commands(actor_id,operation_id,request_hash,vertical_id,active,version,reason) VALUES($1,$2,$3,$4,$5,$6,$7)", actor, c.OperationID, hash, r.Vertical.ID, r.Vertical.Active, r.Vertical.Version, c.Reason); err != nil {
		return r, storeaccess.ErrStoreOwnerUnavailable
	}
	return r, nil
}

// The same canonical registry serves private enumeration and versioned writes.
func NewOperatorCatalogVerticalsHandler(service *Catalog) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var identity identityaccess.Sessions
		if service != nil {
			identity = service.identity
		}
		w.Header().Set("Cache-Control", "no-store")
		id := r.PathValue("verticalID")
		if (r.Method != http.MethodGet || id != "") && (r.Method != http.MethodPut || id == "") {
			if id == "" {
				w.Header().Set("Allow", "GET")
			} else {
				w.Header().Set("Allow", "PUT")
			}
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		if r.URL.ForceQuery {
			writeFailure(w, ErrInvalidCatalogChange)
			return
		}
		operation := "listOperatorCatalogVerticals"
		if r.Method == http.MethodPut {
			operation = "changeOperatorCatalogVertical"
		}
		credential, ok := catalogCredentialFor(r, operation)
		if !ok {
			writeFailure(w, identityaccess.ErrUnauthorized)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
		defer cancel()
		switch r.Method {
		case http.MethodGet:
			after, ok := catalogListAfter(r.URL.RawQuery)
			if !ok || r.ContentLength != 0 || len(r.TransferEncoding) != 0 {
				writeFailure(w, ErrInvalidCatalogChange)
				return
			}
			actor, err := currentCatalogOperator(ctx, identity, credential)
			if err != nil {
				writeFailure(w, err)
				return
			}
			page, readErr := service.listCatalogVerticals(ctx, actor, after)
			if err := confirmCatalogOperator(ctx, identity, credential, actor); err != nil {
				writeFailure(w, err)
				return
			}
			if readErr != nil {
				writeFailure(w, readErr)
				return
			}
			jsonwire.WriteJSON(w, http.StatusOK, page)
		case http.MethodPut:
			var change catalogVerticalChange
			if !publicid.Valid(id) || r.URL.RawQuery != "" || jsonwire.DecodeObject(w, r, 4096, &change) != nil || !change.valid() {
				writeFailure(w, ErrInvalidCatalogChange)
				return
			}
			actor, err := currentCatalogOperator(ctx, identity, credential)
			if err != nil {
				writeFailure(w, err)
				return
			}
			receipt, err := commitCatalogCommand(ctx, service, identity, credential, actor, func(tx *sql.Tx) (catalogVerticalReceipt, error) {
				return service.changeCatalogVerticalInTransaction(ctx, tx, actor, id, change)
			})
			if errors.Is(err, errVerticalConflict) {
				jsonwire.WriteJSON(w, http.StatusConflict, struct {
					Code string `json:"code"`
				}{"CATALOG_VERTICAL_CONFLICT"})
				return
			}
			if err != nil {
				writeFailure(w, err)
				return
			}
			jsonwire.WriteJSON(w, http.StatusOK, receipt)
		}
	})
}
