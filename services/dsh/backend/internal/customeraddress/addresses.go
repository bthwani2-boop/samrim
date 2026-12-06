package customeraddress

import (
	"context"
	"database/sql"
	"errors"
	"math"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/browseraccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/customeraccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/publicid"
	"github.com/lib/pq"
)

// Address is a private DSH record, not an Identity account or a serviceability decision.
type Address struct {
	ID        string  `json:"id"`
	CityID    string  `json:"cityId"`
	Label     string  `json:"label"`
	Details   string  `json:"details"`
	Latitude  float64 `json:"latitude"`
	Longitude float64 `json:"longitude"`
	Version   int64   `json:"version"`
}
type AddressChange struct {
	CityID          string   `json:"cityId"`
	Label           string   `json:"label"`
	Details         string   `json:"details"`
	Latitude        *float64 `json:"latitude"`
	Longitude       *float64 `json:"longitude"`
	ExpectedVersion *int64   `json:"expectedVersion"`
}
type AddressPage struct {
	ActorID    string    `json:"actorId"`
	Items      []Address `json:"items"`
	NextCursor string    `json:"nextCursor,omitempty"`
}
type AddressResult struct {
	ActorID string  `json:"actorId"`
	Address Address `json:"address"`
	Replay  bool    `json:"replay"`
}

type addressRead struct {
	ActorID string  `json:"actorId"`
	Address Address `json:"address"`
}

var addressIDRule = regexp.MustCompile("^addr-[a-f0-9]{32}$")

type Handler struct{ *customeraccess.Scope }

func Routes(scope *customeraccess.Scope) []customeraccess.Route {
	h := &Handler{Scope: scope}
	return []customeraccess.Route{
		{Method: "GET", Path: "/v1/addresses", Operation: "listCurrentCustomerAddresses", Handler: h.listAddresses},
		{Method: "GET", Path: "/v1/addresses/{addressID}", Operation: "getCurrentCustomerAddress", Handler: h.getAddress},
		{Method: "PUT", Path: "/v1/addresses/{addressID}", Operation: "saveCurrentCustomerAddress", Handler: h.saveAddress},
	}
}

// ValidID is the canonical Customer address identifier admission.
func ValidID(id string) bool { return addressIDRule.MatchString(id) }

const (
	addressPageLimit = 20
	// The owner contract bounds decoded text at 80+300 Unicode scalars.
	// Supplementary scalars can take 12 JSON bytes each; allow escaped
	// member names, city ID and envelope while retaining a fixed ceiling.
	addressCommandMaxBytes = 8192
)

func validAddressText(s string, max int) bool {
	n := utf8.RuneCountInString(s)
	return utf8.ValidString(s) && n >= 1 && n <= max && !strings.ContainsFunc(s, unicode.IsControl)
}
func validAddressChange(v *AddressChange) bool {
	v.Label, v.Details = strings.TrimSpace(v.Label), strings.TrimSpace(v.Details)
	return publicid.Valid(v.CityID) && validAddressText(v.Label, 80) && validAddressText(v.Details, 300) &&
		v.Latitude != nil && v.Longitude != nil && !math.IsNaN(*v.Latitude) && !math.IsNaN(*v.Longitude) &&
		math.Abs(*v.Latitude) <= 90 && math.Abs(*v.Longitude) <= 180 &&
		v.ExpectedVersion != nil && jsonwire.ValidExpectedCounter(*v.ExpectedVersion)
}

// All address fields are required by the owner. The shared command boundary
// rejects ambiguous names and malformed Unicode before domain validation.
func decodeAddressChange(w http.ResponseWriter, r *http.Request) (AddressChange, bool) {
	var v AddressChange
	if !browseraccess.NativeOrAdmitted(r) || jsonwire.DecodeObject(w, r, addressCommandMaxBytes, &v) != nil || !validAddressChange(&v) {
		return AddressChange{}, false
	}
	return v, true
}

func scanAddress(row interface{ Scan(...any) error }) (Address, error) {
	var a Address
	err := row.Scan(&a.ID, &a.CityID, &a.Label, &a.Details, &a.Latitude, &a.Longitude, &a.Version)
	return a, err
}

