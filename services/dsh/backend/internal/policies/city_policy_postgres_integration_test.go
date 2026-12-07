package policies

import (
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/storeaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/testfixture"
)

// Optional real PostgreSQL acceptance proof. Only the dedicated synthetic
// agent02 database is permitted, and every run creates a fresh DSH namespace.
// Source/build tests without this environment explicitly SKIP; never pass
// this test against a shared, protected or real customer/financial database.
func TestRealPostgresVersionedCityPolicyWriterAndConcurrency(t *testing.T) {
	db, ctx, schema, dsn := testfixture.OrderabilityFixture(t, "policy", 30*time.Second)
	db.SetMaxOpenConns(14)
	city := "policy-city-a02"
	if _, err := db.ExecContext(ctx, fmt.Sprintf("INSERT INTO %s.service_cities(id,active,timezone_name) VALUES ($1,true,'Asia/Aden')", schema), city); err != nil {
		t.Fatal(err)
	}
	owner, err := NewPostgresPolicySource(db, schema)
	if err != nil {
		t.Fatal(err)
	}
	if empty, readErr := owner.ReadCityPolicy(ctx, city); readErr != nil || empty != (CityPolicy{CityID: city}) {
		t.Fatalf("missing initial policy must expose verified absence only: %+v %v", empty, readErr)
	}
	if empty, e := owner.ReadCityDeliveryPolicy(ctx, city); e != nil || empty.CityID != city || empty.Version != 0 || empty.RadiusMetres != 0 || !empty.UpdatedAt.IsZero() {
		t.Fatalf("missing radius not explicitly unconfigured: %+v %v", empty, e)
	}
	firstCity := "policy-initial-a02"
	if _, err = db.ExecContext(ctx, "INSERT INTO "+schema+".service_cities(id,active,timezone_name) VALUES ($1,true,'Asia/Aden')", firstCity); err != nil {
		t.Fatal(err)
	}
	initialBands, validInitial := DecodeDistanceBands([]byte(`[{"upToMeters":null,"ratePerKmMinor":100}]`))
	if !validInitial {
		t.Fatal("invalid fixture")
	}
	t.Run("CanonicalPolicyNamespace", func(t *testing.T) {
		const probeCity = "policy-namespace-a02"
		const actor = "operator-namespace-a02"
		const reason = "Synthetic owner namespace proof"
		if _, err := db.ExecContext(ctx, "INSERT INTO "+schema+".service_cities(id,active,timezone_name) VALUES ($1,true,'Asia/Aden')", probeCity); err != nil {
			t.Fatal(err)
		}
		initial := CityPolicyChange{CityID: probeCity, OperationID: "namespace-city-initial", MaxPauseSeconds: 1800, MaxPreparationMinutes: 60, Reason: reason}
		if p, replay, err := owner.ApplyCityPolicy(ctx, actor, initial); err != nil || replay || p.Version != 1 {
			t.Fatalf("clean operational seed: %+v %v %v", p, replay, err)
		}
		if p, replay, err := owner.ApplyCityDeliveryPolicy(ctx, actor, probeCity, "namespace-delivery-initial", 0, 30000, initialBands, reason); err != nil || replay || p.Version != 1 {
			t.Fatalf("clean delivery seed: %+v %v %v", p, replay, err)
		}
		registration := StoreRegistrationPolicyChange{CityID: probeCity, Relation: "DIRECT", OperationID: "namespace-registration-initial", Enabled: true, TermsVersion: "namespace-terms-v1", TermsText: "Synthetic terms", Reason: reason}
		if p, err := owner.ApplyRegistrationPolicy(ctx, actor, registration); err != nil || p.Replay || p.Policy.Version != 1 {
			t.Fatalf("clean registration seed: %+v %v", p, err)
		}
		if p, replay, err := owner.ApplyCityFulfillmentPolicy(ctx, actor, probeCity, "DIRECT", "namespace-fulfillment-initial", 0, []string{"CUSTOMER_PICKUP"}, reason); err != nil || replay || p.Version != 1 {
			t.Fatalf("clean fulfillment seed: %+v %v %v", p, replay, err)
		}
		probe, err := sql.Open("postgres", dsn)
		if err != nil {
			t.Fatal(err)
		}
		defer probe.Close()
		probe.SetMaxOpenConns(1)
		probe.SetMaxIdleConns(1)
		var database, role string
		if err = probe.QueryRowContext(ctx, "SELECT current_database(),current_user").Scan(&database, &role); err != nil || database != testfixture.OrderabilityDatabase || role != testfixture.OrderabilityRole {
			t.Fatalf("wrong disposable owner: %v", err)
		}
		if _, err = probe.ExecContext(ctx, "CREATE TEMP TABLE policy_namespace_probe(id integer)"); err != nil {
			t.Fatal(err)
		}
		var temp bool
		if err = probe.QueryRowContext(ctx, "SELECT pg_catalog.pg_my_temp_schema()<>0").Scan(&temp); err != nil || !temp {
			t.Fatalf("temporary namespace fixture: %v %v", temp, err)
		}
		dirty, err := NewPostgresPolicySource(probe, schema)
		if err != nil {
			t.Fatal(err)
		}
		if _, err = dirty.ReadCityPolicy(ctx, probeCity); !errors.Is(err, storeaccess.ErrPolicyUnavailable) {
			t.Errorf("temporary namespace admitted operational current read: %v", err)
		}
		if _, err = dirty.ReadCityPolicyHistory(ctx, probeCity, 20, 0); !errors.Is(err, storeaccess.ErrPolicyUnavailable) {
			t.Errorf("temporary namespace admitted operational history: %v", err)
		}
		if _, err = dirty.ReadCityDeliveryPolicy(ctx, probeCity); !errors.Is(err, storeaccess.ErrPolicyUnavailable) {
			t.Errorf("temporary namespace admitted delivery current read: %v", err)
		}
		hash, err := policyCommandHash(actor, initial)
		if err != nil {
			t.Fatal(err)
		}
		if p, found, err := dirty.committedCityPolicy(ctx, actor, initial, hash); err == nil || found || p != (CityPolicy{}) {
			t.Errorf("temporary namespace admitted operational recovery: %+v %v %v", p, found, err)
		}
		changed := initial
		changed.ExpectedVersion, changed.OperationID, changed.MaxPauseSeconds = 1, "namespace-city-change", 900
		if p, replay, err := dirty.ApplyCityPolicy(ctx, actor, changed); !errors.Is(err, storeaccess.ErrPolicyUnavailable) || replay || p != (CityPolicy{}) {
			t.Errorf("temporary namespace admitted operational write: %+v %v %v", p, replay, err)
		}
		if p, replay, err := dirty.ApplyCityDeliveryPolicy(ctx, actor, probeCity, "namespace-delivery-change", 1, 20000, initialBands, reason); !errors.Is(err, storeaccess.ErrPolicyUnavailable) || replay || p.Version != 0 {
			t.Errorf("temporary namespace admitted delivery write: %+v %v %v", p, replay, err)
		}
		if _, err = dirty.ReadRegistrationPolicy(ctx, probeCity, "DIRECT"); !errors.Is(err, storeaccess.ErrStoreOwnerUnavailable) {
			t.Errorf("temporary namespace admitted registration current read: %v", err)
		}
		if _, err = dirty.ReadRegistrationPolicyHistory(ctx, probeCity, "DIRECT", 20, 0); !errors.Is(err, storeaccess.ErrStoreOwnerUnavailable) {
			t.Errorf("temporary namespace admitted registration history: %v", err)
		}
		registration.ExpectedVersion, registration.OperationID, registration.Enabled = 1, "namespace-registration-change", false
		if _, err = dirty.ApplyRegistrationPolicy(ctx, actor, registration); !errors.Is(err, storeaccess.ErrStoreOwnerUnavailable) {
			t.Errorf("temporary namespace admitted registration write: %v", err)
		}
		if _, err = dirty.ReadCityFulfillmentPolicy(ctx, probeCity, "DIRECT"); !errors.Is(err, storeaccess.ErrPolicyUnavailable) {
			t.Errorf("temporary namespace admitted fulfillment current read: %v", err)
		}
		if _, _, err = dirty.ApplyCityFulfillmentPolicy(ctx, actor, probeCity, "DIRECT", "namespace-fulfillment-change", 1, []string{}, reason); !errors.Is(err, storeaccess.ErrPolicyUnavailable) {
			t.Errorf("temporary namespace admitted fulfillment write: %v", err)
		}
		for _, table := range []string{"store_operational_limits", "store_operational_limits_audit", "store_operational_policy_commands", "service_city_delivery_policies", "service_city_delivery_policy_commands", "store_registration_policies", "store_registration_policy_commands", "city_fulfillment_policy_versions"} {
			var count int
			if err := db.QueryRowContext(ctx, "SELECT count(*) FROM "+schema+"."+table+" WHERE city_id=$1", probeCity).Scan(&count); err != nil || count != 1 {
				t.Errorf("unexpected durable %s rows=%d err=%v", table, count, err)
			}
		}
		if p, err := owner.ReadCityPolicy(ctx, probeCity); err != nil || p.Version != 1 || p.MaxPauseSeconds != 1800 {
			t.Errorf("rejected command changed operational truth: %+v %v", p, err)
		}
		if p, err := owner.ReadCityDeliveryPolicy(ctx, probeCity); err != nil || p.Version != 1 || p.RadiusMetres != 30000 {
			t.Errorf("rejected command changed delivery truth: %+v %v", p, err)
		}
		if p, err := owner.ReadRegistrationPolicy(ctx, probeCity, "DIRECT"); err != nil || p.Version != 1 || !p.Enabled {
			t.Errorf("rejected command changed registration truth: %+v %v", p, err)
		}
		if p, err := owner.ReadRegistrationPolicyHistory(ctx, probeCity, "DIRECT", 20, 0); err != nil || len(p.Entries) != 1 || p.Entries[0].Version != 1 {
			t.Errorf("registration history not retained: %+v %v", p, err)
		}
		if p, err := owner.ReadCityFulfillmentPolicy(ctx, probeCity, "DIRECT"); err != nil || p.Version != 1 || len(p.AllowedModes) != 1 || p.AllowedModes[0] != "CUSTOMER_PICKUP" {
			t.Errorf("rejected command changed fulfillment truth: %+v %v", p, err)
		}
	})

	t.Run("ExactActorAdmissionAndDurableReadback", func(t *testing.T) {
		const actorCity = "policy-actor-a02"
		if _, err := db.ExecContext(ctx, "INSERT INTO "+schema+".service_cities(id,active,timezone_name) VALUES ($1,true,'Asia/Aden')", actorCity); err != nil {
			t.Fatal(err)
		}
		change := CityPolicyChange{CityID: actorCity, OperationID: "actor-policy-001", Reason: "Synthetic actor admission"}
		for _, actor := range []string{"operator\u0001", "operator\u0085actor", strings.Repeat("ش", 65)} {
			if _, _, err := owner.ApplyCityPolicy(ctx, actor, change); !errors.Is(err, storeaccess.ErrInvalidChange) {
				t.Errorf("inadmissible operational actor bytes=%d: %v", len(actor), err)
			}
			if _, _, err := owner.ApplyCityDeliveryPolicy(ctx, actor, actorCity, "actor-delivery-001", 0, 100, initialBands, "Synthetic actor admission"); !errors.Is(err, storeaccess.ErrInvalidChange) {
				t.Errorf("inadmissible delivery actor bytes=%d: %v", len(actor), err)
			}
		}
		for _, table := range []string{"store_operational_limits", "store_operational_limits_audit", "store_operational_policy_commands", "service_city_delivery_policies", "service_city_delivery_policy_commands"} {
			var count int
			if err := db.QueryRowContext(ctx, "SELECT count(*) FROM "+schema+"."+table+" WHERE city_id=$1", actorCity).Scan(&count); err != nil || count != 0 {
				t.Errorf("rejected actor left %s rows=%d err=%v", table, count, err)
			}
		}
		if t.Failed() {
			return
		}
		actor := strings.Repeat("ش", 64)
		p, replay, err := owner.ApplyCityPolicy(ctx, actor, change)
		if err != nil || replay || p.Version != 1 || p.ChangedByActor != actor {
			t.Fatalf("valid operational actor: %+v %v %v", p, replay, err)
		}
		d, replay, err := owner.ApplyCityDeliveryPolicy(ctx, actor, actorCity, "actor-delivery-001", 0, 100, initialBands, "Synthetic actor admission")
		if err != nil || replay || d.Version != 1 {
			t.Fatalf("valid delivery actor: %+v %v %v", d, replay, err)
		}
		for _, table := range []string{"store_operational_policy_commands", "service_city_delivery_policy_commands"} {
			var stored string
			if err := db.QueryRowContext(ctx, "SELECT acting_actor_id FROM "+schema+"."+table+" WHERE city_id=$1", actorCity).Scan(&stored); err != nil || stored != actor {
				t.Errorf("exact actor readback in %s: bytes=%d err=%v", table, len(stored), err)
			}
		}
	})
	t.Run("FulfillmentPolicy", func(t *testing.T) {
		const relation = "DIRECT"
		const actor = "operator-a"
		const reason = "Synthetic reviewed modes"
		const operation = "fulfillment-001"
		read, e := owner.ReadCityFulfillmentPolicy(ctx, firstCity, relation)
		if e != nil || read.Version != 0 || read.AllowedModes == nil || len(read.AllowedModes) != 0 || read.UpdatedAt != nil || read.ChangedByActor != "" || read.Reason != "" {
			t.Fatalf("unconfigured policy: %+v %v", read, e)
		}
		initial, replay, e := owner.ApplyCityFulfillmentPolicy(ctx, actor, firstCity, relation, operation, 0, []string{}, reason)
		if e != nil || replay || initial.Version != 1 || initial.CityID != firstCity || initial.Relation != relation || initial.AllowedModes == nil || len(initial.AllowedModes) != 0 || initial.ChangedByActor != actor || initial.Reason != reason || initial.UpdatedAt == nil {
			t.Fatalf("explicit denial receipt: %+v %v %v", initial, replay, e)
		}
		next, replay, e := owner.ApplyCityFulfillmentPolicy(ctx, actor, firstCity, relation, "fulfillment-002", 1, []string{"CUSTOMER_PICKUP", "BTHWANI_CAPTAIN"}, reason)
		if e != nil || replay || next.Version != 2 || len(next.AllowedModes) != 2 || next.AllowedModes[0] != "BTHWANI_CAPTAIN" || next.AllowedModes[1] != "CUSTOMER_PICKUP" {
			t.Fatalf("canonical stored modes: %+v %v %v", next, replay, e)
		}
		old, replay, e := owner.ApplyCityFulfillmentPolicy(ctx, actor, firstCity, relation, operation, 0, []string{}, reason)
		if e != nil || !replay || old.Version != 1 || old.AllowedModes == nil || len(old.AllowedModes) != 0 || old.UpdatedAt == nil || !old.UpdatedAt.Equal(*initial.UpdatedAt) {
			t.Fatalf("historical receipt changed: %+v %v %v", old, replay, e)
		}
		for _, attempt := range []struct {
			actor, operation, reason string
			expected                 int64
			modes                    []string
			want                     error
		}{
			{"operator-b", operation, reason, 0, []string{}, storeaccess.ErrOperationConflict},
			{actor, operation, "Changed reason", 0, []string{}, storeaccess.ErrOperationConflict},
			{actor, operation, reason, 0, []string{"CUSTOMER_PICKUP"}, storeaccess.ErrOperationConflict},
			{actor, "fulfillment-stale", reason, 1, []string{}, storeaccess.ErrPolicyVersionConflict},
			{actor, "fulfillment-invalid", reason, 2, []string{"CUSTOMER_PICKUP", "CUSTOMER_PICKUP"}, storeaccess.ErrInvalidChange},
			{actor, "fulfillment-invalid", reason, 2, []string{"UNKNOWN"}, storeaccess.ErrInvalidChange},
			{"operator\u0001", "fulfillment-invalid", reason, 2, []string{}, storeaccess.ErrInvalidChange},
		} {
			if _, _, err := owner.ApplyCityFulfillmentPolicy(ctx, attempt.actor, firstCity, relation, attempt.operation, attempt.expected, attempt.modes, attempt.reason); !errors.Is(err, attempt.want) {
				t.Errorf("rejected command outcome: got %v want %v", err, attempt.want)
			}
		}
		race := make(chan error, 2)
		for _, key := range []string{"fulfillment-race-a", "fulfillment-race-b"} {
			go func(key string) {
				_, _, err := owner.ApplyCityFulfillmentPolicy(ctx, actor, firstCity, relation, key, 2, []string{"PARTNER_CAPTAIN"}, reason)
				race <- err
			}(key)
		}
		a, b := <-race, <-race
		if !((a == nil && errors.Is(b, storeaccess.ErrPolicyVersionConflict)) || (b == nil && errors.Is(a, storeaccess.ErrPolicyVersionConflict))) {
			t.Fatalf("competing writes: %v %v", a, b)
		}
		independent, err := sql.Open("postgres", dsn)
		if err != nil {
			t.Fatal(err)
		}
		defer independent.Close()
		live, err := NewPostgresPolicySource(independent, schema)
		if err != nil {
			t.Fatal(err)
		}
		latest, e := live.ReadCityFulfillmentPolicy(ctx, firstCity, relation)
		if e != nil || latest.Version != 3 || len(latest.AllowedModes) != 1 || latest.AllowedModes[0] != "PARTNER_CAPTAIN" || latest.ChangedByActor != actor || latest.Reason != reason || latest.UpdatedAt == nil {
			t.Fatalf("independent durable readback: %+v %v", latest, e)
		}
		other, e := live.ReadCityFulfillmentPolicy(ctx, firstCity, "MARKETPLACE")
		if e != nil || other.Version != 0 || len(other.AllowedModes) != 0 {
			t.Fatalf("relation isolation: %+v %v", other, e)
		}
		var count int
		if e := independent.QueryRowContext(ctx, "SELECT count(*) FROM "+schema+".city_fulfillment_policy_versions WHERE city_id=$1", firstCity).Scan(&count); e != nil || count != 3 {
			t.Fatalf("durable count=%d err=%v", count, e)
		}
		if _, e := independent.ExecContext(ctx, "UPDATE "+schema+".city_fulfillment_policy_versions SET reason='forged' WHERE city_id=$1", firstCity); e == nil {
			t.Fatal("immutable fulfillment policy changed")
		}
		t.Log("REAL_FULFILLMENT_POLICY_PASS versions=3 replay=true concurrent_conflict=true relation_isolation=true immutable=true")
	})
	initial, initialReplay, e := owner.ApplyCityDeliveryPolicy(ctx, "operator-a", firstCity, "initial-command-001", 0, 30000, initialBands, "Synthetic initial policy")
	if e != nil || initialReplay || initial.Version != 1 {
		t.Fatalf("initial write %+v %v %v", initial, initialReplay, e)
	}
	if _, _, e = owner.ApplyCityDeliveryPolicy(ctx, "operator-a", firstCity, "initial-command-002", 0, 30000, initialBands, "Synthetic initial policy"); !errors.Is(e, storeaccess.ErrPolicyVersionConflict) {
		t.Fatalf("second initialization %v", e)
	}
	if _, replayed, e := owner.ApplyCityDeliveryPolicy(ctx, "operator-a", firstCity, "initial-command-001", 0, 30000, initialBands, "Synthetic initial policy"); e != nil || !replayed {
		t.Fatalf("initial replay %v %v", replayed, e)
	}
	if latest, e := owner.ReadCityDeliveryPolicy(ctx, firstCity); e != nil || latest.Version != 1 || latest.RadiusMetres != 30000 {
		t.Fatalf("initial readback %+v %v", latest, e)
	}
	t.Log("REAL_INITIAL_DELIVERY_POLICY_PASS version=1")
	// Only this freshly bootstrapped synthetic schema receives fixture facts.
	if _, err = db.ExecContext(ctx, fmt.Sprintf("INSERT INTO %s.service_city_delivery_policies(city_id,version,radius_metres) VALUES ($1,1,30000)", schema), city); err != nil {
		t.Fatal(err)
	}
	radius, err := owner.ReadCityDeliveryPolicy(ctx, city)
	if err != nil || radius.CityID != city || radius.Version != 1 || radius.RadiusMetres != 30000 {
		t.Fatalf("unexpected effective radius: %+v %v", radius, err)
	}
	if _, err = owner.ReadCityDeliveryPolicy(ctx, "unknown-city"); !errors.Is(err, storeaccess.ErrPolicyUnavailable) {
		t.Fatalf("foreign city radius was exposed: %v", err)
	}
	if _, err = db.ExecContext(ctx, fmt.Sprintf("UPDATE %s.service_city_delivery_policies SET radius_metres=18000,version=2 WHERE city_id=$1", schema), city); err != nil {
		t.Fatal(err)
	}
	radius, err = owner.ReadCityDeliveryPolicy(ctx, city)
	if err != nil || radius.Version != 2 || radius.RadiusMetres != 18000 || radius.DistanceBands != nil {
		t.Fatalf("stale radius or invented bands: %+v %v", radius, err)
	}
	if _, err = db.ExecContext(ctx, fmt.Sprintf("UPDATE %s.service_city_delivery_policies SET version=3,distance_bands=$1::jsonb WHERE city_id=$2", schema), `[{"upToMeters":2000,"ratePerKmMinor":300},{"upToMeters":null,"ratePerKmMinor":200}]`, city); err != nil {
		t.Fatal(err)
	}
	radius, err = owner.ReadCityDeliveryPolicy(ctx, city)
	if err != nil || radius.Version != 3 || len(radius.DistanceBands) != 2 || radius.DistanceBands[1].RatePerKmMinor != 200 || radius.DistanceBands[1].UpToMeters != nil {
		t.Fatalf("owner tariff readback: %+v %v", radius, err)
	}
	if _, err = db.ExecContext(ctx, fmt.Sprintf("UPDATE %s.service_city_delivery_policies SET version=4,distance_bands=$1::jsonb WHERE city_id=$2", schema), `[{"upToMeters":null,"ratePerKmMinor":0}]`, city); err != nil {
		t.Fatal(err)
	}
	if _, err = owner.ReadCityDeliveryPolicy(ctx, city); !errors.Is(err, storeaccess.ErrPolicyUnavailable) {
		t.Fatalf("malformed stored tariff was accepted: %v", err)
	}
	// Use the actual new writer in the already-isolated fixture, including replay
	// after later versions, conflicting key/actor, competing writes and durability.
	bands, valid := DecodeDistanceBands([]byte(`[{"upToMeters":null,"ratePerKmMinor":100}]`))
	if !valid {
		t.Fatal("invalid test bands")
	}
	deliveryWrite := func(actor, key string, version, radius int64) (CityDeliveryPolicy, bool, error) {
		return owner.ApplyCityDeliveryPolicy(ctx, actor, city, key, version, radius, bands, "Reviewed synthetic delivery")
	}
	delivery, replay, err := deliveryWrite("operator-a", "delivery-policy-005", 4, 18000)
	if err != nil || replay || delivery.Version != 5 {
		t.Fatalf("delivery write %+v %v %v", delivery, replay, err)
	}
	if _, _, err = deliveryWrite("operator-b", "delivery-policy-005", 4, 18000); !errors.Is(err, storeaccess.ErrOperationConflict) {
		t.Fatalf("cross actor replay: %v", err)
	}
	if _, _, err = deliveryWrite("operator-a", "delivery-policy-005", 4, 18001); !errors.Is(err, storeaccess.ErrOperationConflict) {
		t.Fatalf("changed replay: %v", err)
	}
	if _, _, err = deliveryWrite("operator-a", "delivery-policy-stale", 4, 19000); !errors.Is(err, storeaccess.ErrPolicyVersionConflict) {
		t.Fatalf("stale write: %v", err)
	}
	var deliveryWG sync.WaitGroup
	deliveryResults := make(chan error, 2)
	for _, key := range []string{"delivery-policy-race-a", "delivery-policy-race-b"} {
		deliveryWG.Add(1)
		go func(key string) {
			defer deliveryWG.Done()
			_, _, e := deliveryWrite("operator-a", key, 5, 19000)
			deliveryResults <- e
		}(key)
	}
	deliveryWG.Wait()
	close(deliveryResults)
	deliverySuccess, deliveryConflict := 0, 0
	for e := range deliveryResults {
		if e == nil {
			deliverySuccess++
		} else if errors.Is(e, storeaccess.ErrPolicyVersionConflict) {
			deliveryConflict++
		} else {
			t.Fatal(e)
		}
	}
	if deliverySuccess != 1 || deliveryConflict != 1 {
		t.Fatalf("delivery race: %d %d", deliverySuccess, deliveryConflict)
	}
	delivery, replay, err = deliveryWrite("operator-a", "delivery-policy-005", 4, 18000)
	if err != nil || !replay || delivery.Version != 5 || delivery.RadiusMetres != 18000 {
		t.Fatalf("historical delivery replay %+v %v %v", delivery, replay, err)
	}
	liveDelivery, err := owner.ReadCityDeliveryPolicy(ctx, city)
	if err != nil || liveDelivery.Version != 6 || liveDelivery.RadiusMetres != 19000 {
		t.Fatalf("delivery readback %+v %v", liveDelivery, err)
	}
	var deliveryCommands int
	if err = db.QueryRowContext(ctx, "SELECT count(*) FROM "+schema+".service_city_delivery_policy_commands WHERE city_id=$1", city).Scan(&deliveryCommands); err != nil || deliveryCommands != 2 {
		t.Fatalf("delivery commands %d %v", deliveryCommands, err)
	}
	if _, err = db.ExecContext(ctx, "DELETE FROM "+schema+".service_city_delivery_policy_commands WHERE city_id=$1", city); err == nil {
		t.Fatal("mutable delivery history")
	}
	t.Log("REAL_DSH_DELIVERY_POLICY_WRITER_PASS version=6 immutable_commands=2 concurrent_conflict=true")
	base := CityPolicyChange{CityID: city, OperationID: "policy-create-a02", ExpectedVersion: 0, MaxPauseSeconds: 1800, MaxPreparationMinutes: 80, Reason: "Explicit initial city limits"}
	created, replay, err := owner.ApplyCityPolicy(ctx, "operator-a", base)
	if err != nil || replay || created.Version != 1 || created.MaxPauseSeconds != 1800 {
		t.Fatalf("initial policy creation failed: %+v replay=%v err=%v", created, replay, err)
	}
	old, replay, err := owner.ApplyCityPolicy(ctx, "operator-a", base)
	if err != nil || !replay || old.Version != 1 || old.MaxPauseSeconds != 1800 {
		t.Fatalf("initial idempotent replay incorrect: %+v replay=%v err=%v", old, replay, err)
	}
	different := base
	different.MaxPauseSeconds = 900
	if _, _, err = owner.ApplyCityPolicy(ctx, "operator-a", different); !errors.Is(err, storeaccess.ErrOperationConflict) {
		t.Fatalf("same key mutated requested values: %v", err)
	}
	if _, _, err = owner.ApplyCityPolicy(ctx, "operator-b", base); !errors.Is(err, storeaccess.ErrOperationConflict) {
		t.Fatalf("different Operator reused another actor's key: %v", err)
	}
	stale := base
	stale.OperationID = "policy-stale-a02"
	if _, _, err = owner.ApplyCityPolicy(ctx, "operator-a", stale); !errors.Is(err, storeaccess.ErrPolicyVersionConflict) {
		t.Fatalf("stale expectedVersion accepted: %v", err)
	}
	change := base
	change.OperationID = "policy-update-a02"
	change.ExpectedVersion = 1
	change.MaxPauseSeconds = 900
	change.MaxPreparationMinutes = 40
	updated, replay, err := owner.ApplyCityPolicy(ctx, "operator-a", change)
	if err != nil || replay || updated.Version != 2 || updated.MaxPauseSeconds != 900 {
		t.Fatalf("policy update failed: %+v replay=%v err=%v", updated, replay, err)
	}
	const attempts = 16
	results := make(chan error, attempts)
	var wg sync.WaitGroup
	concurrent := change
	concurrent.OperationID = "policy-concurrent-a02"
	concurrent.ExpectedVersion = 2
	concurrent.MaxPauseSeconds = 600
	for i := 0; i < attempts; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			p, _, e := owner.ApplyCityPolicy(ctx, "operator-a", concurrent)
			if e != nil || p.Version != 3 || p.MaxPauseSeconds != 600 {
				results <- fmt.Errorf("concurrent identical operation %+v err=%v", p, e)
			} else {
				results <- nil
			}
		}()
	}
	wg.Wait()
	close(results)
	for e := range results {
		if e != nil {
			t.Fatal(e)
		}
	}
	// Historical replay stays the committed version even after a later write.
	history, replay, err := owner.ApplyCityPolicy(ctx, "operator-a", base)
	if err != nil || !replay || history.Version != 1 || history.MaxPauseSeconds != 1800 {
		t.Fatalf("immutable historical replay changed: %+v replay=%v err=%v", history, replay, err)
	}
	// Two distinct changes against the SAME expected version must never both
	// commit. City-row locking is the durable arbiter, not request ordering.
	raceA := concurrent
	raceA.OperationID, raceA.ExpectedVersion = "policy-race-a02-a", 3
	raceA.MaxPauseSeconds, raceA.MaxPreparationMinutes = 400, 30
	raceB := concurrent
	raceB.OperationID, raceB.ExpectedVersion = "policy-race-a02-b", 3
	raceB.MaxPauseSeconds, raceB.MaxPreparationMinutes = 500, 35
	raceResults := make(chan error, 2)
	var raceWG sync.WaitGroup
	for _, command := range []CityPolicyChange{raceA, raceB} {
		raceWG.Add(1)
		go func(c CityPolicyChange) {
			defer raceWG.Done()
			_, _, e := owner.ApplyCityPolicy(ctx, "operator-a", c)
			raceResults <- e
		}(command)
	}
	raceWG.Wait()
	close(raceResults)
	successes, conflicts := 0, 0
	for e := range raceResults {
		switch {
		case e == nil:
			successes++
		case errors.Is(e, storeaccess.ErrPolicyVersionConflict):
			conflicts++
		default:
			t.Fatalf("unexpected competing policy write result: %v", e)
		}
	}
	if successes != 1 || conflicts != 1 {
		t.Fatalf("policy write race had unsafe outcomes: success=%d conflict=%d", successes, conflicts)
	}
	independent, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer independent.Close()
	live, err := NewPostgresPolicySource(independent, schema)
	if err != nil {
		t.Fatal(err)
	}
	readback, err := live.ReadCityPolicy(ctx, city)
	if err != nil || readback.Version != 4 || readback.ChangedByActor != "operator-a" ||
		!((readback.MaxPauseSeconds == 400 && readback.MaxPreparationMinutes == 30) ||
			(readback.MaxPauseSeconds == 500 && readback.MaxPreparationMinutes == 35)) {
		t.Fatalf("independent current policy mismatch: %+v err=%v", readback, err)
	}
	var audits, commands int
	if err = independent.QueryRowContext(ctx, "SELECT count(*) FROM "+schema+".store_operational_limits_audit WHERE city_id=$1", city).Scan(&audits); err != nil {
		t.Fatal(err)
	}
	if err = independent.QueryRowContext(ctx, "SELECT count(*) FROM "+schema+".store_operational_policy_commands WHERE city_id=$1", city).Scan(&commands); err != nil {
		t.Fatal(err)
	}
	if audits != 4 || commands != 4 {
		t.Fatalf("idempotent mutation duplicated permanent records: audits=%d commands=%d", audits, commands)
	}
	if _, err = independent.ExecContext(ctx, "UPDATE "+schema+".store_operational_policy_commands SET acting_actor_id='forged' WHERE city_id=$1", city); err == nil {
		t.Fatal("immutable idempotency command could be rewritten")
	}
	if _, err = independent.ExecContext(ctx, "DELETE FROM "+schema+".store_operational_limits_audit WHERE city_id=$1", city); err == nil {
		t.Fatal("immutable policy audit could be deleted")
	}
	if _, err = independent.ExecContext(ctx, "UPDATE "+schema+".service_cities SET active=false WHERE id=$1", city); err != nil {
		t.Fatal(err)
	}
	disabled := concurrent
	disabled.OperationID = "policy-disabled-a02"
	disabled.ExpectedVersion = 4
	if _, _, err = owner.ApplyCityPolicy(ctx, "operator-a", disabled); !errors.Is(err, storeaccess.ErrPolicyUnavailable) {
		t.Fatalf("inactive city accepted policy writes: %v", err)
	}
	if _, err = live.ReadCityPolicy(ctx, city); !errors.Is(err, storeaccess.ErrPolicyUnavailable) {
		t.Fatalf("inactive city exposed an active policy: %v", err)
	}
	t.Logf("REAL_CITY_POLICY_DSH_POSTGRES_PASS version=4 audits=%d commands=%d attempts=%d no_defaults=true immutable=true", audits, commands, attempts)
}
