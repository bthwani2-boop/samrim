package stores

import (
	"context"
	"net/http"
	"strings"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/browseraccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/publicid"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/storeaccess"
	"github.com/lib/pq"
)

// These are observed DSH facts, not an approval or an assertion of financial,
// legal, operational or checkout readiness. No publication mutation is exposed.
type PublicationReviewItem struct {
	ID                        string `json:"id"`
	Name                      string `json:"name"`
	VerticalID                string `json:"verticalId"`
	CityActive                bool   `json:"cityActive"`
	VerticalActive            bool   `json:"verticalActive"`
	LocationRecorded          bool   `json:"locationRecorded"`
	RegistrationTermsRecorded bool   `json:"registrationTermsRecorded"`
	WeeklyHoursRecorded       bool   `json:"weeklyHoursRecorded"`
	CatalogRecorded           bool   `json:"catalogRecorded"`
}

type PublicationReviewPage struct {
	CityID     string                  `json:"cityId"`
	Relation   string                  `json:"relation"`
	Items      []PublicationReviewItem `json:"items"`
	NextCursor string                  `json:"nextCursor,omitempty"`
}

const publicationReviewLimit = 20

// The cursor carries the city and relation of the page that issued it.
func publicationReviewCursor(raw, cityID, relation string) (string, bool) {
	if raw == "" {
		return "", true
	}
	after, ok := strings.CutPrefix(raw, "after="+cityID+"."+relation+".")
	return after, ok && publicid.Valid(after)
}

func (g *PostgresRepository) readPublicationReview(ctx context.Context, cityID, relation, after string) (PublicationReviewPage, error) {
	if !publicid.Valid(cityID) || !storeaccess.ValidRelation(relation) ||
		(after != "" && !publicid.Valid(after)) {
		return PublicationReviewPage{}, storeaccess.ErrInvalidChange
	}
	if g == nil || g.db == nil {
		return PublicationReviewPage{}, storeaccess.ErrStoreOwnerUnavailable
	}
	rows, err := g.db.QueryContext(ctx, `
SELECT s.id,s.name,s.vertical_id,c.active,v.active,
       s.latitude IS NOT NULL AND s.longitude IS NOT NULL,
       EXISTS (SELECT 1 FROM `+pq.QuoteIdentifier(g.schema)+`.store_registration_commands r
          JOIN `+pq.QuoteIdentifier(g.schema)+`.store_registration_terms t ON t.version=r.terms_version
          WHERE r.store_id=s.id AND r.actor_id=s.owner_actor_id),
       EXISTS (SELECT 1 FROM `+pq.QuoteIdentifier(g.schema)+`.store_operational_weekly_hours h WHERE h.store_id=s.id),
       EXISTS (SELECT 1 FROM `+pq.QuoteIdentifier(g.schema)+`.offers o WHERE o.store_id=s.id)
FROM `+pq.QuoteIdentifier(g.schema)+`.stores s JOIN `+pq.QuoteIdentifier(g.schema)+`.service_cities c ON c.id=s.city_id JOIN `+pq.QuoteIdentifier(g.schema)+`.verticals v ON v.id=s.vertical_id
WHERE s.city_id=$1 AND s.relation=$2 AND NOT s.published AND s.id COLLATE "C" > $3 COLLATE "C"
ORDER BY s.id COLLATE "C" LIMIT $4`, cityID, relation, after, publicationReviewLimit+1)
	if err != nil {
		return PublicationReviewPage{}, storeaccess.ErrStoreOwnerUnavailable
	}
	defer rows.Close()
	page := PublicationReviewPage{CityID: cityID, Relation: relation, Items: make([]PublicationReviewItem, 0, publicationReviewLimit)}
	for rows.Next() {
		var item PublicationReviewItem
		if err = rows.Scan(&item.ID, &item.Name, &item.VerticalID, &item.CityActive, &item.VerticalActive,
			&item.LocationRecorded, &item.RegistrationTermsRecorded, &item.WeeklyHoursRecorded, &item.CatalogRecorded); err != nil {
			return PublicationReviewPage{}, storeaccess.ErrStoreOwnerUnavailable
		}
		if len(page.Items) == publicationReviewLimit {
			page.NextCursor = cityID + "." + relation + "." + page.Items[len(page.Items)-1].ID
			break
		}
		page.Items = append(page.Items, item)
	}
	if rows.Err() != nil || rows.Close() != nil {
		return PublicationReviewPage{}, storeaccess.ErrStoreOwnerUnavailable
	}
	return page, nil
}