func (h *Handler) listAddresses(w http.ResponseWriter, r *http.Request) {
	params, err := url.ParseQuery(r.URL.RawQuery)
	after := params.Get("after")
	if err != nil ||
		(len(params) != 0 && (len(params) != 1 || len(params["after"]) != 1 || !ValidID(after))) {
		jsonwire.WriteJSON(w, 400, map[string]string{"error": "INVALID_REQUEST"}, jsonwire.PlainErrorResponse)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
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
	rows, err := tx.QueryContext(ctx, "SELECT id,city_id,label,details,latitude,longitude,version FROM "+pq.QuoteIdentifier(h.Schema())+".customer_addresses WHERE actor_id=$1 AND id COLLATE \"C\" > $2 ORDER BY id COLLATE \"C\" LIMIT $3", actor, after, addressPageLimit+1)
	if err != nil {
		jsonwire.WriteJSON(w, 503, map[string]string{"error": "OWNER_UNAVAILABLE"}, jsonwire.PlainErrorResponse)
		return
	}
	defer rows.Close()
	result := AddressPage{ActorID: actor, Items: []Address{}}
	for rows.Next() {
		a, e := scanAddress(rows)
		if e != nil {
			jsonwire.WriteJSON(w, 503, map[string]string{"error": "OWNER_UNAVAILABLE"}, jsonwire.PlainErrorResponse)
			return
		}
		if len(result.Items) == addressPageLimit {
			result.NextCursor = result.Items[len(result.Items)-1].ID
			break
		}
		result.Items = append(result.Items, a)
	}
	if rows.Err() != nil || rows.Close() != nil || tx.Commit() != nil {
		jsonwire.WriteJSON(w, 503, map[string]string{"error": "OWNER_UNAVAILABLE"}, jsonwire.PlainErrorResponse)
		return
	}
	if status = h.StillCurrent(ctx, token, actor); status != 200 {
		jsonwire.WriteJSON(w, status, map[string]string{"error": "UNAUTHORIZED_OR_OWNER_UNAVAILABLE"}, jsonwire.PlainErrorResponse)
		return
	}
	jsonwire.WriteJSON(w, http.StatusOK, result, jsonwire.PlainErrorResponse)
}

func (h *Handler) getAddress(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("addressID")
	if !ValidID(id) || r.URL.RawQuery != "" {
		jsonwire.WriteJSON(w, 400, map[string]string{"error": "INVALID_REQUEST"}, jsonwire.PlainErrorResponse)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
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
	address, err := scanAddress(tx.QueryRowContext(ctx, "SELECT id,city_id,label,details,latitude,longitude,version FROM "+pq.QuoteIdentifier(h.Schema())+".customer_addresses WHERE actor_id=$1 AND id=$2", actor, id))
	missing := errors.Is(err, sql.ErrNoRows)
	if (err != nil && !missing) || tx.Commit() != nil {
		jsonwire.WriteJSON(w, 503, map[string]string{"error": "OWNER_UNAVAILABLE"}, jsonwire.PlainErrorResponse)
		return
	}
	if status = h.StillCurrent(ctx, token, actor); status != 200 {
		jsonwire.WriteJSON(w, status, map[string]string{"error": "UNAUTHORIZED_OR_OWNER_UNAVAILABLE"}, jsonwire.PlainErrorResponse)
		return
	}
	if missing {
		jsonwire.WriteJSON(w, 404, map[string]string{"error": "ADDRESS_NOT_FOUND"}, jsonwire.PlainErrorResponse)
		return
	}
	jsonwire.WriteJSON(w, http.StatusOK, addressRead{ActorID: actor, Address: address}, jsonwire.PlainErrorResponse)
}

func (h *Handler) saveAddress(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("addressID")
	// Admit the complete address representation once, before consulting
	// Identity. Only a validated command can enter the private owner scope.
	if !ValidID(id) {
		jsonwire.WriteJSON(w, http.StatusBadRequest, map[string]string{"error": "INVALID_REQUEST"}, jsonwire.PlainErrorResponse)
		return
	}
	change, ok := decodeAddressChange(w, r)
	if !ok {
		jsonwire.WriteJSON(w, http.StatusBadRequest, map[string]string{"error": "INVALID_REQUEST"}, jsonwire.PlainErrorResponse)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 6*time.Second)
	defer cancel()
	token := customeraccess.Credential(r)
	actor, status := h.Actor(ctx, token)
	if status != http.StatusOK {
		jsonwire.WriteJSON(w, status, map[string]string{"error": "UNAUTHORIZED_OR_OWNER_UNAVAILABLE"}, jsonwire.PlainErrorResponse)
		return
	}
	result, status := h.writeAddress(ctx, actor, token, id, change)
	if status != 200 {
		switch status {
		case http.StatusBadRequest:
			jsonwire.WriteJSON(w, status, map[string]string{"error": "INVALID_REQUEST"}, jsonwire.PlainErrorResponse)
		case http.StatusConflict:
			h.RejectDecision(w, ctx, token, actor, status, "ADDRESS_VERSION_CONFLICT")
		case http.StatusNotFound:
			h.RejectDecision(w, ctx, token, actor, status, "CITY_UNAVAILABLE")
		case http.StatusUnauthorized, http.StatusForbidden:
			jsonwire.WriteJSON(w, status, map[string]string{"error": "UNAUTHORIZED"}, jsonwire.PlainErrorResponse)
		default:
			jsonwire.WriteJSON(w, status, map[string]string{"error": "OPERATION_RESULT_UNKNOWN"}, jsonwire.PlainErrorResponse)
		}
		return
	}
	jsonwire.WriteJSON(w, http.StatusOK, result, jsonwire.PlainErrorResponse)
}

func (h *Handler) writeAddress(ctx context.Context, actor, token, id string, c AddressChange) (AddressResult, int) {
	tx, err := h.Begin(ctx, true)
	if err != nil {
		return AddressResult{}, 503
	}
	defer tx.Rollback()
	// Serialize creation of the same actor/address as well as edits; never lock or access another actor's row.
	if _, err = tx.ExecContext(ctx, "SELECT pg_advisory_xact_lock(84933,hashtext($1))", actor+":"+id); err != nil {
		return AddressResult{}, 503
	}
	old, err := scanAddress(tx.QueryRowContext(ctx, "SELECT id,city_id,label,details,latitude,longitude,version FROM "+pq.QuoteIdentifier(h.Schema())+".customer_addresses WHERE actor_id=$1 AND id=$2 FOR UPDATE", actor, id))
	exists := err == nil
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return AddressResult{}, 503
	}
	proposed := Address{ID: id, CityID: c.CityID, Label: c.Label, Details: c.Details, Latitude: *c.Latitude, Longitude: *c.Longitude, Version: *c.ExpectedVersion + 1}
	// Exact replay of the same resource/version is readback, not another mutation. A later edit is a conflict.
	replay := exists && old == proposed
	if !replay {
		if (!exists && *c.ExpectedVersion != 0) || (exists && old.Version != *c.ExpectedVersion) {
			return AddressResult{}, 409
		}
		var active bool
		if err = tx.QueryRowContext(ctx, "SELECT active FROM "+pq.QuoteIdentifier(h.Schema())+".service_cities WHERE id=$1 FOR SHARE", c.CityID).Scan(&active); errors.Is(err, sql.ErrNoRows) || err == nil && !active {
			return AddressResult{}, 404
		}
		if err != nil {
			return AddressResult{}, 503
		}
		if exists {
			_, err = tx.ExecContext(ctx, "UPDATE "+pq.QuoteIdentifier(h.Schema())+".customer_addresses SET city_id=$3,label=$4,details=$5,latitude=$6,longitude=$7,version=$8,updated_at=transaction_timestamp() WHERE actor_id=$1 AND id=$2 AND version=$9", actor, id, c.CityID, c.Label, c.Details, *c.Latitude, *c.Longitude, proposed.Version, *c.ExpectedVersion)
		} else {
			_, err = tx.ExecContext(ctx, "INSERT INTO "+pq.QuoteIdentifier(h.Schema())+".customer_addresses(actor_id,id,city_id,label,details,latitude,longitude,version) VALUES($1,$2,$3,$4,$5,$6,$7,$8)", actor, id, c.CityID, c.Label, c.Details, *c.Latitude, *c.Longitude, proposed.Version)
		}
		if err != nil {
			return AddressResult{}, 503
		}
	}
	if status := h.StillCurrent(ctx, token, actor); status != 200 {
		return AddressResult{}, status
	}
	if err = tx.Commit(); err != nil {
		return AddressResult{}, 503
	}
	if status := h.StillCurrent(ctx, token, actor); status != 200 {
		return AddressResult{}, 503
	}
	return AddressResult{ActorID: actor, Address: proposed, Replay: replay}, 200
}
