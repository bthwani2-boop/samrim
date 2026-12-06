package catalog

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/browseraccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/publicid"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/storeaccess"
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
	return publicid.ValidOperation(c.OperationID) && c.ExpectedVersion != nil &&
		*c.ExpectedVersion >= 0 && *c.ExpectedVersion < categoryMaxVersion &&
		c.Active != nil && catalogText(c.Name, 160) && catalogText(c.Reason, 500) &&
		(c.ParentID == nil || (*c.ParentID != id && publicid.Valid(*c.ParentID)))
}

type catalogCredential struct {
	token     string
	operation string // empty only for the native session contract
}

// The mounted operation chooses the sealed purpose. Both transports share
// the owner transaction and revalidate the same current authority.
func catalogCredentialFor(r *http.Request, operation string) (catalogCredential, bool) {
	if !browseraccess.NativeOrAdmitted(r) || len(r.Header.Values("Cookie")) != 0 {
		return catalogCredential{}, false
	}
	if token, ok := identityaccess.Bearer(r.Header); ok {
		return catalogCredential{token: token}, true
	}
	if token, ok := identityaccess.BrowserOwnerGrant(r.Header); ok && operation != "" {
		return catalogCredential{token: token, operation: operation}, true
	}
	return catalogCredential{}, false
}

func currentCatalogOperator(ctx context.Context, identity identityaccess.Sessions, credential catalogCredential) (string, error) {
	if identity == nil || ctx.Err() != nil {
		return "", identityaccess.ErrIdentityUnavailable
	}
	var actor identityaccess.VerifiedActor
	var err error
	if credential.operation == "" {
		actor, err = identity.ResolveCurrentSession(ctx, credential.token)
	} else {
		resolver, ok := identity.(interface {
			ResolveBrowserOwnerGrant(context.Context, string, string) (identityaccess.VerifiedActor, error)
		})
		if !ok {
			return "", identityaccess.ErrIdentityUnavailable
		}
		actor, err = resolver.ResolveBrowserOwnerGrant(ctx, credential.token, credential.operation)
	}
	if err != nil {
		return "", err
	}
	if !identityaccess.ValidActorID(actor.Subject) {
		return "", identityaccess.ErrUnauthorized
	}
	if actor.Role != identityaccess.OperatorRole {
		return "", identityaccess.ErrForbidden
	}
	if credential.operation == "" {
		if err := identity.RequireOperatorPermission(ctx, credential.token, actor.Subject, "catalog"); err != nil {
			return "", err
		}
	}
	if ctx.Err() != nil {
		return "", identityaccess.ErrIdentityUnavailable
	}
	return actor.Subject, nil
}

func scanCategory(row interface{ Scan(...any) error }, c *CatalogCategory) error {
	return row.Scan(&c.ID, &c.VerticalID, &c.ParentID, &c.Name, &c.Active, &c.Version)
}

