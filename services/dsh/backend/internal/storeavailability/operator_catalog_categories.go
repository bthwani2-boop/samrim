package storeavailability

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/lib/pq"
)

const categoryPageLimit = 20
const categoryMaxVersion int64 = 9007199254740991

var errCategoryConflict = errors.New("catalog category conflict")

type CatalogCategory struct {
	ID         string  `json:"id"`
	VerticalID string  `json:"verticalId"`
	ParentID   *string `json:"parentId"`
	Name       string  `json:"name"`
	Active     bool    `json:"active"`
	Version    int64   `json:"version"`
}

type catalogCategoryChange struct {
	OperationID     string  `json:"operationId"`
	ExpectedVersion *int64  `json:"expectedVersion"`
	ParentID        *string `json:"parentId"`
	Name            string  `json:"name"`
	Active          *bool   `json:"active"`
	Reason          string  `json:"reason"`
}

type catalogCategoryPage struct {
	ActorID    string            `json:"actorId"`
	VerticalID string            `json:"verticalId"`
	Items      []CatalogCategory `json:"items"`
	NextCursor string            `json:"nextCursor,omitempty"`
}

type catalogCategoryReceipt struct {
	ActorID     string          `json:"actorId"`
	OperationID string          `json:"operationId"`
	Category    CatalogCategory `json:"category"`
	Replay      bool            `json:"replay"`
}

func catalogText(value string, limit int) bool {
	return value != "" && utf8.ValidString(value) && utf8.RuneCountInString(value) <= limit &&
		strings.TrimSpace(value) == value && !strings.ContainsFunc(value, unicode.IsControl)
}

func (c catalogCategoryChange) valid(id string) bool {
	return operationIDRule.MatchString(c.OperationID) && c.ExpectedVersion != nil &&
		*c.ExpectedVersion >= 0 && *c.ExpectedVersion < categoryMaxVersion &&
		c.Active != nil && catalogText(c.Name, 160) && catalogText(c.Reason, 500) &&
		(c.ParentID == nil || (*c.ParentID != id && registrationPublicID.MatchString(*c.ParentID)))
}

func currentCatalogOperator(ctx context.Context, identity IdentitySessions, token string) (string, error) {
	if identity == nil {
		return "", ErrIdentityUnavailable
	}
	actor, err := identity.ResolveCurrentSession(ctx, token)
	if err != nil {
		return "", err
	}
	if !identityaccess.ValidActorID(actor.Subject) {
		return "", ErrUnauthorized
	}
	if actor.Role != OperatorRole {
		return "", ErrForbidden
	}
	if err := identity.RequireOperatorPermission(ctx, token, actor.Subject, "catalog"); err != nil {
		return "", err
	}
	return actor.Subject, nil
}

func scanCategory(row interface{ Scan(...any) error }, c *CatalogCategory) error {
	return row.Scan(&c.ID, &c.VerticalID, &c.ParentID, &c.Name, &c.Active, &c.Version)
}

func (g *PostgresStoreGrants) listCatalogCategories(ctx context.Context, actor, vertical, after string) (catalogCategoryPage, error) {
	page := catalogCategoryPage{ActorID: actor, VerticalID: vertical, Items: []CatalogCategory{}}
	if g == nil || g.db == nil {
		return page, ErrStoreOwnerUnavailable
	}
	ns := pq.QuoteIdentifier(g.schema)
	tx, err := g.db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true, Isolation: sql.LevelRepeatableRead})
	if err != nil {
		return page, ErrStoreOwnerUnavailable
	}
	defer tx.Rollback()
	var exists bool
	if err := tx.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM "+ns+".verticals WHERE id=$1)", vertical).Scan(&exists); err != nil {
		return page, ErrStoreOwnerUnavailable
	}
	if !exists {
		return page, ErrStoreMissing
	}
	rows, err := tx.QueryContext(ctx, "SELECT id,vertical_id,parent_id,name,active,version FROM "+ns+
		".catalog_categories WHERE vertical_id=$1 AND id COLLATE \"C\">$2 COLLATE \"C\" ORDER BY id COLLATE \"C\" LIMIT $3", vertical, after, categoryPageLimit+1)
	if err != nil {
		return page, ErrStoreOwnerUnavailable
	}
	defer rows.Close()
	for rows.Next() {
		var item CatalogCategory
		if err := scanCategory(rows, &item); err != nil {
			return page, ErrStoreOwnerUnavailable
		}
		if len(page.Items) == categoryPageLimit {
			page.NextCursor = page.Items[len(page.Items)-1].ID
			break
		}
		page.Items = append(page.Items, item)
	}
	if rows.Err() != nil || rows.Close() != nil || tx.Commit() != nil {
		return page, ErrStoreOwnerUnavailable
	}
	return page, nil
}

