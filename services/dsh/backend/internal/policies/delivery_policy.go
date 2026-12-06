package policies

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"slices"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/publicid"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/storeaccess"
	"github.com/lib/pq"
)

// CityDeliveryPolicy carries the effective radius/version used by checkout.
// A zero version is an internal absence marker for a verified active city, not a usable policy.
type CityDeliveryPolicy struct {
	CityID        string         `json:"cityId"`
	Version       int64          `json:"version"`
	RadiusMetres  int64          `json:"radiusMetres"`
	UpdatedAt     time.Time      `json:"updatedAt"`
	DistanceBands []DistanceBand `json:"distanceBands,omitempty"`
}
type CityDeliveryPolicyReader interface {
	ReadCityDeliveryPolicy(context.Context, string) (CityDeliveryPolicy, error)
}

func (source *PostgresPolicySource) ReadCityDeliveryPolicy(ctx context.Context, city string) (CityDeliveryPolicy, error) {
	if !publicid.Valid(city) {
		return CityDeliveryPolicy{}, storeaccess.ErrInvalidChange
	}
	if source == nil || source.db == nil {
		return CityDeliveryPolicy{}, storeaccess.ErrPolicyUnavailable
	}
	var p CityDeliveryPolicy
	var version, radius sql.NullInt64
	var updated sql.NullTime
	var raw []byte
	err := source.db.QueryRowContext(ctx, `SELECT c.id,p.version,p.radius_metres,p.updated_at,p.distance_bands
		FROM `+pq.QuoteIdentifier(source.schema)+`.service_cities c
		LEFT JOIN `+pq.QuoteIdentifier(source.schema)+`.service_city_delivery_policies p ON p.city_id=c.id
		WHERE c.id=$1 AND c.active`, city).Scan(&p.CityID, &version, &radius, &updated, &raw)
	if err != nil || p.CityID != city {
		return CityDeliveryPolicy{}, storeaccess.ErrPolicyUnavailable
	}
	if !version.Valid {
		if radius.Valid || updated.Valid || raw != nil {
			return CityDeliveryPolicy{}, storeaccess.ErrPolicyUnavailable
		}
		return CityDeliveryPolicy{CityID: city}, nil
	}
	if !radius.Valid || !updated.Valid {
		return CityDeliveryPolicy{}, storeaccess.ErrPolicyUnavailable
	}
	p.Version, p.RadiusMetres, p.UpdatedAt = version.Int64, radius.Int64, updated.Time.UTC()
	if !decodeDeliveryProjection(&p, raw, city) {
		return CityDeliveryPolicy{}, storeaccess.ErrPolicyUnavailable
	}
	return p, nil
}

// A verified active city may lack a policy, or have a radius with no
// approved tariff. Neither state invents an approved tariff or payable quote.
func validDeliveryProjection(p CityDeliveryPolicy, city string) bool {
	if !publicid.Valid(city) || p.CityID != city {
		return false
	}
	if p.Version == 0 {
		return p.RadiusMetres == 0 && p.UpdatedAt.IsZero() && p.DistanceBands == nil
	}
	if p.Version < 1 || p.Version > jsonwire.MaxVersion ||
		p.RadiusMetres < 1 || p.RadiusMetres > 2147483647 || p.UpdatedAt.IsZero() {
		return false
	}
	if _, err := p.UpdatedAt.MarshalJSON(); err != nil {
		return false
	}
	if p.DistanceBands == nil {
		return true
	}
	raw, err := json.Marshal(p.DistanceBands)
	_, valid := DecodeDistanceBands(raw)
	return err == nil && valid
}

func decodeDeliveryProjection(p *CityDeliveryPolicy, raw []byte, city string) bool {
	if raw != nil {
		var valid bool
		p.DistanceBands, valid = DecodeDistanceBands(raw)
		if !valid {
			return false
		}
	}
	p.UpdatedAt = p.UpdatedAt.UTC()
	return validDeliveryProjection(*p, city)
}