func (g *Catalog) listCatalogCategories(ctx context.Context, actor, vertical, after string) (catalogCategoryPage, error) {
	page := catalogCategoryPage{ActorID: actor, VerticalID: vertical, Items: []CatalogCategory{}}
	if g == nil || g.db == nil {
		return page, storeaccess.ErrStoreOwnerUnavailable
	}
	ns := pq.QuoteIdentifier(g.schema)
	tx, err := g.db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true, Isolation: sql.LevelRepeatableRead})
	if err != nil {
		return page, storeaccess.ErrStoreOwnerUnavailable
	}
	defer tx.Rollback()
	var exists bool
	if err := tx.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM "+ns+".verticals WHERE id=$1)", vertical).Scan(&exists); err != nil {
		return page, storeaccess.ErrStoreOwnerUnavailable
	}
	if !exists {
		return page, storeaccess.ErrStoreMissing
	}
	rows, err := tx.QueryContext(ctx, "SELECT id,vertical_id,parent_id,name,active,version FROM "+ns+
		".catalog_categories WHERE vertical_id=$1 AND id COLLATE \"C\">$2 COLLATE \"C\" ORDER BY id COLLATE \"C\" LIMIT $3", vertical, after, categoryPageLimit+1)
	if err != nil {
		return page, storeaccess.ErrStoreOwnerUnavailable
	}
	defer rows.Close()
	for rows.Next() {
		var item CatalogCategory
		if err := scanCategory(rows, &item); err != nil {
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

func catalogCategoryDBError(err error) error {
	var pg *pq.Error
	if errors.As(err, &pg) && (pg.Code == "23505" || pg.Code == "23514" || pg.Code == "23503") {
		return errCategoryConflict
	}
	return storeaccess.ErrStoreOwnerUnavailable
}

// One current-principal boundary protects both registry reads and mutation
// decisions. A committed result whose authority cannot be reconfirmed is
// uncertain to the caller, not a new mutation or a definitive rejection.
func confirmCatalogOperator(ctx context.Context, identity identityaccess.Sessions, credential catalogCredential, actor string) error {
	current, err := currentCatalogOperator(ctx, identity, credential)
	if err != nil {
		return err
	}
	if current != actor {
		return identityaccess.ErrForbidden
	}
	if ctx.Err() != nil {
		return identityaccess.ErrIdentityUnavailable
	}
	return nil
}

// The registry and taxonomy commands share one current-authority transaction
// boundary. Each resource owns its data and immutable command receipt.
func commitCatalogCommand[R any](ctx context.Context, g *Catalog, identity identityaccess.Sessions, credential catalogCredential, actor string, execute func(*sql.Tx) (R, error)) (R, error) {
	var zero R
	if g == nil || g.db == nil {
		return zero, storeaccess.ErrStoreOwnerUnavailable
	}
	tx, err := g.db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
	if err != nil {
		return zero, storeaccess.ErrStoreOwnerUnavailable
	}
	defer tx.Rollback()
	result, decisionErr := execute(tx)
	if err := confirmCatalogOperator(ctx, identity, credential, actor); err != nil {
		return zero, err
	}
	if decisionErr != nil {
		return zero, decisionErr
	}
	if err := tx.Commit(); err != nil {
		return zero, storeaccess.ErrUnknownResult
	}
	if err := confirmCatalogOperator(ctx, identity, credential, actor); err != nil {
		return zero, storeaccess.ErrUnknownResult
	}
	return result, nil
}

func (g *Catalog) changeCatalogCategoryInTransaction(ctx context.Context, tx *sql.Tx, actor, vertical, id string, change catalogCategoryChange) (catalogCategoryReceipt, error) {
	receipt := catalogCategoryReceipt{ActorID: actor, OperationID: change.OperationID}
	request, err := json.Marshal(struct {
		Vertical string
		ID       string
		Change   catalogCategoryChange
	}{vertical, id, change})
	if err != nil {
		return receipt, ErrInvalidCatalogChange
	}
	digest := sha256.Sum256(request)
	hash := hex.EncodeToString(digest[:])
	ns := pq.QuoteIdentifier(g.schema)
	var locked string
	err = tx.QueryRowContext(ctx, "SELECT id FROM "+ns+".verticals WHERE id=$1 FOR UPDATE", vertical).Scan(&locked)
	if errors.Is(err, sql.ErrNoRows) {
		return receipt, storeaccess.ErrStoreMissing
	}
	if err != nil {
		return receipt, storeaccess.ErrStoreOwnerUnavailable
	}
	var priorHash string
	err = tx.QueryRowContext(ctx, "SELECT request_hash,category_id,vertical_id,parent_id,name,active,version FROM "+ns+
		".catalog_category_commands WHERE actor_id=$1 AND operation_id=$2", actor, change.OperationID).Scan(
		&priorHash, &receipt.Category.ID, &receipt.Category.VerticalID, &receipt.Category.ParentID, &receipt.Category.Name, &receipt.Category.Active, &receipt.Category.Version)
	if err == nil {
		if priorHash != hash {
			return receipt, storeaccess.ErrOperationConflict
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
			return receipt, storeaccess.ErrStoreOwnerUnavailable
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
		return receipt, storeaccess.ErrStoreOwnerUnavailable
	}
	return receipt, nil
}

func sameCategoryParent(a, b *string) bool {
	return a == nil && b == nil || a != nil && b != nil && *a == *b
}

func writeCategoryFailure(w http.ResponseWriter, err error) {
	if errors.Is(err, errCategoryConflict) {
		jsonwire.WriteJSON(w, http.StatusConflict, struct {
			Code string `json:"code"`
		}{"CATALOG_CATEGORY_CONFLICT"})
		return
	}
	writeFailure(w, err)
}

type catalogCategoryRoute struct {
	vertical, id string
}

func NewOperatorCatalogCategoriesHandler(service *Catalog) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var identity identityaccess.Sessions
		if service != nil {
			identity = service.identity
		}
		w.Header().Set("Cache-Control", "no-store")
		route := catalogCategoryRoute{vertical: r.PathValue("verticalID"), id: r.PathValue("categoryID")}
		if !publicid.Valid(route.vertical) || r.URL.ForceQuery {
			writeFailure(w, ErrInvalidCatalogChange)
			return
		}
		operation := ""
		switch r.Method {
		case http.MethodGet:
			operation = "listOperatorCatalogCategories"
		case http.MethodPut:
			operation = "changeOperatorCatalogCategory"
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
			readOperatorCatalogCategories(ctx, w, r, identity, service, credential, route)
		case http.MethodPut:
			writeOperatorCatalogCategory(ctx, w, r, identity, service, credential, route)
		default:
			w.Header().Set("Allow", "GET, PUT")
			w.WriteHeader(http.StatusMethodNotAllowed)
		}
	})
}