const publicationReviewOperation = "listOperatorStorePublicationReview"

// Both admitted transports share one current-merchant-permission read boundary.
// Browser grants cannot fall back to the native credential or another operation.
func verifyPublicationReviewer(ctx context.Context, identity identityaccess.Sessions, token string, browser bool) (string, error) {
	if token == "" {
		return "", identityaccess.ErrUnauthorized
	}
	if identity == nil || ctx.Err() != nil {
		return "", identityaccess.ErrIdentityUnavailable
	}
	var actor identityaccess.VerifiedActor
	var err error
	if browser {
		resolver, ok := identity.(interface {
			ResolveBrowserOwnerGrant(context.Context, string, string) (identityaccess.VerifiedActor, error)
		})
		if !ok {
			return "", identityaccess.ErrIdentityUnavailable
		}
		actor, err = resolver.ResolveBrowserOwnerGrant(ctx, token, publicationReviewOperation)
	} else {
		actor, err = identity.ResolveCurrentSession(ctx, token)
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
	if !browser {
		if err = identity.RequireOperatorPermission(ctx, token, actor.Subject, "merchant"); err != nil {
			return "", err
		}
	}
	return actor.Subject, nil
}

// A bounded, read-only projection with current authorization before and
// after the database snapshot. Never return a page after cancellation or
// a changed authorization decision.
func NewOperatorPublicationReviewHandler(identity identityaccess.Sessions, grants *PostgresRepository) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", "GET")
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		if !browseraccess.NativeOrAdmitted(r) || len(r.Header.Values("Cookie")) != 0 {
			writeFailure(w, identityaccess.ErrForbidden)
			return
		}
		browser := len(r.Header.Values("Origin")) != 0
		var token string
		var ok bool
		if browser {
			token, ok = identityaccess.BrowserOwnerGrant(r.Header)
		} else {
			token, ok = identityaccess.Bearer(r.Header)
		}
		if !ok {
			writeFailure(w, identityaccess.ErrUnauthorized)
			return
		}
		cityID, relation := r.PathValue("cityID"), r.PathValue("relation")
		after, ok := publicationReviewCursor(r.URL.RawQuery, cityID, relation)
		if !ok || r.URL.RawPath != "" || r.URL.ForceQuery || r.ContentLength != 0 || len(r.TransferEncoding) != 0 ||
			!publicid.Valid(cityID) || !storeaccess.ValidRelation(relation) {
			writeFailure(w, storeaccess.ErrInvalidChange)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 4*time.Second)
		defer cancel()
		actor, err := verifyPublicationReviewer(ctx, identity, token, browser)
		if err != nil {
			writeFailure(w, err)
			return
		}
		page, err := grants.readPublicationReview(ctx, cityID, relation, after)
		if err != nil {
			writeFailure(w, err)
			return
		}
		current, err := verifyPublicationReviewer(ctx, identity, token, browser)
		if err != nil {
			writeFailure(w, err)
			return
		}
		if current != actor {
			writeFailure(w, identityaccess.ErrForbidden)
			return
		}
		if ctx.Err() != nil {
			writeFailure(w, storeaccess.ErrStoreOwnerUnavailable)
			return
		}
		jsonwire.WriteJSON(w, http.StatusOK, page)
	})
}
