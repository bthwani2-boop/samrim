package customercart

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"net/url"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/customeraccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/customeraddress"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/publicid"
	"github.com/lib/pq"
)

type DeliveryEvidence struct {
	StoreCityID    string  `json:"storeCityId"`
	AddressCityID  string  `json:"addressCityId"`
	AddressVersion int64   `json:"addressVersion"`
	PolicyVersion  int64   `json:"policyVersion"`
	RadiusMetres   int64   `json:"radiusMetres"`
	DistanceMetres float64 `json:"distanceMetres"`
}
type DeliveryServiceability struct {
	ActorID     string               `json:"actorId"`
	StoreID     string               `json:"storeId"`
	AddressID   string               `json:"addressId"`
	Status      string               `json:"status"`
	Evidence    *DeliveryEvidence    `json:"evidence,omitempty"`
	DistanceFee *DistanceFeeEstimate `json:"distanceFeeEstimate,omitempty"`
}

// Read geographic eligibility and its advisory fee in one owner snapshot.
func (h *Handler) deliveryServiceability(w http.ResponseWriter, r *http.Request) {
	store := r.PathValue("storeID")
	params, err := url.ParseQuery(r.URL.RawQuery)
	address := params.Get("addressId")
	if err != nil || len(params) != 1 || len(params["addressId"]) != 1 || !publicid.Valid(store) || !customeraddress.ValidID(address) {
		jsonwire.WriteJSON(w, 400, map[string]string{"error": "INVALID_REQUEST"}, jsonwire.PlainErrorResponse)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 4*time.Second)
	defer cancel()
	token := customeraccess.Credential(r)
	actor, status := h.Actor(ctx, token)
	if status != 200 {
		jsonwire.WriteJSON(w, status, map[string]string{"error": "UNAUTHORIZED_OR_OWNER_UNAVAILABLE"}, jsonwire.PlainErrorResponse)
		return
	}
	tx, err := h.Begin(ctx, false)
	if err != nil {
		jsonwire.WriteJSON(w, 503, map[string]string{"error": "OWNER_UNAVAILABLE"}, jsonwire.PlainErrorResponse)
		return
	}
	defer tx.Rollback()
	result, err := h.readDeliveryServiceability(ctx, tx, actor, store, address)
	if err == nil {
		result.DistanceFee, err = h.readDistanceFeeEstimate(ctx, tx, result)
	}
	if err != nil {
		jsonwire.WriteJSON(w, 503, map[string]string{"error": "OWNER_UNAVAILABLE"}, jsonwire.PlainErrorResponse)
		return
	}
	if tx.Commit() != nil {
		jsonwire.WriteJSON(w, 503, map[string]string{"error": "OWNER_UNAVAILABLE"}, jsonwire.PlainErrorResponse)
		return
	}
	if status = h.StillCurrent(ctx, token, actor); status != 200 {
		jsonwire.WriteJSON(w, status, map[string]string{"error": "UNAUTHORIZED_OR_OWNER_UNAVAILABLE"}, jsonwire.PlainErrorResponse)
		return
	}
	jsonwire.WriteJSON(w, http.StatusOK, result, jsonwire.PlainErrorResponse)
}

// The serviceability endpoint and checkout review consume the same owner
// snapshot. PostGIS computes the distance once, in metres, with the existing
// mean-earth spherical radius. The unrounded result determines eligibility
// and remains the evidence consumed by the distance fee estimate.
func (h *Handler) readDeliveryServiceability(ctx context.Context, tx *sql.Tx, actor, store, address string) (DeliveryServiceability, error) {
	result := DeliveryServiceability{ActorID: actor, StoreID: store, AddressID: address, Status: "UNAVAILABLE"}
	var evidence DeliveryEvidence
	schema := pq.QuoteIdentifier(h.Schema())
	err := tx.QueryRowContext(ctx, `WITH delivery AS MATERIALIZED (
  SELECT s.city_id AS store_city_id,a.city_id AS address_city_id,
    a.version AS address_version,p.version AS policy_version,p.radius_metres,
    public.ST_DistanceSphere(
      public.ST_SetSRID(public.ST_MakePoint(s.longitude,s.latitude),4326),
      public.ST_SetSRID(public.ST_MakePoint(a.longitude,a.latitude),4326),
      6371008.8::double precision
    ) AS distance_metres
  FROM `+schema+`.stores s
  JOIN `+schema+`.service_cities sc ON sc.id=s.city_id AND sc.active
  JOIN `+schema+`.verticals v ON v.id=s.vertical_id AND v.active
  JOIN `+schema+`.customer_addresses a ON a.actor_id=$1 AND a.id=$3
  JOIN `+schema+`.service_cities ac ON ac.id=a.city_id AND ac.active
  JOIN `+schema+`.service_city_delivery_policies p ON p.city_id=s.city_id
  WHERE s.id=$2 AND s.published AND s.city_id<>'' AND a.city_id<>''
    AND s.latitude BETWEEN -90 AND 90 AND s.longitude BETWEEN -180 AND 180
    AND a.latitude BETWEEN -90 AND 90 AND a.longitude BETWEEN -180 AND 180
    AND p.radius_metres>0
)
SELECT store_city_id,address_city_id,address_version,policy_version,radius_metres,distance_metres,
  CASE WHEN store_city_id=address_city_id AND distance_metres<=radius_metres
    THEN 'SERVICEABLE' ELSE 'UNSERVICEABLE' END
FROM delivery`, actor, store, address).Scan(
		&evidence.StoreCityID, &evidence.AddressCityID, &evidence.AddressVersion, &evidence.PolicyVersion, &evidence.RadiusMetres, &evidence.DistanceMetres, &result.Status)
	if errors.Is(err, sql.ErrNoRows) {
		return result, nil
	}
	if err != nil {
		return result, err
	}
	result.Evidence = &evidence
	return result, nil
}