// Read and mutation have distinct admission and receipt rules.
func readOperatorCatalogCategories(ctx context.Context, w http.ResponseWriter, r *http.Request, identity identityaccess.Sessions, grants *Catalog, credential catalogCredential, route catalogCategoryRoute) {
	after, ok := catalogListAfter(r.URL.RawQuery)
	if !ok || route.id != "" || r.ContentLength != 0 || len(r.TransferEncoding) != 0 {
		writeFailure(w, ErrInvalidCatalogChange)
		return
	}
	actor, err := currentCatalogOperator(ctx, identity, credential)
	if err != nil {
		writeFailure(w, err)
		return
	}
	page, readErr := grants.listCatalogCategories(ctx, actor, route.vertical, after)
	if err := confirmCatalogOperator(ctx, identity, credential, actor); err != nil {
		writeFailure(w, err)
		return
	}
	if readErr != nil {
		writeFailure(w, readErr)
		return
	}
	jsonwire.WriteJSON(w, http.StatusOK, page)
}

func writeOperatorCatalogCategory(ctx context.Context, w http.ResponseWriter, r *http.Request, identity identityaccess.Sessions, grants *Catalog, credential catalogCredential, route catalogCategoryRoute) {
	var change catalogCategoryChange
	if !publicid.Valid(route.id) || r.URL.RawQuery != "" ||
		jsonwire.DecodeObject(w, r, 4096, &change) != nil || !change.valid(route.id) {
		writeFailure(w, ErrInvalidCatalogChange)
		return
	}
	actor, err := currentCatalogOperator(ctx, identity, credential)
	if err != nil {
		writeFailure(w, err)
		return
	}
	result, err := commitCatalogCommand(ctx, grants, identity, credential, actor, func(tx *sql.Tx) (catalogCategoryReceipt, error) {
		return grants.changeCatalogCategoryInTransaction(ctx, tx, actor, route.vertical, route.id, change)
	})
	if err != nil {
		writeCategoryFailure(w, err)
		return
	}
	jsonwire.WriteJSON(w, http.StatusOK, result)
}

// Catalog category and vertical lists accept a public ID as their starting point.
func catalogListAfter(raw string) (string, bool) {
	if raw == "" {
		return "", true
	}
	if strings.Contains(raw, "&") {
		return "", false
	}
	q, err := url.ParseQuery(raw)
	if err != nil || len(q) != 1 {
		return "", false
	}
	values := q["after"]
	if len(values) != 1 || !publicid.Valid(values[0]) {
		return "", false
	}
	return values[0], true
}
