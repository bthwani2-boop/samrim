package policies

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

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/publicid"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/storeaccess"
)

type CityDeliveryPolicyWriter interface {
	ApplyCityDeliveryPolicy(context.Context, string, string, string, int64, int64, []DistanceBand, string) (CityDeliveryPolicy, bool, error)
}

func validDeliveryPolicyChange(city, operation string, expected, radius int64, bands []DistanceBand, reason string) bool {
	raw, err := json.Marshal(bands)
	_, valid := DecodeDistanceBands(raw)
	_, reasonValid := policyReason(reason, false)
	return err == nil && valid && publicid.Valid(city) && publicid.ValidOperation(operation) &&
		jsonwire.ValidExpectedCounter(expected) && radius >= 1 && radius <= 2147483647 &&
		reasonValid
}

func cityDeliveryPolicyWriteHandler(identity identityaccess.Sessions, writer CityDeliveryPolicyWriter) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		authority := policyAuthority{identity: identity, operation: "replaceCityDeliveryPolicy", queryAllowed: r.URL.RawQuery == ""}
		actor, ok := authority.admit(w, r)
		if !ok {
			return
		}
		var input struct {
			OperationID     string          `json:"operationId"`
			ExpectedVersion *int64          `json:"expectedVersion"`
			RadiusMetres    *int64          `json:"radiusMetres"`
			DistanceBands   json.RawMessage `json:"distanceBands"`
			Reason          string          `json:"reason"`
		}
		if jsonwire.DecodeObject(w, r, 8192, &input) != nil || input.ExpectedVersion == nil || input.RadiusMetres == nil {
			storeaccess.WriteFailure(w, storeaccess.ErrInvalidChange)
			return
		}
		bands, valid := DecodeDistanceBands(input.DistanceBands)
		city := r.PathValue("cityID")
		if !valid || !validDeliveryPolicyChange(city, input.OperationID, *input.ExpectedVersion, *input.RadiusMetres, bands, input.Reason) {
			storeaccess.WriteFailure(w, storeaccess.ErrInvalidChange)
			return
		}
		if !authority.recheck(w, r, actor) {
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 4*time.Second)
		defer cancel()
		p, replay, err := writer.ApplyCityDeliveryPolicy(ctx, actor, city, input.OperationID, *input.ExpectedVersion, *input.RadiusMetres, bands, strings.TrimSpace(input.Reason))
		if !authority.settle(w, r.WithContext(ctx), actor) {
			return
		}
		if err != nil {
			storeaccess.WriteFailure(w, err)
			return
		}
		if !matchesDeliveryChange(p, city, *input.ExpectedVersion, *input.RadiusMetres, bands) {
			storeaccess.WriteFailure(w, storeaccess.ErrUnknownResult)
			return
		}
		jsonwire.WriteJSON(w, http.StatusOK, struct {
			Policy CityDeliveryPolicy `json:"policy"`
			Replay bool               `json:"replay"`
		}{p, replay})
	}
}

func readDeliveryCommand(ctx context.Context, tx *sql.Tx, actor, city, operation, reason string, expected, radius int64, bands []DistanceBand, hash string) (CityDeliveryPolicy, bool, error) {
	var p CityDeliveryPolicy
	var storedHash, storedActor, storedReason string
	var raw []byte
	err := tx.QueryRowContext(ctx, `SELECT city_id,resulting_version,radius_metres,distance_bands,changed_at,request_hash,acting_actor_id,reason
 FROM service_city_delivery_policy_commands WHERE city_id=$1 AND operation_id=$2`, city, operation).Scan(&p.CityID, &p.Version, &p.RadiusMetres, &raw, &p.UpdatedAt, &storedHash, &storedActor, &storedReason)
	if errors.Is(err, sql.ErrNoRows) {
		return CityDeliveryPolicy{}, false, nil
	}
	if err != nil {
		return CityDeliveryPolicy{}, false, err
	}
	if storedHash != hash {
		return CityDeliveryPolicy{}, false, storeaccess.ErrOperationConflict
	}
	if storedActor != actor || storedReason != reason ||
		!decodeDeliveryProjection(&p, raw, city) || !matchesDeliveryChange(p, city, expected, radius, bands) {
		return CityDeliveryPolicy{}, false, storeaccess.ErrUnknownResult
	}
	return p, true, nil
}

func (source *PostgresPolicySource) committedDeliveryPolicy(ctx context.Context, actor, city, operation, reason string, expected, radius int64, bands []DistanceBand, hash string) (CityDeliveryPolicy, bool, error) {
	tx, err := source.beginPolicyTransaction(ctx, false)
	if err != nil {
		return CityDeliveryPolicy{}, false, err
	}
	defer tx.Rollback()
	policy, found, err := readDeliveryCommand(ctx, tx, actor, city, operation, reason, expected, radius, bands, hash)
	if err != nil {
		return CityDeliveryPolicy{}, false, err
	}
	if err = tx.Commit(); err != nil {
		return CityDeliveryPolicy{}, false, err
	}
	return policy, found, nil
}

