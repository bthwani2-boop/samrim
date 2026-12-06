// Package ownerbootstrap owns isolated DSH database initialization and synthetic fixtures.
// It does not serve HTTP or grant authority over retained commercial data.
package ownerbootstrap

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"strings"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/ownerschema"
	"github.com/lib/pq"
)

// Fresh bootstrap and synthetic import are isolated developer-only operations. Do not accept a similarly
// named production/donor database even when it contains a dsh_test_* schema.
func regressionFixturePrincipal(database, role string) bool {
	return database == ownerschema.RegressionDatabase && role == ownerschema.RegressionOwnerRole
}

func isIsolatedTestOwner(db *sql.DB, schema string) bool {
	return db != nil && ownerschema.Isolated(schema) &&
		os.Getenv("BTHWANI_ISOLATED_TEST_MODE") == "true"
}

// Verify the actual non-elevated database owner before any bootstrap or
// destructive regression import. A historical name or a foreign role is not authority.
func requireFreshOwnerDatabase(ctx context.Context, tx *sql.Tx, regressionOnly bool) error {
	var database, role string
	var owned bool
	err := tx.QueryRowContext(ctx, `SELECT current_database(), current_user,
	  session_user=current_user AND d.datdba=r.oid AND r.rolcanlogin
	  AND NOT (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls)
	  AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m WHERE m.member=r.oid OR m.roleid=r.oid)
	  FROM pg_catalog.pg_roles r JOIN pg_catalog.pg_database d ON d.datname=current_database()
	  WHERE r.rolname=current_user`).Scan(&database, &role, &owned)
	if err != nil {
		return fmt.Errorf("DSH database identity unavailable: %w", err)
	}
	if !owned || !(regressionFixturePrincipal(database, role) ||
		(!regressionOnly && database == ownerschema.DevelopmentDatabase && role == ownerschema.DevelopmentOwnerRole)) {
		return errors.New("outside the isolated DSH owner database")
	}
	return nil
}

// The SQL owner advances the single public revision atomically with changes.
func advancePublicRevision(ctx context.Context, tx *sql.Tx, schema string) error {
	var revision int64
	return tx.QueryRowContext(ctx, "SELECT "+pq.QuoteIdentifier(schema)+".advance_public_revision()").Scan(&revision)
}

