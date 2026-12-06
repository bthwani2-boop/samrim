package catalog

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/ownerschema"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/publicid"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/storeaccess"
)

type sharedCatalogProduct struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	Active bool   `json:"active"`
}

type sharedCatalogProductPage struct {
	ActorID    string                 `json:"actorId"`
	VerticalID string                 `json:"verticalId"`
	Items      []sharedCatalogProduct `json:"items"`
	NextCursor string                 `json:"nextCursor,omitempty"`
}

func (g *Catalog) listSharedCatalogProducts(ctx context.Context, actor, vertical, after string) (sharedCatalogProductPage, error) {
	page := sharedCatalogProductPage{ActorID: actor, VerticalID: vertical, Items: []sharedCatalogProduct{}}
	if g == nil || g.db == nil {
		return page, storeaccess.ErrStoreOwnerUnavailable
	}
	tx, err := g.db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true, Isolation: sql.LevelRepeatableRead})
	if err != nil {
		return page, storeaccess.ErrStoreOwnerUnavailable
	}
	defer tx.Rollback()
	if err = ownerschema.BindTransaction(ctx, tx, g.schema); err != nil {
		return page, storeaccess.ErrStoreOwnerUnavailable
	}
	var exists bool
	if err := tx.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM verticals WHERE id=$1)", vertical).Scan(&exists); err != nil {
		return page, storeaccess.ErrStoreOwnerUnavailable
	}
	if !exists {
		return page, storeaccess.ErrStoreMissing
	}
	rows, err := tx.QueryContext(ctx, `SELECT id,name,active FROM products
		WHERE shared_vertical_id=$1 AND id COLLATE "C">$2 COLLATE "C"
		ORDER BY id COLLATE "C" LIMIT $3`, vertical, after, categoryPageLimit+1)
	if err != nil {
		return page, storeaccess.ErrStoreOwnerUnavailable
	}
	defer rows.Close()
	for rows.Next() {
		var item sharedCatalogProduct
		if err := rows.Scan(&item.ID, &item.Name, &item.Active); err != nil ||
			!publicid.Valid(item.ID) || !catalogText(item.Name, 160) {
			return page, storeaccess.ErrStoreOwnerUnavailable
		}
		if len(page.Items) == categoryPageLimit {
			page.NextCursor = page.Items[len(page.Items)-1].ID
			break
		}
		page.Items = append(page.Items, item)
	}
	if rows.Err() != nil || rows.Close() != nil || tx.Commit() != nil {
		return page, storeaccess.ErrStoreOwnerUnavailable
	}
	return page, nil
}

func NewOperatorSharedCatalogHandler(service *Catalog) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var identity identityaccess.Sessions
		if service != nil {
			identity = service.identity
		}
		w.Header().Set("Cache-Control", "no-store")
		if r.Method != http.MethodGet && r.Method != http.MethodPost {
			w.Header().Set("Allow", "GET, POST")
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		vertical := r.PathValue("verticalID")
		if !publicid.Valid(vertical) || r.URL.ForceQuery {
			writeFailure(w, ErrInvalidCatalogChange)
			return
		}
		operation := "listOperatorSharedCatalogProducts"
		if r.Method == http.MethodPost {
			operation = "createOperatorSharedCatalogDraft"
		}
		credential, ok := catalogCredentialFor(r, operation)
		if !ok {
			writeFailure(w, identityaccess.ErrUnauthorized)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
		defer cancel()
		if r.Method == http.MethodPost {
			writeOperatorSharedCatalogDraft(ctx, w, r, identity, service, credential, vertical)
			return
		}
		after, valid := catalogListAfter(r.URL.RawQuery)
		if !valid || r.ContentLength != 0 || len(r.TransferEncoding) != 0 {
			writeFailure(w, ErrInvalidCatalogChange)
			return
		}
		actor, err := currentCatalogOperator(ctx, identity, credential)
		if err != nil {
			writeFailure(w, err)
			return
		}
		page, readErr := service.listSharedCatalogProducts(ctx, actor, vertical, after)
		if err := confirmCatalogOperator(ctx, identity, credential, actor); err != nil {
			writeFailure(w, err)
			return
		}
		if errors.Is(readErr, storeaccess.ErrStoreMissing) {
			jsonwire.WriteJSON(w, http.StatusNotFound, map[string]string{"code": "CATALOG_VERTICAL_NOT_FOUND"})
			return
		}
		if readErr != nil {
			writeFailure(w, readErr)
			return
		}
		jsonwire.WriteJSON(w, http.StatusOK, page)
	})
}