func catalogCategoryDBError(err error) error {
	var pg *pq.Error
	if errors.As(err, &pg) && (pg.Code == "23505" || pg.Code == "23514" || pg.Code == "23503") {
		return errCategoryConflict
	}
	return ErrStoreOwnerUnavailable
}

// One current-principal boundary protects both registry reads and mutation
// decisions. A committed result whose authority cannot be reconfirmed is
// uncertain to the caller, not a new mutation or a definitive rejection.
func confirmCatalogOperator(ctx context.Context, identity IdentitySessions, token, actor string) error {
	current, err := currentCatalogOperator(ctx, identity, token)
	if err != nil {
		return err
	}
	if current != actor {
		return ErrForbidden
	}
	if ctx.Err() != nil {
		return ErrIdentityUnavailable
	}
	return nil
}

// Every change and its immutable result commit together. The caller's current
// authority must hold before any private decision or commit and before receipt
// delivery. A postcommit failure never erases the immutable operation.
func (g *PostgresStoreGrants) changeCatalogCategory(ctx context.Context, identity IdentitySessions, token, actor, vertical, id string, change catalogCategoryChange) (catalogCategoryReceipt, error) {
	if g == nil || g.db == nil {
		return catalogCategoryReceipt{}, ErrStoreOwnerUnavailable
	}
	tx, err := g.db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
	if err != nil {
		return catalogCategoryReceipt{}, ErrStoreOwnerUnavailable
	}
	defer tx.Rollback()
	result, decisionErr := g.changeCatalogCategoryInTransaction(ctx, tx, actor, vertical, id, change)
	if err := confirmCatalogOperator(ctx, identity, token, actor); err != nil {
		return catalogCategoryReceipt{}, err
	}
	if decisionErr != nil {
		return catalogCategoryReceipt{}, decisionErr
	}
	if err := tx.Commit(); err != nil {
		return catalogCategoryReceipt{}, ErrUnknownResult
	}
	if err := confirmCatalogOperator(ctx, identity, token, actor); err != nil {
		return catalogCategoryReceipt{}, ErrUnknownResult
	}
	return result, nil
}