// ImportSynthetic is an explicit DSH-owner-only isolated verification operation.
// It has no public HTTP route, requires an opt-in dsh_test_* schema in the isolated database,
// and never claims a Merchant/Identity enrollment or signed WLT agreement.
func ImportSynthetic(ctx context.Context, db *sql.DB, schema string) error {
	if strings.HasPrefix(schema, "dsh_test_demo_") {
		return errors.New("regression import refuses dedicated demo schema")
	}
	if !isIsolatedTestOwner(db, schema) {
		return errors.New("synthetic import disabled outside isolated DSH test schema")
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	// Regression fixtures overwrite their own facts; the dedicated serving
	// database is persistent development data, not a regression fixture.
	if err := requireFreshOwnerDatabase(ctx, tx, true); err != nil {
		return fmt.Errorf("DSH synthetic import denied: %w", err)
	}
	queries := []string{
		"INSERT INTO " + pq.QuoteIdentifier(schema) + ".service_cities(id,active) VALUES ('sanaa',true),('aden',true) ON CONFLICT (id) DO UPDATE SET active=excluded.active",
		"INSERT INTO " + pq.QuoteIdentifier(schema) + ".verticals(id,active) VALUES ('grocery',true),('disabled-vertical',false) ON CONFLICT (id) DO UPDATE SET active=excluded.active",
	}
	for _, q := range queries {
		if _, err = tx.ExecContext(ctx, q); err != nil {
			return err
		}
	}
	// The public-only schema predates the availability migration. Once it is
	// installed, fill missing fixture timezones without replacing existing values.
	var hasCityTimezone bool
	if err = tx.QueryRowContext(ctx, `SELECT EXISTS (
		SELECT 1 FROM pg_catalog.pg_attribute
		WHERE attrelid=pg_catalog.to_regclass($1)
		  AND attname='timezone_name' AND NOT attisdropped
	)`, pq.QuoteIdentifier(schema)+".service_cities").Scan(&hasCityTimezone); err != nil {
		return err
	}
	if hasCityTimezone {
		if _, err = tx.ExecContext(ctx, `UPDATE `+pq.QuoteIdentifier(schema)+`.service_cities SET timezone_name='Asia/Aden'
			WHERE id IN ('sanaa','aden') AND timezone_name IS NULL`); err != nil {
			return err
		}
	}
	stores := []struct {
		id, owner, city, vertical, relation, name string
		published                                 bool
	}{
		{"market-sanaa", "owner-a", "sanaa", "grocery", "MARKETPLACE", "متجر أ", true},
		{"market-sanaa-paused", "owner-b", "sanaa", "grocery", "MARKETPLACE", "متجر ب", true},
		{"direct-sanaa", "owner-b", "sanaa", "grocery", "DIRECT", "متجر مباشر", true},
		{"draft-sanaa", "owner-a", "sanaa", "grocery", "MARKETPLACE", "مسودة خاصة", false},
		{"market-aden", "owner-b", "aden", "grocery", "MARKETPLACE", "متجر عدن", true},
		{"disabled-vertical-store", "owner-a", "sanaa", "disabled-vertical", "MARKETPLACE", "غير مسموح", true},
	}
	for _, s := range stores {
		_, err = tx.ExecContext(ctx, "INSERT INTO "+pq.QuoteIdentifier(schema)+".stores(id,owner_actor_id,city_id,vertical_id,relation,name,published) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(id) DO UPDATE SET owner_actor_id=excluded.owner_actor_id,city_id=excluded.city_id,vertical_id=excluded.vertical_id,relation=excluded.relation,published=excluded.published,updated_at=now()", s.id, s.owner, s.city, s.vertical, s.relation, s.name, s.published)
		if err != nil {
			return err
		}
	}
	for _, p := range []struct {
		id, name string
		active   bool
	}{{"p-flour", "دقيق", true}, {"p-water", "ماء", true}, {"p-draft", "غير منشور", true}, {"p-empty", "نفدت الكمية", true}} {
		_, err = tx.ExecContext(ctx, "INSERT INTO "+pq.QuoteIdentifier(schema)+".products(id,store_id,name,active) VALUES($1,'market-sanaa',$2,$3) ON CONFLICT(id) DO UPDATE SET name=excluded.name,active=excluded.active", p.id, p.name, p.active)
		if err != nil {
			return err
		}
		_, err = tx.ExecContext(ctx, "INSERT INTO "+pq.QuoteIdentifier(schema)+".variants(id,product_id,sellable,required_attributes_valid) VALUES($1,$2,true,true) ON CONFLICT(id) DO UPDATE SET sellable=true,required_attributes_valid=true", "v-"+p.id, p.id)
		if err != nil {
			return err
		}
	}
	for _, f := range []struct {
		id, product string
		price       int64
		stock       int
		pub         bool
	}{{"of-flour", "p-flour", 1200, 9, true}, {"of-water", "p-water", 150, 2, true}, {"of-draft", "p-draft", 999, 4, false}, {"of-empty", "p-empty", 300, 0, true}} {
		_, err = tx.ExecContext(ctx, "INSERT INTO "+pq.QuoteIdentifier(schema)+".offers(id,store_id,product_id,variant_id,published,available,price_yer,stock_units) VALUES($1,'market-sanaa',$2,$3,$4,true,$5,$6) ON CONFLICT(id) DO UPDATE SET published=excluded.published,price_yer=excluded.price_yer,stock_units=excluded.stock_units", f.id, f.product, "v-"+f.product, f.pub, f.price, f.stock)
		if err != nil {
			return err
		}
	}
	if err = advancePublicRevision(ctx, tx, schema); err != nil {
		return err
	}
	return tx.Commit()
}

// ImportSyntheticDemo extends the isolated seed entrypoint with a one-shot,
// disposable browsing fixture. Published flags are synthetic projection test
// facts only: they do not represent Identity enrollment or WLT agreements.
func ImportSyntheticDemo(ctx context.Context, db *sql.DB, schema string) error {
	if !isIsolatedTestOwner(db, schema) || !strings.HasPrefix(schema, "dsh_test_demo_") || len(schema) <= len("dsh_test_demo_") {
		return errors.New("demo import requires a dedicated isolated dsh_test_demo_* schema")
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err = requireFreshOwnerDatabase(ctx, tx, false); err != nil {
		return err
	}
	// Serialize fixture creation and prevent concurrent writes to its source facts.
	if _, err = tx.ExecContext(ctx, `LOCK TABLE `+pq.QuoteIdentifier(schema)+`.service_cities, `+pq.QuoteIdentifier(schema)+`.verticals, `+pq.QuoteIdentifier(schema)+`.stores, `+pq.QuoteIdentifier(schema)+`.products, `+pq.QuoteIdentifier(schema)+`.variants, `+pq.QuoteIdentifier(schema)+`.offers IN SHARE ROW EXCLUSIVE MODE`); err != nil {
		return err
	}
	var rev int64
	var nonempty bool
	if err = tx.QueryRowContext(ctx, `SELECT revision FROM `+pq.QuoteIdentifier(schema)+`.public_revision WHERE singleton FOR UPDATE`).Scan(&rev); err != nil {
		return err
	}
	if err = tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM `+pq.QuoteIdentifier(schema)+`.service_cities) OR EXISTS(SELECT 1 FROM `+pq.QuoteIdentifier(schema)+`.verticals) OR EXISTS(SELECT 1 FROM `+pq.QuoteIdentifier(schema)+`.stores) OR EXISTS(SELECT 1 FROM `+pq.QuoteIdentifier(schema)+`.products) OR EXISTS(SELECT 1 FROM `+pq.QuoteIdentifier(schema)+`.variants) OR EXISTS(SELECT 1 FROM `+pq.QuoteIdentifier(schema)+`.offers)`).Scan(&nonempty); err != nil {
		return err
	}
	if rev != 0 || nonempty {
		return errors.New("demo import requires an empty demo schema")
	}
	// One transaction, no upsert and no overwrite. Keep ordering unavailable.
	queries := []string{
		`INSERT INTO ` + pq.QuoteIdentifier(schema) + `.service_cities(id,active,timezone_name) VALUES ('sanaa',true,'Asia/Aden'),('aden',true,'Asia/Aden')`,
		`INSERT INTO ` + pq.QuoteIdentifier(schema) + `.verticals(id,active) VALUES ('grocery',true),('restaurant',true),('pharmacy',true)`,
		`INSERT INTO ` + pq.QuoteIdentifier(schema) + `.stores(id,owner_actor_id,city_id,vertical_id,relation,name,published)
		 SELECT 'demo-store-'||lpad(n::text,2,'0'), 'synthetic-demo-merchant-'||lpad(n::text,2,'0'),
		 CASE WHEN n BETWEEN 26 AND 28 THEN 'aden' ELSE 'sanaa' END,
		 CASE n%3 WHEN 1 THEN 'grocery' WHEN 2 THEN 'restaurant' ELSE 'pharmacy' END,
		 CASE WHEN n=29 THEN 'DIRECT' ELSE 'MARKETPLACE' END,
		 CASE n%3 WHEN 1 THEN 'متجر مقاضي تجريبي ' WHEN 2 THEN 'مطعم تجريبي ' ELSE 'صيدلية تجريبية ' END || lpad(n::text,2,'0'), n<>30
		 FROM generate_series(1,30) n`,
		`INSERT INTO ` + pq.QuoteIdentifier(schema) + `.products(id,store_id,name,active)
		 SELECT s.id||'-p-'||lpad(p::text,2,'0'),s.id,
		 CASE s.vertical_id WHEN 'grocery' THEN (ARRAY['دقيق','أرز','ماء','سكر','زيت'])[1+(p-1)%5]
		 WHEN 'restaurant' THEN (ARRAY['وجبة','ساندويتش','عصير','سلطة','حلوى'])[1+(p-1)%5]
		 ELSE (ARRAY['ضمادات','صابون','معجون أسنان','مناديل','شاش'])[1+(p-1)%5] END || ' ' || lpad(p::text,2,'0'), true
		 FROM ` + pq.QuoteIdentifier(schema) + `.stores s CROSS JOIN LATERAL generate_series(1,CASE WHEN s.id='demo-store-01' THEN 25 WHEN s.id BETWEEN 'demo-store-02' AND 'demo-store-12' THEN 17 ELSE 16 END) p`,
		`INSERT INTO ` + pq.QuoteIdentifier(schema) + `.variants(id,product_id,sellable,required_attributes_valid)
		 SELECT id||'-v',id,true,true FROM ` + pq.QuoteIdentifier(schema) + `.products`,
		`INSERT INTO ` + pq.QuoteIdentifier(schema) + `.offers(id,store_id,product_id,variant_id,published,available,price_yer,stock_units)
		 SELECT p.id||'-o',p.store_id,p.id,v.id,
		 right(p.id,2)<>'02',true,100+50*right(p.id,2)::integer,
		 CASE WHEN right(p.id,2)='03' THEN 0 ELSE 10+right(p.id,2)::integer END
		 FROM ` + pq.QuoteIdentifier(schema) + `.products p JOIN ` + pq.QuoteIdentifier(schema) + `.variants v ON v.product_id=p.id`,
	}
	for _, query := range queries {
		if _, err = tx.ExecContext(ctx, query); err != nil {
			return err
		}
	}
	if err = advancePublicRevision(ctx, tx, schema); err != nil {
		return err
	}
	return tx.Commit()
}