func matchesDeliveryChange(p CityDeliveryPolicy, city string, expected, radius int64, bands []DistanceBand) bool {
	return expected >= 0 && expected < jsonwire.MaxVersion &&
		validDeliveryProjection(p, city) && p.Version == expected+1 && p.RadiusMetres == radius &&
		p.DistanceBands != nil && slices.EqualFunc(p.DistanceBands, bands, func(a, b DistanceBand) bool {
		return a.RatePerKmMinor == b.RatePerKmMinor &&
			((a.UpToMeters == nil && b.UpToMeters == nil) ||
				(a.UpToMeters != nil && b.UpToMeters != nil && *a.UpToMeters == *b.UpToMeters))
	})
}
func cityDeliveryPolicyHandler(identity identityaccess.Sessions, reader CityDeliveryPolicyReader) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", "GET")
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		if r.ContentLength != 0 || len(r.TransferEncoding) != 0 || r.URL.ForceQuery {
			storeaccess.WriteFailure(w, storeaccess.ErrInvalidChange)
			return
		}
		authority := policyAuthority{identity: identity, operation: "getCityDeliveryPolicy", queryAllowed: r.URL.RawQuery == ""}
		actor, ok := authority.admit(w, r)
		if !ok {
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 4*time.Second)
		defer cancel()
		p, err := reader.ReadCityDeliveryPolicy(ctx, r.PathValue("cityID"))
		if !authority.recheck(w, r.WithContext(ctx), actor) {
			return
		}
		if err != nil {
			storeaccess.WriteFailure(w, err)
			return
		}
		if !validDeliveryProjection(p, r.PathValue("cityID")) {
			storeaccess.WriteFailure(w, storeaccess.ErrPolicyUnavailable)
			return
		}
		if p.Version == 0 {
			jsonwire.WriteJSON(w, http.StatusOK, struct {
				CityID  string `json:"cityId"`
				Version int64  `json:"version"`
			}{p.CityID, 0})
			return
		}
		jsonwire.WriteJSON(w, http.StatusOK, p)
	}
}

func cityDeliveryPolicyPreviewHandler(identity identityaccess.Sessions, reader CityDeliveryPolicyReader) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		authority := policyAuthority{identity: identity, operation: "previewCityDeliveryPolicy", queryAllowed: r.URL.RawQuery == ""}
		actor, ok := authority.admit(w, r)
		if !ok {
			return
		}
		var input struct {
			ExpectedVersion *int64          `json:"expectedVersion"`
			RadiusMetres    *int64          `json:"radiusMetres"`
			DistanceMetres  *int64          `json:"distanceMetres"`
			DistanceBands   json.RawMessage `json:"distanceBands"`
		}
		if jsonwire.DecodeObject(w, r, 8*1024, &input) != nil || input.ExpectedVersion == nil || *input.ExpectedVersion < 0 || *input.ExpectedVersion > jsonwire.MaxVersion ||
			input.RadiusMetres == nil || *input.RadiusMetres < 1 || *input.RadiusMetres > 2147483647 ||
			input.DistanceMetres == nil || *input.DistanceMetres < 0 || *input.DistanceMetres > *input.RadiusMetres {
			storeaccess.WriteFailure(w, storeaccess.ErrInvalidChange)
			return
		}
		fee, ok := DistanceBandFee(*input.DistanceMetres, input.DistanceBands)
		if !ok {
			storeaccess.WriteFailure(w, storeaccess.ErrInvalidChange)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 4*time.Second)
		defer cancel()
		city := r.PathValue("cityID")
		current, err := reader.ReadCityDeliveryPolicy(ctx, city)
		if !authority.recheck(w, r.WithContext(ctx), actor) {
			return
		}
		if err != nil {
			storeaccess.WriteFailure(w, err)
			return
		}
		if !validDeliveryProjection(current, city) {
			storeaccess.WriteFailure(w, storeaccess.ErrPolicyUnavailable)
			return
		}
		if current.Version != *input.ExpectedVersion {
			storeaccess.WriteFailure(w, storeaccess.ErrPolicyVersionConflict)
			return
		}
		jsonwire.WriteJSON(w, http.StatusOK, struct {
			CityID         string `json:"cityId"`
			Version        int64  `json:"version"`
			RadiusMetres   int64  `json:"radiusMetres"`
			DistanceMetres int64  `json:"distanceMetres"`
			FeeYER         string `json:"feeYer"`
			Payable        bool   `json:"payable"`
		}{city, current.Version, *input.RadiusMetres, *input.DistanceMetres, fee, false})
	}
}