func (g *PostgresStoreGrants) changeCatalogCategoryInTransaction(ctx context.Context, tx *sql.Tx, actor, vertical, id string, change catalogCategoryChange) (catalogCategoryReceipt, error) {
	receipt := catalogCategoryReceipt{ActorID: actor, OperationID: change.OperationID}
	request, err := json.Marshal(struct {
		Vertical string
		ID       string
		Change   catalogCategoryChange
	}{vertical, id, change})
	if err != nil {
		return receipt, ErrInvalidChange
	}
	digest := sha256.Sum256(request)
	hash := hex.EncodeToString(digest[:])
	ns := pq.QuoteIdentifier(g.schema)
	var locked string
	err = tx.QueryRowContext(ctx, "SELECT id FROM "+ns+".verticals WHERE id=$1 FOR UPDATE", vertical).Scan(&locked)
	if errors.Is(err, sql.ErrNoRows) {
		return receipt, ErrStoreMissing
	}
	if err != nil {
		return receipt, ErrStoreOwnerUnavailable
	}
	var priorHash string
	err = tx.QueryRowContext(ctx, "SELECT request_hash,category_id,vertical_id,parent_id,name,active,version FROM "+ns+
		".catalog_category_commands WHERE actor_id=$1 AND operation_id=$2", actor, change.OperationID).Scan(
		&priorHash, &receipt.Category.ID, &receipt.Category.VerticalID, &receipt.Category.ParentID, &receipt.Category.Name, &receipt.Category.Active, &receipt.Category.Version)
	if err == nil {
		if priorHash != hash {
			return receipt, ErrOperationConflict
		}
		receipt.Replay = true
	} else if errors.Is(err, sql.ErrNoRows) {
		var existing CatalogCategory
		err = scanCategory(tx.QueryRowContext(ctx, "SELECT id,vertical_id,parent_id,name,active,version FROM "+ns+".catalog_categories WHERE id=$1", id), &existing)
		switch {
		case errors.Is(err, sql.ErrNoRows) && *change.ExpectedVersion == 0:
			receipt.Category = CatalogCategory{id, vertical, change.ParentID, change.Name, *change.Active, 1}
			_, err = tx.ExecContext(ctx, "INSERT INTO "+ns+".catalog_categories(id,vertical_id,parent_id,name,active,version) VALUES($1,$2,$3,$4,$5,$6)",
				id, vertical, change.ParentID, change.Name, *change.Active, 1)
		case err == nil && existing.VerticalID == vertical && existing.Version == *change.ExpectedVersion &&
			sameCategoryParent(existing.ParentID, change.ParentID):
			receipt.Category = CatalogCategory{id, vertical, existing.ParentID, change.Name, *change.Active, existing.Version + 1}
			_, err = tx.ExecContext(ctx, "UPDATE "+ns+".catalog_categories SET name=$1,active=$2,version=$3 WHERE id=$4 AND vertical_id=$5",
				change.Name, *change.Active, receipt.Category.Version, id, vertical)
		case err == nil || errors.Is(err, sql.ErrNoRows):
			return receipt, errCategoryConflict
		default:
			return receipt, ErrStoreOwnerUnavailable
		}
		if err != nil {
			return receipt, catalogCategoryDBError(err)
		}
		_, err = tx.ExecContext(ctx, "INSERT INTO "+ns+".catalog_category_commands(actor_id,operation_id,request_hash,vertical_id,category_id,parent_id,name,active,version,reason) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
			actor, change.OperationID, hash, vertical, id, change.ParentID, change.Name, *change.Active, receipt.Category.Version, change.Reason)
		if err != nil {
			return receipt, catalogCategoryDBError(err)
		}
	} else {
		return receipt, ErrStoreOwnerUnavailable
	}
	return receipt, nil
}

func sameCategoryParent(a, b *string) bool {
	return a == nil && b == nil || a != nil && b != nil && *a == *b
}

func writeCategoryFailure(w http.ResponseWriter, err error) {
	if errors.Is(err, errCategoryConflict) {
		writeJSON(w, http.StatusConflict, struct {
			Code string `json:"code"`
		}{"CATALOG_CATEGORY_CONFLICT"})
		return
	}
	writeFailure(w, err)
}

func NewOperatorCatalogCategoriesHandler(identity IdentitySessions, grants *PostgresStoreGrants) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		vertical, id := r.PathValue("verticalID"), r.PathValue("categoryID")
		if !registrationPublicID.MatchString(vertical) || r.URL.ForceQuery {
			writeFailure(w, ErrInvalidChange)
			return
		}
		token, ok := bearerToken(r)
		if !ok {
			writeFailure(w, ErrUnauthorized)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
		defer cancel()
		switch r.Method {
		case http.MethodGet:
			after, ok := publicationReviewCursor(r.URL.RawQuery)
			if !ok || id != "" || r.ContentLength != 0 || len(r.TransferEncoding) != 0 {
				writeFailure(w, ErrInvalidChange)
				return
			}
			actor, err := currentCatalogOperator(ctx, identity, token)
			if err != nil {
				writeFailure(w, err)
				return
			}
			page, readErr := grants.listCatalogCategories(ctx, actor, vertical, after)
			if err := confirmCatalogOperator(ctx, identity, token, actor); err != nil {
				writeFailure(w, err)
				return
			}
			if readErr != nil {
				writeFailure(w, readErr)
				return
			}
			writeJSON(w, http.StatusOK, page)
		case http.MethodPut:
			var change catalogCategoryChange
			if !registrationPublicID.MatchString(id) || r.URL.RawQuery != "" ||
				decodeUniqueJSON(w, r, 4096, &change) != nil || !change.valid(id) {
				writeFailure(w, ErrInvalidChange)
				return
			}
			actor, err := currentCatalogOperator(ctx, identity, token)
			if err != nil {
				writeFailure(w, err)
				return
			}
			result, err := grants.changeCatalogCategory(ctx, identity, token, actor, vertical, id, change)
			if err != nil {
				writeCategoryFailure(w, err)
				return
			}
			writeJSON(w, http.StatusOK, result)
		default:
			w.Header().Set("Allow", "GET, PUT")
			w.WriteHeader(http.StatusMethodNotAllowed)
		}
	})
}