func (source *PostgresPolicySource) ApplyCityDeliveryPolicy(ctx context.Context, actor, city, operation string, expected, radius int64, bands []DistanceBand, reason string) (CityDeliveryPolicy, bool, error) {
	if source == nil || source.db == nil {
		return CityDeliveryPolicy{}, false, storeaccess.ErrPolicyUnavailable
	}
	if !validDeliveryPolicyChange(city, operation, expected, radius, bands, reason) || !identityaccess.ValidActorID(actor) {
		return CityDeliveryPolicy{}, false, storeaccess.ErrInvalidChange
	}
	reason = strings.TrimSpace(reason)
	raw, err := json.Marshal(bands)
	if err != nil {
		return CityDeliveryPolicy{}, false, storeaccess.ErrInvalidChange
	}
	payload, err := json.Marshal(struct {
		Actor, City, Operation, Reason string
		Expected, Radius               int64
		Bands                          json.RawMessage
	}{actor, city, operation, reason, expected, radius, raw})
	if err != nil {
		return CityDeliveryPolicy{}, false, storeaccess.ErrInvalidChange
	}
	sum := sha256.Sum256(payload)
	hash := hex.EncodeToString(sum[:])
	tx, err := source.beginPolicyTransaction(ctx, true)
	if err != nil {
		return CityDeliveryPolicy{}, false, storeaccess.ErrPolicyUnavailable
	}
	defer tx.Rollback()
	var active bool
	if err = tx.QueryRowContext(ctx, `SELECT active FROM service_cities WHERE id=$1 FOR UPDATE`, city).Scan(&active); err != nil || !active {
		return CityDeliveryPolicy{}, false, storeaccess.ErrPolicyUnavailable
	}
	prior, found, err := readDeliveryCommand(ctx, tx, actor, city, operation, reason, expected, radius, bands, hash)
	if errors.Is(err, storeaccess.ErrOperationConflict) || errors.Is(err, storeaccess.ErrUnknownResult) {
		return CityDeliveryPolicy{}, false, err
	}
	if err != nil {
		return CityDeliveryPolicy{}, false, storeaccess.ErrPolicyUnavailable
	}
	if found {
		if tx.Commit() != nil {
			return CityDeliveryPolicy{}, false, storeaccess.ErrUnknownResult
		}
		return prior, true, nil
	}
	var p CityDeliveryPolicy
	var storedBands []byte
	if expected == 0 {
		err = tx.QueryRowContext(ctx, `INSERT INTO service_city_delivery_policies(city_id,version,radius_metres,distance_bands)
 VALUES($1,1,$2,$3::jsonb) ON CONFLICT(city_id) DO NOTHING RETURNING city_id,version,radius_metres,updated_at,distance_bands`, city, radius, string(raw)).Scan(&p.CityID, &p.Version, &p.RadiusMetres, &p.UpdatedAt, &storedBands)
	} else {
		err = tx.QueryRowContext(ctx, `UPDATE service_city_delivery_policies SET version=version+1,radius_metres=$3,distance_bands=$4::jsonb,updated_at=transaction_timestamp()
 WHERE city_id=$1 AND version=$2 RETURNING city_id,version,radius_metres,updated_at,distance_bands`, city, expected, radius, string(raw)).Scan(&p.CityID, &p.Version, &p.RadiusMetres, &p.UpdatedAt, &storedBands)
	}
	if errors.Is(err, sql.ErrNoRows) {
		return CityDeliveryPolicy{}, false, storeaccess.ErrPolicyVersionConflict
	}
	if err != nil {
		return CityDeliveryPolicy{}, false, storeaccess.ErrPolicyUnavailable
	}
	if !decodeDeliveryProjection(&p, storedBands, city) || !matchesDeliveryChange(p, city, expected, radius, bands) {
		return CityDeliveryPolicy{}, false, storeaccess.ErrUnknownResult
	}
	_, err = tx.ExecContext(ctx, `INSERT INTO service_city_delivery_policy_commands(city_id,operation_id,request_hash,acting_actor_id,reason,resulting_version,radius_metres,distance_bands,changed_at)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9)`, city, operation, hash, actor, reason, p.Version, p.RadiusMetres, string(storedBands), p.UpdatedAt)
	if err != nil {
		return CityDeliveryPolicy{}, false, storeaccess.ErrPolicyUnavailable
	}
	if err = tx.Commit(); err == nil {
		return p, false, nil
	}
	// A lost commit reply is not proof of rollback. Only an identical command may be reconciled.
	prior, found, err = source.committedDeliveryPolicy(ctx, actor, city, operation, reason, expected, radius, bands, hash)
	if errors.Is(err, storeaccess.ErrOperationConflict) {
		return CityDeliveryPolicy{}, false, err
	}
	if err == nil && found {
		return prior, true, nil
	}
	return CityDeliveryPolicy{}, false, storeaccess.ErrUnknownResult
}
