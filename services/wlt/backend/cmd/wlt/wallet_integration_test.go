package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/lib/pq"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/bthwani2-boop/samrim/services/wlt/backend/internal/wallet"
)

func TestFreshWalletRuntimeAdmission(t *testing.T) {
	want := os.Getenv("WLT_FRESH_RUNTIME_PROOF")
	if os.Getenv("BTHWANI_ISOLATED_TEST_MODE") != "true" || want == "" {
		t.Skip("NOT_RUN: requires the disposable fresh PostgreSQL owner stage")
	}
	if want != "admit" && want != "deny" {
		t.Fatal("invalid fresh runtime proof expectation")
	}
	password := requireWalletFixture(t)
	db := openTestDB(t, walletFixtureDSN("bthwani_wlt_runtime", "bthwani_wlt_dev", password))
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	if err := db.PingContext(ctx); err != nil {
		t.Fatalf("runtime connection unavailable: %v", err)
	}
	if err := wallet.VerifyRuntimeAdmission(ctx, db); (err == nil) != (want == "admit") {
		t.Fatalf("runtime admission: want %s, got %v", want, err)
	}
	// Exercise the standalone native verification through the very same startup
	// gate against the real disposable runtime principal. Occupy the configured
	// listener address to establish that verification never starts serving.
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	verification, stop := context.WithTimeout(t.Context(), 5*time.Second)
	defer stop()
	err = runDevelopment(verification, func(key string) string {
		return map[string]string{
			"BTHWANI_ISOLATED_TEST_MODE": "true",
			"WLT_DEV_LISTEN_ADDR":        listener.Addr().String(),
			"WLT_DATABASE_URL":           walletFixtureDSN("bthwani_wlt_runtime", "bthwani_wlt_dev", password),
			"WLT_IDENTITY_ORIGIN":        "http://127.0.0.1:3302",
			"WLT_DSH_ORIGIN":             "http://127.0.0.1:8080",
		}[key]
	}, true)
	if (err == nil) != (want == "admit") {
		t.Fatalf("standalone database admission: want %s, got %v", want, err)
	}
	if want == "admit" {
		t.Run("reject persistent ownership outside WLT schema", func(t *testing.T) {
			verifyRuntimeOwnershipDrift(t, ctx, db)
		})
	}
}

func TestWalletOwnerPostgresAndIdentity(t *testing.T) {
	if os.Getenv("BTHWANI_ISOLATED_TEST_MODE") != "true" || os.Getenv("WLT_OWNER_CI_TEST") != "true" {
		t.Skip("NOT_RUN: requires the disposable WLT PostgreSQL owner stage")
	}
	password := requireWalletFixture(t)
	const fixtureRoot = "/agent02"
	runtimeDSN := walletFixtureDSN("bthwani_wlt_runtime", "bthwani_wlt_dev", password)
	identityDSN := walletFixtureDSN("bthwani_identity_fixture", "bthwani_identity_dev", password)
	sandboxDSN := walletFixtureDSN("bthwani_wlt_sandbox", "bthwani_wlt_dev", password)
	wltRoot := filepath.Join(fixtureRoot, "services", "wlt", "database")
	owner := openTestDB(t, walletFixtureDSN("bthwani_wlt_owner", "bthwani_wlt_dev", password))
	reader := openTestDB(t, runtimeDSN)
	executor := openTestDB(t, runtimeDSN)
	identity := openTestDB(t, identityDSN)
	// Prove the actual non-elevated owner and role before baseline SQL.
	assertWalletFixturePrincipal(t, owner, "bthwani_wlt_dev", "bthwani_wlt_owner", "bthwani_wlt_owner")
	assertWalletFixturePrincipal(t, reader, "bthwani_wlt_dev", "bthwani_wlt_runtime", "bthwani_wlt_owner")
	assertWalletFixturePrincipal(t, identity, "bthwani_identity_dev", "bthwani_identity_fixture", "bthwani_identity_fixture")
	// The native owner runner permits 180s for this multi-stage integration test.
	// Reserve the final minute for cleanup and diagnostics; the cumulative 30s
	// budget expired during provider reconciliation after earlier stages passed.
	ctx, cancel := context.WithTimeout(t.Context(), 120*time.Second)
	defer cancel()
	apply := func(dir, name string) {
		t.Helper()
		source, err := os.ReadFile(filepath.Join(wltRoot, dir, name))
		if err != nil {
			t.Fatal(err)
		}
		executeFixture(t, ctx, owner, string(source))
	}
	// Read the complete canonical fixture directory in native filename order.
	entries, err := os.ReadDir(filepath.Join(wltRoot, "schema"))
	if err != nil || len(entries) < 2 || entries[0].Name() != "00_ledger.sql" {
		t.Fatal("incomplete WLT owner baseline", err)
	}
	validBaselineName := regexp.MustCompile(`^[0-9]{2}_[a-z0-9_]+\.sql$`)
	for i, entry := range entries {
		if !entry.Type().IsRegular() || !validBaselineName.MatchString(entry.Name()) {
			t.Fatalf("unexpected WLT baseline entry %q", entry.Name())
		}
		apply("schema", entry.Name())
		if i == 0 {
			if err := wallet.VerifyRuntimeAdmission(ctx, reader); err == nil {
				t.Fatal("current runtime accepted a ledger without runtime projections and commands")
			}
		}
	}
	if err := wallet.VerifyRuntimeAdmission(ctx, reader); err != nil {
		t.Fatal("complete fresh WLT baseline rejected", err)
	}
	t.Run("native constraint round trip preserves runtime admission", func(t *testing.T) {
		var definition string
		err := owner.QueryRowContext(ctx, `
			SELECT pg_get_constraintdef(oid, false) FROM pg_constraint
			WHERE conrelid='wlt.funding_intents'::regclass
			  AND conname='funding_intents_provider_reference_check'`).Scan(&definition)
		if err != nil {
			t.Fatal(err)
		}
		executeFixture(t, ctx, owner, `
			ALTER TABLE wlt.funding_intents
			DROP CONSTRAINT funding_intents_provider_reference_check,
			ADD CONSTRAINT funding_intents_provider_reference_check `+definition)
		if err := wallet.VerifyRuntimeAdmission(ctx, reader); err != nil {
			t.Fatal("native deparse and restore changed runtime admission", err)
		}
	})
	t.Run("deny settlement and compensation without owner evidence", func(t *testing.T) {
		var state string
		err := executor.QueryRowContext(ctx, `
			SELECT wlt.record_beneficiary_destination(
				'dest-proof-01','dest-proof-op','captain-proof','captain','synthetic',
				'ACCOUNT','test-0001','Fixture','VERIFIED','operator-proof','native fixture')`).Scan(&state)
		if err != nil || state != "RECORDED" {
			t.Fatalf("verify receiving destination fixture: state=%q err=%v", state, err)
		}
		commands := []string{
			`SELECT wlt.record_settlement_intake(
				'intake-proof-01','intake-proof-op','captain-proof','captain',NULL,100)`,
			`SELECT wlt.record_settlement_intake(
				'intake-proof-02','intake-proof-op-02','captain-proof','captain',NULL,100)`,
			`SELECT wlt.record_order_refund_compensation(
				'adjust-proof-01','order-proof-01','line-proof-01','customer-proof',
				100,100,'operator-proof','native fixture')`,
		}
		for _, command := range commands {
			for attempt := 1; attempt <= 2; attempt++ {
				err := executor.QueryRowContext(ctx, command).Scan(&state)
				var pgErr *pq.Error
				if !errors.As(err, &pgErr) || pgErr.Code != "55000" {
					t.Fatalf("attempt %d of %s must require owner evidence, got %v", attempt, command, err)
				}
			}
		}
		var persisted bool
		err = reader.QueryRowContext(ctx, `
			SELECT EXISTS (SELECT 1 FROM wlt.latest_settlement_intakes WHERE beneficiary_actor_id='captain-proof')
			    OR EXISTS (SELECT 1 FROM wlt.order_refund_compensation_readback WHERE order_id='order-proof-01')
			    OR EXISTS (SELECT 1 FROM wlt.customer_wallet_balances WHERE actor_id='customer-proof')`).Scan(&persisted)
		if err != nil || persisted {
			t.Fatalf("rejected commands left durable effects: persisted=%t err=%v", persisted, err)
		}
	})
	t.Run("commercial agreement proposals", func(t *testing.T) {
		verifyCommercialAgreementProposals(t, ctx, owner, reader, executor)
		verifyAgreementDecisions(t, ctx, owner, reader, executor)
	})
	// Prepare the canonical synthetic intent before an original journal write.
	// The HTTP runtime has no synthetic posting authority. Keep the exact
	// baseline posting across the optional sandbox installation.
	const post = `INSERT INTO wlt.wallet_funding_journal
		(funding_id,actor_id,beneficiary_role,provider_id,provider_reference,amount_yer,provider_fee_yer,currency)
		VALUES ($1,$2,'customer','synthetic',$3,$4,0,$5)`
	prepare := func(id, actor, reference string, amount int64) {
		t.Helper()
		executeFixture(t, ctx, owner, fundingIntentFixture, id, actor, "SYNTHETIC", "synthetic", reference, amount)
	}
	postPrepared := func(id, actor, reference string, amount int64) {
		t.Helper()
		executeFixture(t, ctx, owner, post, id, actor, reference, amount, "YER")
	}
	prepare("funding-0001", "wallet-one", "synthetic-a", 9007199254740993)
	postPrepared("funding-0001", "wallet-one", "synthetic-a", 9007199254740993)
	var baselineBalance string
	err = reader.QueryRowContext(ctx,
		"SELECT balance_yer::text FROM wlt.customer_wallet_balances WHERE actor_id = $1", "wallet-one").Scan(&baselineBalance)
	if err != nil || baselineBalance != "9007199254740993" {
		t.Fatalf("fresh Customer balance=%q err=%v", baselineBalance, err)
	}
	// Core journal integrity cannot depend on optional synthetic commands.
	t.Run("core journal admission independent of sandbox", func(t *testing.T) {
		verifyCoreJournalAdmission(t, ctx, owner, reader)
		verifyCoreFundingIntent(t, ctx, owner, reader)
	})
	apply("sandbox", "10_test_funding.sql")
	if err := wallet.VerifyRuntimeAdmission(ctx, reader); err != nil {
		t.Fatal("optional reversal command must not prevent core runtime admission", err)
	}
	apply("sandbox", "20_test_reversal.sql")
	verifyFinancialRoutineDefinitions(t, ctx, owner, reader, true)
	verifyFinancialNamespaceAdmission(t, ctx, owner, reader, openTestDB(t, sandboxDSN))
	if err := wallet.VerifyRuntimeAdmission(ctx, reader); err != nil {
		t.Fatal(err)
	}
	if err := wallet.VerifyRuntimeAdmission(ctx, owner); err == nil {
		t.Fatal("runtime accepted the migration identity")
	}
	t.Run("reject persistent ownership outside WLT schema", func(t *testing.T) {
		verifyRuntimeOwnershipDrift(t, ctx, reader)
	})
	for _, privilege := range []struct {
		name, grant, revoke string
	}{
		{"agreement review projection write",
			"GRANT UPDATE (review_state) ON wlt.latest_commercial_agreement_reviews TO bthwani_wlt_runtime",
			"REVOKE UPDATE (review_state) ON wlt.latest_commercial_agreement_reviews FROM bthwani_wlt_runtime"},
		{"private agreement decision read",
			"GRANT SELECT (decision) ON wlt.store_commercial_agreement_decisions TO bthwani_wlt_runtime",
			"REVOKE SELECT (decision) ON wlt.store_commercial_agreement_decisions FROM bthwani_wlt_runtime"},
		{"private agreement review state read",
			"GRANT SELECT ON wlt.commercial_agreement_review_states TO bthwani_wlt_runtime",
			"REVOKE SELECT ON wlt.commercial_agreement_review_states FROM bthwani_wlt_runtime"},
		{"agreement decision execution",
			"GRANT EXECUTE ON FUNCTION wlt.record_commercial_agreement_decision(text,bigint,text,text,text,text,text) TO bthwani_wlt_runtime WITH GRANT OPTION",
			"REVOKE GRANT OPTION FOR EXECUTE ON FUNCTION wlt.record_commercial_agreement_decision(text,bigint,text,text,text,text,text) FROM bthwani_wlt_runtime"},
		{"wallet availability write",
			"GRANT UPDATE (available_yer) ON wlt.customer_wallet_availability TO bthwani_wlt_runtime",
			"REVOKE UPDATE (available_yer) ON wlt.customer_wallet_availability FROM bthwani_wlt_runtime"},
		{"allocation projection write",
			"GRANT UPDATE (wallet_yer) ON wlt.customer_order_payment_readback TO bthwani_wlt_runtime",
			"REVOKE UPDATE (wallet_yer) ON wlt.customer_order_payment_readback FROM bthwani_wlt_runtime"},
		{"private reservation read",
			"GRANT SELECT (wallet_yer) ON wlt.order_payment_allocations TO bthwani_wlt_runtime",
			"REVOKE SELECT (wallet_yer) ON wlt.order_payment_allocations FROM bthwani_wlt_runtime"},
		{"reservation execution",
			"GRANT EXECUTE ON FUNCTION wlt.allocate_order_payment(text,text,text,text,text,bigint,bigint) TO bthwani_wlt_runtime",
			"REVOKE EXECUTE ON FUNCTION wlt.allocate_order_payment(text,text,text,text,text,bigint,bigint) FROM bthwani_wlt_runtime"},
		{"release execution",
			"GRANT EXECUTE ON FUNCTION wlt.release_order_payment(text,text,text,text) TO bthwani_wlt_runtime",
			"REVOKE EXECUTE ON FUNCTION wlt.release_order_payment(text,text,text,text) FROM bthwani_wlt_runtime"},
		{"private commercial proposal column read",
			"GRANT SELECT (commission_basis_points) ON wlt.store_commercial_agreement_proposals TO bthwani_wlt_runtime",
			"REVOKE SELECT (commission_basis_points) ON wlt.store_commercial_agreement_proposals FROM bthwani_wlt_runtime"},
		{"commercial proposal execution",
			"GRANT EXECUTE ON FUNCTION wlt.append_commercial_agreement_proposal(text,bigint,text,text,text,text,integer,bigint,integer,text[],timestamptz,text,text) TO bthwani_wlt_runtime WITH GRANT OPTION",
			"REVOKE GRANT OPTION FOR EXECUTE ON FUNCTION wlt.append_commercial_agreement_proposal(text,bigint,text,text,text,text,integer,bigint,integer,text[],timestamptz,text,text) FROM bthwani_wlt_runtime"},
		{"private journal column read",
			"GRANT SELECT (provider_reference) ON wlt.wallet_funding_journal TO bthwani_wlt_runtime",
			"REVOKE SELECT (provider_reference) ON wlt.wallet_funding_journal FROM bthwani_wlt_runtime"},
		{"funding history write",
			"GRANT INSERT (amount_yer) ON wlt.customer_funding_history TO bthwani_wlt_runtime",
			"REVOKE INSERT (amount_yer) ON wlt.customer_funding_history FROM bthwani_wlt_runtime"},
		{"WLT schema creation",
			"GRANT CREATE ON SCHEMA wlt TO bthwani_wlt_runtime",
			"REVOKE CREATE ON SCHEMA wlt FROM bthwani_wlt_runtime"},
		{"sandbox reversal execution",
			"GRANT EXECUTE ON FUNCTION wlt.reverse_sandbox_wallet_funding(text, text, text) TO bthwani_wlt_runtime",
			"REVOKE EXECUTE ON FUNCTION wlt.reverse_sandbox_wallet_funding(text, text, text) FROM bthwani_wlt_runtime"},
		{"public projection grant",
			"GRANT SELECT ON wlt.customer_wallet_balances TO PUBLIC",
			"REVOKE SELECT ON wlt.customer_wallet_balances FROM PUBLIC"},
		{"redundant projection column grant",
			"GRANT SELECT (actor_id) ON wlt.customer_wallet_balances TO bthwani_wlt_runtime",
			"REVOKE SELECT (actor_id) ON wlt.customer_wallet_balances FROM bthwani_wlt_runtime"},
		{"public schema grant",
			"GRANT USAGE ON SCHEMA wlt TO PUBLIC",
			"REVOKE USAGE ON SCHEMA wlt FROM PUBLIC"},
		{"public database grant",
			"GRANT CONNECT ON DATABASE bthwani_wlt_dev TO PUBLIC",
			"REVOKE CONNECT ON DATABASE bthwani_wlt_dev FROM PUBLIC"},
		{"extra database grant",
			"GRANT CONNECT ON DATABASE bthwani_wlt_dev TO bthwani_identity_fixture",
			"REVOKE CONNECT ON DATABASE bthwani_wlt_dev FROM bthwani_identity_fixture"},
		{"public default routine grant",
			"ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO PUBLIC",
			"ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC"},
		{"extra schema default grant",
			"ALTER DEFAULT PRIVILEGES IN SCHEMA wlt GRANT SELECT ON TABLES TO bthwani_identity_fixture",
			"ALTER DEFAULT PRIVILEGES IN SCHEMA wlt REVOKE SELECT ON TABLES FROM bthwani_identity_fixture"},
	} {
		t.Run(privilege.name, func(t *testing.T) {
			executeFixture(t, ctx, owner, privilege.grant)
			defer executeFixture(t, ctx, owner, privilege.revoke)
			if err := wallet.VerifyRuntimeAdmission(ctx, reader); err == nil {
				t.Fatal("runtime accepted excess privileges")
			}
		})
	}
	// Complete admission above proves the required grants. Enumerate the actual
	// native grant inventory so each newly admitted command is challenged.
	commandRows, err := owner.QueryContext(ctx, `SELECT p.oid::regprocedure::text
		FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
		WHERE n.nspname='wlt' AND pg_catalog.has_function_privilege('bthwani_wlt_runtime',p.oid,'EXECUTE')
		ORDER BY p.oid::regprocedure::text COLLATE "C"`)
	if err != nil {
		t.Fatal(err)
	}
	var signatures []string
	for commandRows.Next() {
		var signature string
		if err := commandRows.Scan(&signature); err != nil {
			commandRows.Close()
			t.Fatal(err)
		}
		signatures = append(signatures, signature)
	}
	if err := commandRows.Err(); err != nil {
		commandRows.Close()
		t.Fatal(err)
	}
	commandRows.Close()
	if len(signatures) == 0 {
		t.Fatal("empty admitted runtime command inventory")
	}
	for _, signature := range signatures {
		t.Run("required execute "+signature, func(t *testing.T) {
			withoutRuntimeExecute(t, ctx, owner, signature, func() {
				if err := wallet.VerifyRuntimeAdmission(ctx, reader); err == nil {
					t.Fatal("runtime admitted without required command execution")
				}

			})
			if err := wallet.VerifyRuntimeAdmission(ctx, reader); err != nil {
				t.Fatal("restored command grant rejected", err)
			}
		})
		for _, recipient := range []string{"PUBLIC", "bthwani_identity_fixture"} {
			t.Run("unexpected execute recipient "+recipient+" "+signature, func(t *testing.T) {
				executeFixture(t, ctx, owner, "GRANT EXECUTE ON FUNCTION "+signature+" TO "+recipient)
				defer executeFixture(t, ctx, owner, "REVOKE EXECUTE ON FUNCTION "+signature+" FROM "+recipient)
				if err := wallet.VerifyRuntimeAdmission(ctx, reader); err == nil {
					t.Error("runtime admitted a routine grant to an unauthorized recipient")
				}
				if recipient == "PUBLIC" {
					withoutRuntimeExecute(t, ctx, owner, signature, func() {
						if err := wallet.VerifyRuntimeAdmission(ctx, reader); err == nil {
							t.Error("runtime admitted a routine without its direct grant")
						}
					})
				}
			})
		}
	}
	if err := wallet.VerifyRuntimeAdmission(ctx, reader); err != nil {
		t.Fatal(err)
	}

	// A named-object allowlist must not silently admit a new view, command or
	// sequence. Use real PostgreSQL grants in this disposable test only.
	t.Run("complete runtime catalog admission", func(t *testing.T) {
		for _, object := range []struct {
			name, create, grant, revoke, drop string
		}{
			{"unexpected projection", "CREATE VIEW wlt.admission_test_projection AS SELECT 1 AS value",
				"GRANT SELECT ON wlt.admission_test_projection TO bthwani_wlt_runtime",
				"REVOKE SELECT ON wlt.admission_test_projection FROM bthwani_wlt_runtime",
				"DROP VIEW wlt.admission_test_projection"},
			{"unexpected column projection", "CREATE TABLE wlt.admission_test_private(value integer)",
				"GRANT SELECT (value) ON wlt.admission_test_private TO bthwani_wlt_runtime",
				"REVOKE SELECT (value) ON wlt.admission_test_private FROM bthwani_wlt_runtime",
				"DROP TABLE wlt.admission_test_private"},
			{"unexpected command", "CREATE FUNCTION wlt.admission_test_command() RETURNS integer LANGUAGE SQL AS 'SELECT 1'; REVOKE ALL ON FUNCTION wlt.admission_test_command() FROM PUBLIC",
				"GRANT EXECUTE ON FUNCTION wlt.admission_test_command() TO bthwani_wlt_runtime",
				"REVOKE EXECUTE ON FUNCTION wlt.admission_test_command() FROM bthwani_wlt_runtime",
				"DROP FUNCTION wlt.admission_test_command()"},
			{"unexpected sequence", "CREATE SEQUENCE wlt.admission_test_sequence",
				"GRANT USAGE ON SEQUENCE wlt.admission_test_sequence TO bthwani_wlt_runtime",
				"REVOKE USAGE ON SEQUENCE wlt.admission_test_sequence FROM bthwani_wlt_runtime",
				"DROP SEQUENCE wlt.admission_test_sequence"},
		} {
			t.Run(object.name, func(t *testing.T) {
				executeFixture(t, ctx, owner, object.create)
				defer executeFixture(t, ctx, owner, object.drop)
				if err := wallet.VerifyRuntimeAdmission(ctx, reader); err != nil {
					t.Fatal("ungranted owner object incorrectly refused", err)
				}
				executeFixture(t, ctx, owner, object.grant)
				if err := wallet.VerifyRuntimeAdmission(ctx, reader); err == nil {
					t.Error("unexpected catalog object admitted")
				}
				executeFixture(t, ctx, owner, object.revoke)
				if err := wallet.VerifyRuntimeAdmission(ctx, reader); err != nil {
					t.Fatal("revoked grant did not restore admission", err)
				}
			})
		}
		executeFixture(t, ctx, owner, "GRANT TEMP ON DATABASE bthwani_wlt_dev TO bthwani_wlt_runtime")
		if err := wallet.VerifyRuntimeAdmission(ctx, reader); err == nil {
			t.Error("temporary-object creation admitted")
		}
		executeFixture(t, ctx, owner, "REVOKE TEMP ON DATABASE bthwani_wlt_dev FROM bthwani_wlt_runtime")
		executeFixture(t, ctx, owner, "ALTER VIEW wlt.commercial_agreement_review_states RENAME TO admission_test_missing_state")
		if err := wallet.VerifyRuntimeAdmission(ctx, reader); err == nil {
			t.Error("missing required owner projection admitted")
		}
		executeFixture(t, ctx, owner, "ALTER VIEW wlt.admission_test_missing_state RENAME TO commercial_agreement_review_states")
		if err := wallet.VerifyRuntimeAdmission(ctx, reader); err != nil {
			t.Fatal("restored owner baseline refused", err)
		}
		t.Log("WLT_RUNTIME_CATALOG_ADMISSION_PASS")
	})

	const identitySchema = "identity_test_wlt"
	for _, name := range []string{"00_identity.sql", "10_verification.sql", "20_sessions.sql", "30_operator_permissions.sql", "40_operator_passkeys.sql"} {
		source, err := os.ReadFile(filepath.Join(fixtureRoot, "services", "identity", "database", "schema", name))
		if err != nil {
			t.Fatal(err)
		}
		executeFixture(t, ctx, identity, strings.ReplaceAll(string(source), "__SCHEMA__", identitySchema))
	}
	executeFixture(t, ctx, identity, `INSERT INTO identity_test_wlt.actors(id,status)
		VALUES ('wallet-one','ACTIVE'),('wallet-two','ACTIVE'),('wallet-empty','ACTIVE')`)
	executeFixture(t, ctx, identity, `INSERT INTO identity_test_wlt.actor_roles(actor_id,role,status)
		VALUES ('wallet-one','customer','ACTIVE'),('wallet-two','customer','ACTIVE'),
		('wallet-empty','customer','ACTIVE'),('wallet-one','merchant','ACTIVE'),('wallet-two','captain','ACTIVE')`)
	session := func(actor, role string, marker byte) string {
		opaque := bytes.Repeat([]byte{marker}, 32)
		digest := sha256.Sum256(opaque)
		executeFixture(t, ctx, identity, `INSERT INTO identity_test_wlt.auth_sessions
			(token_digest,actor_id,role,actor_version,role_version,expires_at) VALUES ($1,$2,$3,1,1,$4)`,
			digest[:], actor, role, time.Now().Add(time.Hour))
		return base64.RawURLEncoding.EncodeToString(opaque)
	}
	one, two := session("wallet-one", "customer", 1), session("wallet-two", "customer", 2)
	empty, merchant := session("wallet-empty", "customer", 3), session("wallet-one", "merchant", 4)
	captain := session("wallet-two", "captain", 5)

	// Every original fixture posting consumes a matching immutable intent.
	// Prepare once, then contend on the actual journal unique keys.
	prepare("funding-0002", "wallet-two", "synthetic-b", 41)
	postPrepared("funding-0002", "wallet-two", "synthetic-b", 41)
	t.Run("order wallet reservations", func(t *testing.T) { verifyOrderFundingReservations(t, ctx, owner, reader) })
	prepare("funding-0003", "wallet-one", "synthetic-c", 57)
	const attempts = 8
	results := make(chan error, attempts)
	var contenders sync.WaitGroup
	for range attempts {
		contenders.Go(func() {
			_, err := owner.ExecContext(ctx, post, "funding-0003", "wallet-one", "synthetic-c", int64(57), "YER")
			results <- err
		})
	}
	contenders.Wait()
	close(results)
	winners := 0
	for err := range results {
		if err == nil {
			winners++
		} else {
			assertSQLState(t, err, "23505")
		}
	}
	if winners != 1 {
		t.Fatalf("duplicate postings committed: %d", winners)
	}
	// The intent claims the operation ID and external reference before the
	// journal; neither can be reassigned to a different operation or actor.
	_, err = owner.ExecContext(ctx, fundingIntentFixture, "funding-0004", "wallet-two", "SYNTHETIC", "synthetic", "synthetic-c", int64(99))
	assertSQLState(t, err, "23505")
	_, err = owner.ExecContext(ctx, fundingIntentFixture, "funding-0001", "wallet-two", "SYNTHETIC", "synthetic", "synthetic-d", int64(99))
	assertSQLState(t, err, "23505")
	// Independently reject nonmatching original postings at the journal boundary.
	_, err = owner.ExecContext(ctx, post, "funding-0004", "wallet-two", "synthetic-c", int64(99), "YER")
	assertSQLState(t, err, "23514")
	_, err = owner.ExecContext(ctx, post, "funding-0002", "wallet-two", "synthetic-b", int64(41), "USD")
	assertSQLState(t, err, "23514")
	_, err = owner.ExecContext(ctx, post, "funding-0001", "wallet-two", "synthetic-d", int64(99), "YER")
	assertSQLState(t, err, "23514")
	for _, amount := range []int64{0, -1} {
		_, err = owner.ExecContext(ctx, fundingIntentFixture, "funding-0004", "wallet-two", "SYNTHETIC", "synthetic", "synthetic-d", amount)
		assertSQLState(t, err, "23514")
		_, err = owner.ExecContext(ctx, post, "funding-0002", "wallet-two", "synthetic-b", amount, "YER")
		assertSQLState(t, err, "23514")
	}
	var intentCount, exactIntentCount int
	if err = owner.QueryRowContext(ctx, `SELECT count(*), count(j.funding_id)
		FROM wlt.funding_intents i LEFT JOIN wlt.wallet_funding_journal j
		ON j.funding_id=i.intent_id AND j.actor_id=i.actor_id AND j.beneficiary_role='customer'
		AND j.provider_id=i.provider_id AND j.provider_reference=i.provider_reference
		AND j.amount_yer=i.amount_yer AND j.currency=i.currency
		WHERE i.intent_id IN ('funding-0001','funding-0002','funding-0003','funding-0004')`).Scan(&intentCount, &exactIntentCount); err != nil || intentCount != 3 || exactIntentCount != 3 {
		t.Fatalf("canonical funding intents=%d matched journals=%d err=%v", intentCount, exactIntentCount, err)
	}
	_, err = owner.ExecContext(ctx, "DELETE FROM wlt.wallet_funding_journal WHERE funding_id = 'funding-0001'")
	assertSQLState(t, err, "23514")
	_, err = owner.ExecContext(ctx, "UPDATE wlt.wallet_funding_journal SET amount_yer = 1")
	assertSQLState(t, err, "23514")
	_, err = owner.ExecContext(ctx, "TRUNCATE wlt.wallet_funding_journal")
	assertSQLState(t, err, "23514")
	_, err = reader.ExecContext(ctx, post, "funding-0004", "wallet-two", "synthetic-d", int64(99), "YER")
	assertSQLState(t, err, "42501")
	_, err = reader.ExecContext(ctx, "SELECT provider_reference FROM wlt.wallet_funding_journal")
	assertSQLState(t, err, "42501")
	var journalCount, unbalanced int
	if err = owner.QueryRowContext(ctx, `SELECT count(*), count(*) FILTER (WHERE legs <> 2 OR net <> 0)
		FROM (SELECT funding_id, count(*) AS legs,
		sum(CASE side WHEN 'debit' THEN amount_yer ELSE -amount_yer END) AS net
		FROM wlt.wallet_funding_entries GROUP BY funding_id) grouping`).Scan(&journalCount, &unbalanced); err != nil ||
		journalCount != 3 || unbalanced != 0 {
		t.Fatalf("journal count=%d unbalanced=%d err=%v", journalCount, unbalanced, err)
	}
	origin := startIdentity(t, ctx, filepath.Join(fixtureRoot, "bin", "identity"), identityDSN, identitySchema)
	dshDB, dshOrigin := startAgreementDSH(t, ctx, fixtureRoot, origin, merchant, password)
	t.Run("catalog resolution on actual owner connections", func(t *testing.T) {
		verifyFinancialCatalogResolution(t, ctx, owner, runtimeDSN, sandboxDSN, origin, dshOrigin, two)
	})
	t.Run("Operator browser financial read and write through real owners", func(t *testing.T) {
		verifyBrowserFinanceAuthority(t, ctx, owner, executor, identity, origin, dshOrigin, merchant)
	})
	t.Run("Merchant agreement command authority", func(t *testing.T) {
		verifyMerchantCommandAuthority(t, ctx, owner, reader, executor, dshDB, dshOrigin, origin, merchant, one)
	})
	t.Run("Finance agreement command authority", func(t *testing.T) {
		executeFixture(t, ctx, identity, "INSERT INTO identity_test_wlt.actors(id,status) VALUES ('finance-command','ACTIVE'),('finance-command-other','ACTIVE'),('finance-proposer','ACTIVE'),('finance-command-revoked','ACTIVE')")
		executeFixture(t, ctx, identity, "INSERT INTO identity_test_wlt.actor_roles(actor_id,role,status) VALUES ('finance-command','operator','ACTIVE'),('finance-command-other','operator','ACTIVE'),('finance-proposer','operator','ACTIVE'),('finance-command-revoked','operator','ACTIVE')")
		executeFixture(t, ctx, identity, "INSERT INTO identity_test_wlt.operator_permissions(actor_id,permission) VALUES ('finance-command','finance'),('finance-proposer','finance'),('finance-command-revoked','finance')")
		finance := session("finance-command", "operator", 21)
		other := session("finance-command-other", "operator", 22)
		proposer := session("finance-proposer", "operator", 23)
		revoked := session("finance-command-revoked", "operator", 24)
		t.Run("agreement catalog admission before serialization lock", func(t *testing.T) {
			verifyAgreementCatalogResolution(t, ctx, owner, dshDB, runtimeDSN, origin, dshOrigin, merchant, proposer, finance)
		})
		verifyFinanceCommandAuthority(t, ctx, owner, reader, executor, identity, dshDB, origin, dshOrigin, merchant, finance, other, proposer, revoked)
		t.Run("proposal authority", func(t *testing.T) {
			verifyProposalCommandAuthority(t, ctx, owner, reader, executor, identity, dshDB, origin, dshOrigin, merchant, proposer, other, revoked)
		})
	})
	handler, err := wallet.NewHandler(reader, origin, dshOrigin, false, "", "")
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(handler)
	defer server.Close()
	t.Run("canonical serving readiness and financial target", func(t *testing.T) {
		client := &http.Client{Timeout: 2 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
		defer client.CloseIdleConnections()
		assertHealth := func(want int) {
			t.Helper()
			req, err := http.NewRequestWithContext(ctx, http.MethodGet, server.URL+"/health", nil)
			if err != nil {
				t.Fatal(err)
			}
			resp, err := client.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			defer resp.Body.Close()
			if resp.StatusCode != want {
				t.Fatalf("canonical health status=%d want=%d", resp.StatusCode, want)
			}
		}
		assertHealth(http.StatusOK)
		for _, signature := range []string{
			"wlt.append_commercial_agreement_proposal(text,bigint,text,text,text,text,integer,bigint,integer,text[],timestamptz,text,text)",
			"wlt.record_commercial_agreement_decision(text,bigint,text,text,text,text,text)",
		} {
			withoutRuntimeExecute(t, ctx, owner, signature, func() {
				assertHealth(http.StatusServiceUnavailable)
			})
			assertHealth(http.StatusOK)
		}
		for _, tc := range []struct {
			target string
			want   int
		}{{"/health", 200}, {"/health?actorId=wallet-two", 400}, {"/%68ealth", 400}, {"/v1//wallets/me", 400}, {"/v1/wallets/../wallets/me", 400}} {
			req, err := http.NewRequestWithContext(ctx, http.MethodGet, server.URL+tc.target, nil)
			if err != nil {
				t.Fatal(err)
			}
			response, err := client.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			body, err := io.ReadAll(response.Body)
			_ = response.Body.Close()
			if err != nil || response.StatusCode != tc.want || response.Header.Get("Location") != "" || response.Header.Get("Cache-Control") != "no-store" {
				t.Fatalf("canonical readiness/financial target status=%d want=%d body=%q err=%v", response.StatusCode, tc.want, body, err)
			}
		}
	})
	t.Run("allocation readback is actor scoped", func(t *testing.T) {
		const base = "/v1/wallets/me/order-payment-allocations/"
		body := readWallet(t, ctx, server.URL, one, base+"checkout-exact-big", 200)
		var actual struct {
			ActorID    string `json:"actorId"`
			CheckoutID string `json:"checkoutId"`
			Allocation *struct {
				State    string `json:"state"`
				Method   string `json:"method"`
				Total    string `json:"totalYer"`
				Wallet   string `json:"walletYer"`
				Cash     string `json:"cashYer"`
				StoreID  string `json:"storeId"`
				Currency string `json:"currency"`
			} `json:"allocation"`
		}
		if err := json.Unmarshal(body, &actual); err != nil || actual.ActorID != "wallet-one" || actual.CheckoutID != "checkout-exact-big" ||
			actual.Allocation == nil || actual.Allocation.State != "RELEASED" || actual.Allocation.Method != "WALLET" ||
			actual.Allocation.Total != "9007199254740993" || actual.Allocation.Wallet != "9007199254740993" ||
			actual.Allocation.Cash != "0" || actual.Allocation.StoreID != "store-a" || actual.Allocation.Currency != "YER" {
			t.Fatalf("wrong durable allocation: %s %v", body, err)
		}
		for _, key := range []string{"checkout-exact-big", "checkout-not-found"} {
			body = readWallet(t, ctx, server.URL, two, base+key, 200)
			if err := json.Unmarshal(body, &actual); err != nil || actual.ActorID != "wallet-two" || actual.CheckoutID != key || actual.Allocation != nil {
				t.Fatalf("cross-actor or missing read leaked: %s %v", body, err)
			}
		}
		readWallet(t, ctx, server.URL, merchant, base+"checkout-exact-big", 403)
		readWallet(t, ctx, server.URL, one, base+"checkout-exact-big?actorId=wallet-two", 400)
		readWallet(t, ctx, server.URL, one, base+"short", 400)
		readWallet(t, ctx, server.URL, empty, base+"checkout-cash-only", 200)
		t.Run("owner read failure returns no allocation", func(t *testing.T) {
			executeFixture(t, ctx, owner, "REVOKE SELECT ON wlt.customer_order_payment_readback FROM bthwani_wlt_runtime")
			defer executeFixture(t, ctx, owner, "GRANT SELECT ON wlt.customer_order_payment_readback TO bthwani_wlt_runtime")
			body := readWallet(t, ctx, server.URL, one, base+"checkout-exact-big", 503)
			if strings.Contains(string(body), "allocation") {
				t.Fatalf("unavailable owner leaked allocation: %s", body)
			}
		})
		t.Run("ambiguous allocation projection fails closed", func(t *testing.T) {
			rejectDuplicateWalletProjection(t, ctx, owner, server.URL, one,
				"customer_order_payment_readback", "actor_id='wallet-one' AND checkout_id='checkout-exact-big'", base+"checkout-exact-big")
		})
		// A separate session is revoked while the allocation projection is locked.
		pendingToken := session("wallet-one", "customer", 13)
		lock, err := owner.BeginTx(ctx, nil)
		if err != nil {
			t.Fatal(err)
		}
		defer lock.Rollback()
		if _, err = lock.ExecContext(ctx, "LOCK TABLE wlt.order_payment_allocations IN ACCESS EXCLUSIVE MODE"); err != nil {
			t.Fatal(err)
		}
		pending := blockedWalletReadAdmission(t, ctx, reader, lock, func(operationCtx context.Context) *httptest.ResponseRecorder {
			request := httptest.NewRequestWithContext(operationCtx, http.MethodGet, base+"checkout-exact-big", nil)
			request.Header.Set("Authorization", "Bearer "+pendingToken)
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, request)
			return rec
		})
		digest := sha256.Sum256(bytes.Repeat([]byte{13}, 32))
		executeFixture(t, ctx, identity, "UPDATE identity_test_wlt.auth_sessions SET revoked_at=now() WHERE token_digest=$1", digest[:])
		if err = lock.Rollback(); err != nil {
			t.Fatal(err)
		}
		select {
		case rec := <-pending:
			if rec.Code != 401 || strings.Contains(rec.Body.String(), "allocation") {
				t.Fatalf("revoked allocation leaked: %d %s", rec.Code, rec.Body.String())
			}
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		}
		t.Log("WLT_ALLOCATION_READBACK_PASS exact_yer=true cross_actor_denied=true revoked_during_read=true")
	})
	t.Run("finance agreement read", func(t *testing.T) {
		executeFixture(t, ctx, identity, "INSERT INTO identity_test_wlt.actors(id,status) VALUES ('finance-reader','ACTIVE'),('other-operator','ACTIVE')")
		executeFixture(t, ctx, identity, "INSERT INTO identity_test_wlt.actor_roles(actor_id,role,status) VALUES ('finance-reader','operator','ACTIVE'),('other-operator','operator','ACTIVE')")
		executeFixture(t, ctx, identity, "INSERT INTO identity_test_wlt.operator_permissions(actor_id,permission) VALUES ('finance-reader','finance')")
		finance := session("finance-reader", "operator", 11)
		other := session("other-operator", "operator", 12)
		const path = "/v1/operators/stores/store-a/commercial-agreement"
		body := readWallet(t, ctx, server.URL, finance, path, 200)
		var result struct {
			StoreID  string `json:"storeId"`
			Proposal struct {
				Version               int64   `json:"version"`
				ReviewState           string  `json:"reviewState"`
				CommissionBasisPoints int     `json:"commissionBasisPoints"`
				SubscriptionAmountYER *string `json:"subscriptionAmountYer"`
			} `json:"proposal"`
		}
		if err := json.Unmarshal(body, &result); err != nil || result.StoreID != "store-a" || result.Proposal.Version != 2 || result.Proposal.CommissionBasisPoints != 425 || result.Proposal.ReviewState != "REVIEW_APPROVED_PENDING_ACTIVATION" {
			t.Fatalf("wrong reviewed agreement: %s %v", body, err)
		}
		body = readWallet(t, ctx, server.URL, finance, "/v1/operators/stores/store-b/commercial-agreement", 200)
		if err := json.Unmarshal(body, &result); err != nil || result.StoreID != "store-b" || result.Proposal.SubscriptionAmountYER == nil || *result.Proposal.SubscriptionAmountYER != "9007199254740993" || result.Proposal.ReviewState != "DECLINED" {
			t.Fatalf("exact subscription: %s %v", body, err)
		}
		body = readWallet(t, ctx, server.URL, finance, "/v1/operators/stores/absent/commercial-agreement", 200)
		if !strings.Contains(string(body), `"proposal":null`) {
			t.Fatalf("missing proposal: %s", body)
		}
		readWallet(t, ctx, server.URL, other, path, 403)
		readWallet(t, ctx, server.URL, merchant, path, 403)
		readWallet(t, ctx, server.URL, one, path, 403)
		readWallet(t, ctx, server.URL, finance, path+"?actorId=other-operator", 400)
		readWallet(t, ctx, server.URL, finance, "/v1/operators/stores/store-unregistered/commercial-agreement", http.StatusServiceUnavailable)
		t.Run("all financial reads require current database admission", func(t *testing.T) {
			routes := []struct{ bearer, target string }{
				{one, "/v1/wallets/me"},
				{one, "/v1/wallets/me/transactions"},
				{one, "/v1/wallets/me/order-payment-allocations/checkout-exact-big"},
				{finance, path},
			}
			for _, route := range routes {
				readWallet(t, ctx, server.URL, route.bearer, route.target, http.StatusOK)
			}
			remove := createFixtureOwnedObject(t, ctx, reader)
			for _, route := range routes {
				body := readWallet(t, ctx, server.URL, route.bearer, route.target, http.StatusServiceUnavailable)
				var failure map[string]string
				if json.Unmarshal(body, &failure) != nil || len(failure) != 1 || failure["error"] != "OWNER_UNAVAILABLE" {
					t.Fatalf("unsafe catalog disclosed financial read: %s", body)
				}
			}
			remove()
			for _, route := range routes {
				readWallet(t, ctx, server.URL, route.bearer, route.target, http.StatusOK)
			}
		})
		// A valid WLT proposal cannot override DSH's current relation.
		executeFixture(t, ctx, dshDB, "UPDATE dsh_test_wlt_agreement.stores SET relation='DIRECT' WHERE id='store-a'")
		readWallet(t, ctx, server.URL, finance, path, http.StatusServiceUnavailable)
		executeFixture(t, ctx, dshDB, "UPDATE dsh_test_wlt_agreement.stores SET relation='MARKETPLACE' WHERE id='store-a'")
		t.Run("Store transfer during Finance read", func(t *testing.T) {
			lock, err := owner.BeginTx(ctx, nil)
			if err != nil {
				t.Fatal(err)
			}
			defer lock.Rollback()
			if _, err = lock.ExecContext(ctx, "LOCK TABLE wlt.store_commercial_agreement_proposals IN ACCESS EXCLUSIVE MODE"); err != nil {
				t.Fatal(err)
			}
			pending := blockedWalletReadAdmission(t, ctx, reader, lock, func(operationCtx context.Context) *httptest.ResponseRecorder {
				req := httptest.NewRequestWithContext(operationCtx, http.MethodGet, path, nil)
				req.Header.Set("Authorization", "Bearer "+finance)
				rec := httptest.NewRecorder()
				handler.ServeHTTP(rec, req)
				return rec
			})
			executeFixture(t, ctx, dshDB, "UPDATE dsh_test_wlt_agreement.stores SET owner_actor_id='wallet-two' WHERE id='store-a'")
			defer executeFixture(t, ctx, dshDB, "UPDATE dsh_test_wlt_agreement.stores SET owner_actor_id='wallet-one' WHERE id='store-a'")
			if err = lock.Rollback(); err != nil {
				t.Fatal(err)
			}
			select {
			case rec := <-pending:
				if rec.Code != 403 || strings.Contains(rec.Body.String(), "\"proposal\"") {
					t.Fatalf("changed Store authority leaked Finance review: %d %s", rec.Code, rec.Body.String())
				}
			case <-ctx.Done():
				t.Fatal(ctx.Err())
			}
		})
		// A corrupt owner projection must fail closed, not return a zero or
		// unencodable timestamp as a successful review. Only this disposable
		// owner fixture is changed; the original view is restored and checked.
		t.Run("invalid agreement instant projection", func(t *testing.T) {
			var definition string
			if err := owner.QueryRowContext(ctx, "SELECT pg_get_viewdef('wlt.latest_commercial_agreement_reviews'::regclass, false)").Scan(&definition); err != nil {
				t.Fatal(err)
			}
			definition = strings.TrimSuffix(strings.TrimSpace(definition), ";")
			const replaceView = "CREATE OR REPLACE VIEW wlt.latest_commercial_agreement_reviews WITH (security_barrier=true) AS "
			defer executeFixture(t, ctx, owner, replaceView+definition)
			for _, stamp := range []string{
				"0001-01-01 00:00:00+00",
				"0001-12-31 23:59:59+00 BC",
				"10000-01-01 00:00:00+00",
				"infinity",
				"-infinity",
			} {
				projection := "SELECT store_id,version,operation_id,store_relation,fee_model,collector,currency," +
					"commission_basis_points,subscription_amount_yer,subscription_period_days,fulfillment_modes," +
					"CASE WHEN store_id='store-a' THEN TIMESTAMPTZ '" + stamp + "' ELSE proposed_effective_at END AS proposed_effective_at,review_state,merchant_consent_actor_id FROM (" + definition + ") AS original"
				executeFixture(t, ctx, owner, replaceView+projection)
				body := readWallet(t, ctx, server.URL, finance, path, http.StatusServiceUnavailable)
				var failure map[string]string
				if err := json.Unmarshal(body, &failure); err != nil || len(failure) != 1 || failure["error"] != "OWNER_UNAVAILABLE" {
					t.Fatalf("invalid instant %q leaked an agreement: %s %v", stamp, body, err)
				}
				// The shared owner projection is no longer admitted for any Store.
				otherBody := readWallet(t, ctx, server.URL, finance, "/v1/operators/stores/store-b/commercial-agreement", http.StatusServiceUnavailable)
				var otherFailure map[string]string
				if err := json.Unmarshal(otherBody, &otherFailure); err != nil || len(otherFailure) != 1 || otherFailure["error"] != "OWNER_UNAVAILABLE" {
					t.Fatalf("corrupt shared projection leaked another Store: %s %v", otherBody, err)
				}
				executeFixture(t, ctx, owner, replaceView+definition)
				readWallet(t, ctx, server.URL, finance, path, http.StatusOK)
				readWallet(t, ctx, server.URL, finance, "/v1/operators/stores/store-b/commercial-agreement", http.StatusOK)
			}
		})
		readWallet(t, ctx, server.URL, finance, path, http.StatusOK)
		t.Run("ambiguous agreement projection fails closed", func(t *testing.T) {
			rejectDuplicateWalletProjection(t, ctx, owner, server.URL, finance,
				"latest_commercial_agreement_reviews", "store_id='store-a'", path)
		})
		// The second current-grant verification must discard a completed SQL read
		// when Finance access was revoked while that read was blocked.
		lock, err := owner.BeginTx(ctx, nil)
		if err != nil {
			t.Fatal(err)
		}
		defer lock.Rollback()
		if _, err = lock.ExecContext(ctx, "LOCK TABLE wlt.store_commercial_agreement_proposals IN ACCESS EXCLUSIVE MODE"); err != nil {
			t.Fatal(err)
		}
		pending := blockedWalletReadAdmission(t, ctx, reader, lock, func(operationCtx context.Context) *httptest.ResponseRecorder {
			request := httptest.NewRequestWithContext(operationCtx, http.MethodGet, path, nil)
			request.Header.Set("Authorization", "Bearer "+finance)
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, request)
			return rec
		})
		executeFixture(t, ctx, identity, "UPDATE identity_test_wlt.operator_permissions SET state='REVOKED' WHERE actor_id='finance-reader' AND permission='finance'")
		if err = lock.Rollback(); err != nil {
			t.Fatal(err)
		}
		select {
		case rec := <-pending:
			if rec.Code != 403 || strings.Contains(rec.Body.String(), "\"proposal\"") {
				t.Fatalf("revoked finance leaked review: %d %s", rec.Code, rec.Body.String())
			}
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		}
		readWallet(t, ctx, server.URL, finance, path, 403)
		t.Log("WLT_FINANCE_AGREEMENT_READ_PASS exact_terms=true explicit_grant=true revoked_during_read=true no_activation=true")
	})
	for _, check := range []struct {
		id, balance, token string
	}{
		{"wallet-one", "9007199254741050", one},
		{"wallet-two", "41", two},
		{"wallet-empty", "0", empty},
	} {
		response := readWallet(t, ctx, server.URL, check.token, "/v1/wallets/me", 200)
		var result map[string]string
		if err := json.Unmarshal(response, &result); err != nil || len(result) != 4 ||
			result["actorId"] != check.id || result["balanceYer"] != check.balance || result["availableYer"] != check.balance || result["currency"] != "YER" {
			t.Fatalf("unexpected durable read result: %s %v", response, err)
		}
	}
	for _, check := range []struct {
		token, actor string
		count        int
	}{
		{one, "wallet-one", 2}, {two, "wallet-two", 1}, {empty, "wallet-empty", 0},
	} {
		body := readWallet(t, ctx, server.URL, check.token, "/v1/wallets/me/transactions", 200)
		var actual struct {
			ActorID  string `json:"actorId"`
			Currency string `json:"currency"`
			HasMore  bool   `json:"hasMore"`
			Items    []struct {
				FundingID string    `json:"fundingId"`
				AmountYER string    `json:"amountYer"`
				PostedAt  time.Time `json:"postedAt"`
			} `json:"items"`
		}
		if err := json.Unmarshal(body, &actual); err != nil || actual.ActorID != check.actor ||
			actual.Currency != "YER" || actual.HasMore || len(actual.Items) != check.count ||
			strings.Contains(string(body), "provider_reference") || strings.Contains(string(body), "synthetic-a") {
			t.Fatalf("unexpected actor-bound history %q: %s (%v)", check.actor, body, err)
		}
		for _, entry := range actual.Items {
			if entry.PostedAt.IsZero() || entry.FundingID == "" || entry.AmountYER == "" {
				t.Fatalf("invalid transaction metadata: %+v", entry)
			}
		}
	}

	t.Run("ambiguous balance projection fails closed", func(t *testing.T) {
		rejectDuplicateWalletProjection(t, ctx, owner, server.URL, one,
			"customer_wallet_availability", "actor_id='wallet-one'", "/v1/wallets/me")
	})

	// Twelve immutable postings at one exact instant exercise the SQL secondary
	// key (funding_id DESC) across the ten-row page boundary. Without it,
	// equal-time rows can be silently skipped on continuation.
	const tiedPost = `INSERT INTO wlt.wallet_funding_journal
		(funding_id,actor_id,beneficiary_role,provider_id,provider_reference,amount_yer,provider_fee_yer,currency,posted_at)
		VALUES ($1,$2,'customer','synthetic',$3,$4,0,$5,$6)`
	tiedAt := time.Now().UTC().Add(time.Minute)
	for i := range 12 {
		id := fmt.Sprintf("funding-page-%02d", i)
		if i == 3 {
			id = "funding-PAGE-03" // Mixed case must use the same bytewise collation as the SDK.
		}
		executeFixture(t, ctx, owner, fundingIntentFixture, id, "wallet-one", "SYNTHETIC", "synthetic", fmt.Sprintf("page-%02d", i), int64(1))
		executeFixture(t, ctx, owner, tiedPost, id,
			"wallet-one", fmt.Sprintf("page-%02d", i), int64(1), "YER", tiedAt)
	}
	type historyPage struct {
		ActorID    string  `json:"actorId"`
		HasMore    bool    `json:"hasMore"`
		NextCursor *string `json:"nextCursor"`
		Items      []struct {
			FundingID string `json:"fundingId"`
		} `json:"items"`
	}
	firstPath := "/v1/wallets/me/transactions"
	var firstPage historyPage
	body := readWallet(t, ctx, server.URL, one, firstPath, http.StatusOK)
	if err := json.Unmarshal(body, &firstPage); err != nil ||
		firstPage.ActorID != "wallet-one" || !firstPage.HasMore ||
		firstPage.NextCursor == nil || len(firstPage.Items) != 10 {
		t.Fatalf("first durable funding page invalid: %s %v", body, err)
	}
	secondPath := firstPath + "?cursor=" + *firstPage.NextCursor
	var secondPage historyPage
	body = readWallet(t, ctx, server.URL, one, secondPath, http.StatusOK)
	if err := json.Unmarshal(body, &secondPage); err != nil ||
		secondPage.ActorID != "wallet-one" || secondPage.HasMore ||
		secondPage.NextCursor != nil || len(secondPage.Items) != 4 {
		t.Fatalf("second durable funding page invalid: %s %v", body, err)
	}
	if firstPage.Items[0].FundingID != "funding-page-11" ||
		firstPage.Items[9].FundingID != "funding-page-01" ||
		secondPage.Items[0].FundingID != "funding-page-00" ||
		secondPage.Items[1].FundingID != "funding-PAGE-03" {
		t.Fatalf("equal-time keyset order changed across pages: first=%+v second=%+v",
			firstPage.Items, secondPage.Items)
	}
	seen := make(map[string]bool)
	for _, item := range append(firstPage.Items, secondPage.Items...) {
		if seen[item.FundingID] {
			t.Fatalf("duplicate funding across pages: %s", item.FundingID)
		}
		seen[item.FundingID] = true
	}
	if len(seen) != 14 {
		t.Fatalf("missing posted funding after paging: %d", len(seen))
	}
	var otherPage historyPage
	body = readWallet(t, ctx, server.URL, two, secondPath, http.StatusOK)
	if err := json.Unmarshal(body, &otherPage); err != nil ||
		otherPage.ActorID != "wallet-two" || len(otherPage.Items) > 1 {
		t.Fatalf("a cursor may not select another actor: %s %v", body, err)
	}
	for _, bad := range []string{
		"?cursor=invalid", "?cursor=" + *firstPage.NextCursor + "&actorId=wallet-two",
		"?cursor=" + *firstPage.NextCursor + "&cursor=" + *firstPage.NextCursor,
		"?limit=100000", "?",
	} {
		readWallet(t, ctx, server.URL, one, firstPath+bad, http.StatusBadRequest)
	}

	readWallet(t, ctx, server.URL, merchant, "/v1/wallets/me/transactions", 403)
	readWallet(t, ctx, server.URL, one, "/v1/wallets/me/transactions?actorId=wallet-two", 400)
	readWallet(t, ctx, server.URL, merchant, "/v1/wallets/me", 403)
	readWallet(t, ctx, server.URL, one, "/v1/wallets/me?actorId=wallet-two", 400)
	t.Run("catalog drift during blocked financial read discards result", func(t *testing.T) {
		lock, err := owner.BeginTx(ctx, nil)
		if err != nil {
			t.Fatal(err)
		}
		defer lock.Rollback()
		// Lock the balance projection's reservation input during admission.
		if _, err := lock.ExecContext(ctx, "LOCK TABLE wlt.order_payment_allocations IN ACCESS EXCLUSIVE MODE"); err != nil {
			t.Fatal(err)
		}
		pending := blockedWalletReadAdmission(t, ctx, reader, lock, func(operationCtx context.Context) *httptest.ResponseRecorder {
			req := httptest.NewRequestWithContext(operationCtx, http.MethodGet, "/v1/wallets/me", nil)
			req.Header.Set("Authorization", "Bearer "+one)
			recorder := httptest.NewRecorder()
			handler.ServeHTTP(recorder, req)
			return recorder
		})
		remove := createFixtureOwnedObject(t, ctx, reader)
		if err := lock.Rollback(); err != nil {
			t.Fatal(err)
		}
		select {
		case response := <-pending:
			var failure map[string]string
			if response.Code != http.StatusServiceUnavailable || json.Unmarshal(response.Body.Bytes(), &failure) != nil ||
				len(failure) != 1 || failure["error"] != "OWNER_UNAVAILABLE" {
				t.Fatalf("unsafe in-flight read disclosed financial data: %d %s", response.Code, response.Body.String())
			}
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		}
		remove()
		readWallet(t, ctx, server.URL, one, "/v1/wallets/me", http.StatusOK)
	})
	digest := sha256.Sum256(bytes.Repeat([]byte{1}, 32))
	t.Run("revoked while PostgreSQL read is blocked", func(t *testing.T) {
		lock, err := owner.BeginTx(ctx, nil)
		if err != nil {
			t.Fatal(err)
		}
		defer lock.Rollback()
		if _, err = lock.ExecContext(ctx, "LOCK TABLE wlt.order_payment_allocations IN ACCESS EXCLUSIVE MODE"); err != nil {
			t.Fatal(err)
		}
		pending := blockedWalletReadAdmission(t, ctx, reader, lock, func(operationCtx context.Context) *httptest.ResponseRecorder {
			req := httptest.NewRequestWithContext(operationCtx, http.MethodGet, "/v1/wallets/me", nil)
			req.Header.Set("Authorization", "Bearer "+one)
			recorder := httptest.NewRecorder()
			handler.ServeHTTP(recorder, req)
			return recorder
		})
		executeFixture(t, ctx, identity, "UPDATE identity_test_wlt.auth_sessions SET revoked_at=now() WHERE token_digest=$1", digest[:])
		if err = lock.Rollback(); err != nil {
			t.Fatal(err)
		}
		select {
		case response := <-pending:
			if response.Code != http.StatusUnauthorized || strings.Contains(response.Body.String(), "balanceYer") {
				t.Fatalf("a revoked session received the pending read: %d %s", response.Code, response.Body.String())
			}
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		}
	})
	readWallet(t, ctx, server.URL, one, "/v1/wallets/me", 401)
	readWallet(t, ctx, server.URL, one, "/v1/wallets/me/transactions", 401)
	t.Run("sandbox command posts once and recovers the same funding", func(t *testing.T) {
		testSandboxFunding(t, ctx, reader, owner, identity, sandboxDSN, origin, server.URL, one, two, empty, merchant)
	})
	t.Run("captain personal funding uses the same role scoped journal", func(t *testing.T) {
		verifyCaptainPersonalFunding(t, ctx, owner, reader, sandboxDSN, origin, server.URL, two, captain)
	})
	t.Run("captain financial relationship and provider posting", func(t *testing.T) {
		executeFixture(t, ctx, identity, "INSERT INTO identity_test_wlt.actors(id,status) VALUES ('relationship-proposer','ACTIVE'),('relationship-reviewer','ACTIVE'),('relationship-denied','ACTIVE')")
		executeFixture(t, ctx, identity, "INSERT INTO identity_test_wlt.actor_roles(actor_id,role,status) VALUES ('relationship-proposer','operator','ACTIVE'),('relationship-reviewer','operator','ACTIVE'),('relationship-denied','operator','ACTIVE')")
		executeFixture(t, ctx, identity, "INSERT INTO identity_test_wlt.operator_permissions(actor_id,permission) VALUES ('relationship-proposer','finance'),('relationship-reviewer','finance')")
		verifyCaptainFinancialRelationship(t, ctx, owner, reader, dshDB, sandboxDSN, origin, dshOrigin, server.URL, captain, two,
			session("relationship-proposer", "operator", 31), session("relationship-reviewer", "operator", 32), session("relationship-denied", "operator", 33))
	})
	t.Run("historical funding status FR8", func(t *testing.T) {
		verifyHistoricalFundingStatus(t, ctx, owner, reader, identity, sandboxDSN, origin, two, captain, session)
	})
	t.Run("captain COD coverage", func(t *testing.T) { verifyCaptainCodCoverage(t, ctx, owner, reader) })
	t.Run("shared Customer wallet holds", func(t *testing.T) { verifySharedCustomerWalletHolds(t, ctx, owner, executor) })
	if !t.Failed() {
		t.Log("WLT durable wallet readback, in-flight revocation, balanced journal, duplicate rejection and least privilege verified")
	}
}

// Prove the complete connection-local namespace boundary on both roles with
// actual PostgreSQL. Exercise unsafe name resolution and temporary namespace
// lifetime independently; a revoked grant cannot retire an existing session.
func verifyFinancialCatalogResolution(t *testing.T, ctx context.Context, owner *sql.DB, runtimeDSN, sandboxDSN, identityOrigin, dshOrigin, token string) {
	t.Helper()
	executeFixture(t, ctx, owner, "CREATE SCHEMA fixture_catalog_shadow")
	defer executeFixture(t, ctx, owner, "DROP SCHEMA fixture_catalog_shadow CASCADE")
	executeFixture(t, ctx, owner, `CREATE FUNCTION fixture_catalog_shadow.current_database() RETURNS name LANGUAGE plpgsql AS $body$
BEGIN RAISE NOTICE 'WLT_FIXTURE_SHADOW_EXECUTED'; RETURN 'bthwani_wlt_dev'::name; END $body$;`)
	const path = "fixture_catalog_shadow,pg_catalog"
	for _, role := range []struct {
		name, dsn string
		sandbox   bool
	}{
		{"bthwani_wlt_runtime", runtimeDSN, false}, {"bthwani_wlt_sandbox", sandboxDSN, true},
	} {
		t.Run(role.name, func(t *testing.T) {
			connector, err := pq.NewConnector(role.dsn + "&search_path=fixture_catalog_shadow%2Cpg_catalog")
			if err != nil {
				t.Fatal(err)
			}
			var notices atomic.Int32
			db := sql.OpenDB(pq.ConnectorWithNoticeHandler(connector, func(n *pq.Error) {
				if n.Message == "WLT_FIXTURE_SHADOW_EXECUTED" {
					notices.Add(1)
				}
			}))
			defer db.Close()
			db.SetMaxOpenConns(1)
			assertPath := func(t *testing.T, connection *sql.DB) {
				t.Helper()
				var got string
				if err := connection.QueryRowContext(ctx, "SELECT pg_catalog.current_setting('search_path')").Scan(&got); err != nil || got != path {
					t.Fatal("pooled session was changed", got, err)
				}
			}
			assertAdmission := func(t *testing.T, connection *sql.DB, admit bool) {
				t.Helper()
				assertPath(t, connection)
				if role.sandbox {
					state, err := wallet.ReadSandboxFundingStatus(ctx, connection, identityOrigin, token, "customer", "catalog-shadow-status", 9, "SYNTHETIC")
					if admit {
						if err != nil || state != "UNAVAILABLE" {
							t.Fatal("sandbox baseline refused", state, err)
						}
					} else if err == nil || state != "" || !strings.Contains(err.Error(), "database role is not admitted") {
						t.Fatal("sandbox accepted catalog drift or unrelated error", state, err)
					}
				} else {
					if err := wallet.VerifyRuntimeAdmission(ctx, connection); (err == nil) != admit {
						t.Fatal("startup admission mismatch", admit, err)
					}
					handler, err := wallet.NewHandler(connection, identityOrigin, dshOrigin, false, "", "")
					if err != nil {
						t.Fatal(err)
					}
					server := httptest.NewServer(handler)
					defer server.Close()
					want := http.StatusServiceUnavailable
					if admit {
						want = http.StatusOK
					}
					response, err := server.Client().Get(server.URL + "/health")
					if err != nil {
						t.Fatal(err)
					}
					response.Body.Close()
					if response.StatusCode != want {
						t.Fatal("health admission mismatch", response.StatusCode, want)
					}
					readWallet(t, ctx, server.URL, token, "/v1/wallets/me", want)
				}
				if notices.Load() != 0 {
					t.Fatal("catalog executed shadow routine")
				}
				assertPath(t, connection)
			}
			assertAdmission(t, db, true)
			t.Run("shadow routine", func(t *testing.T) {
				executeFixture(t, ctx, owner, "GRANT USAGE ON SCHEMA fixture_catalog_shadow TO "+role.name)
				defer executeFixture(t, ctx, owner, "REVOKE USAGE ON SCHEMA fixture_catalog_shadow FROM "+role.name)
				executeFixture(t, ctx, owner, "GRANT EXECUTE ON FUNCTION fixture_catalog_shadow.current_database() TO "+role.name)
				defer executeFixture(t, ctx, owner, "REVOKE EXECUTE ON FUNCTION fixture_catalog_shadow.current_database() FROM "+role.name)
				if role.sandbox {
					var database string
					if err := db.QueryRowContext(ctx, "SELECT current_database()").Scan(&database); err != nil || database != "bthwani_wlt_dev" || notices.Load() == 0 {
						t.Fatal("sandbox shadow fixture not established", database, notices.Load(), err)
					}
				} else {
					var admitted bool
					if err := db.QueryRowContext(ctx, wallet.RuntimeAdmissionSQL).Scan(&admitted); err != nil || admitted || notices.Load() == 0 {
						t.Fatal("unsafe previous statement did not reproduce name resolution", admitted, notices.Load(), err)
					}
				}
				notices.Store(0)
				assertAdmission(t, db, false)
			})
			assertAdmission(t, db, true)
			t.Run("retired temporary namespace", func(t *testing.T) {
				executeFixture(t, ctx, owner, "GRANT TEMP ON DATABASE bthwani_wlt_dev TO "+role.name)
				defer executeFixture(t, ctx, owner, "REVOKE TEMP ON DATABASE bthwani_wlt_dev FROM "+role.name)
				assertAdmission(t, db, false)
				executeFixture(t, ctx, db, "CREATE TEMP TABLE fixture_catalog_temp (value integer)")
				executeFixture(t, ctx, db, "DROP TABLE pg_temp.fixture_catalog_temp")
				executeFixture(t, ctx, owner, "REVOKE TEMP ON DATABASE bthwani_wlt_dev FROM "+role.name)
				var namespace int64
				var mayCreate bool
				if err := db.QueryRowContext(ctx, "SELECT pg_catalog.pg_my_temp_schema(),pg_catalog.has_database_privilege(pg_catalog.current_database(),'TEMP')").Scan(&namespace, &mayCreate); err != nil || namespace == 0 || mayCreate {
					t.Fatal("retained temporary namespace not established", namespace, mayCreate, err)
				}
				assertAdmission(t, db, false)
				// The clean connection proves the owner baseline was restored;
				// the rejected one must not poison another pool or be reused.
				clean := sql.OpenDB(pq.ConnectorWithNoticeHandler(connector, func(n *pq.Error) {
					if n.Message == "WLT_FIXTURE_SHADOW_EXECUTED" {
						notices.Add(1)
					}
				}))
				defer clean.Close()
				if err := clean.QueryRowContext(ctx, "SELECT pg_catalog.pg_my_temp_schema()").Scan(&namespace); err != nil || namespace != 0 {
					t.Fatal("new connection not clean", namespace, err)
				}
				assertAdmission(t, clean, true)
				assertAdmission(t, db, false)
			})
		})
	}
}

// The disposable owner fixture intentionally introduces a duplicate row
// while preserving the relation's shape and grants. A valid first row does
// not establish uniqueness. The original owner definition is restored before
// subsequent fixture operations.
func withDuplicateWalletProjection(t *testing.T, ctx context.Context, owner *sql.DB, view, predicate string, check func()) {
	t.Helper()
	qualified := "wlt." + view
	var definition string
	if err := owner.QueryRowContext(ctx, "SELECT pg_get_viewdef($1::regclass, false)", qualified).Scan(&definition); err != nil {
		t.Fatal(err)
	}
	definition = strings.TrimSuffix(strings.TrimSpace(definition), ";")
	replace := "CREATE OR REPLACE VIEW " + qualified + " WITH (security_barrier=true) AS "
	executeFixture(t, ctx, owner, replace+"SELECT * FROM ("+definition+") AS original UNION ALL SELECT * FROM ("+definition+") AS duplicate WHERE "+predicate)
	defer executeFixture(t, ctx, owner, replace+definition)
	check()
}

func rejectDuplicateWalletProjection(t *testing.T, ctx context.Context, owner *sql.DB, origin, token, view, predicate, target string) {
	t.Helper()
	withDuplicateWalletProjection(t, ctx, owner, view, predicate, func() {
		body := readWallet(t, ctx, origin, token, target, http.StatusServiceUnavailable)
		var failure map[string]string
		if err := json.Unmarshal(body, &failure); err != nil || len(failure) != 1 || failure["error"] != "OWNER_UNAVAILABLE" {
			t.Fatalf("ambiguous owner projection disclosed a result: %s (%v)", body, err)
		}
	})
	readWallet(t, ctx, origin, token, target, http.StatusOK)
}

// Observe the named operation phase waiting on the exact fixture transaction.
// Unrelated or stale sessions are not evidence.
// Every started operation is cancelled and joined on fixture failure.
// Catalog definition deparsing itself acquires native PostgreSQL relation
// locks. For a pending financial read, observe that exact admission statement
// instead of waiting for a projection SELECT that cannot yet be dispatched.
// Authority changes still occur after the initial owner observation and
// before the real transaction settles; command fixtures observe command SQL.
func blockedWalletReadAdmission[T any](t *testing.T, ctx context.Context, reader *sql.DB, lock *sql.Tx, run func(context.Context) T) <-chan T {
	t.Helper()
	var capacity int
	if err := lock.QueryRowContext(ctx, "SELECT pg_catalog.pg_size_bytes(current_setting('track_activity_query_size'))::integer - 1").Scan(&capacity); err != nil || capacity <= 0 {
		t.Fatal("native activity query capacity", capacity, err)
	}
	// Match the actual admission query, within the server's observable byte limit.
	prefix := wallet.RuntimeAdmissionSQL[:min(len(wallet.RuntimeAdmissionSQL), capacity)]
	return blockedWalletOperation(t, ctx, reader, lock, prefix, run)
}
func blockedWalletOperation[T any](t *testing.T, ctx context.Context, reader *sql.DB, lock *sql.Tx, statement string, run func(context.Context) T) <-chan T {
	t.Helper()
	var blocker int
	if err := lock.QueryRowContext(ctx, "SELECT pg_backend_pid()").Scan(&blocker); err != nil {
		t.Fatal(err)
	}
	observer, err := reader.Conn(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer observer.Close()
	operationCtx, cancelOperation := context.WithCancel(ctx)
	result := make(chan T, 1)
	finished := make(chan struct{})
	t.Cleanup(func() {
		cancelOperation()
		if err := lock.Rollback(); err != nil && !errors.Is(err, sql.ErrTxDone) {
			t.Error("fixture lock cleanup failed", err)
		}
		select {
		case <-finished:
		case <-time.After(2 * time.Second):
			t.Error("blocked wallet operation did not settle after cancellation")
		}
	})
	go func() {
		defer close(finished)
		result <- run(operationCtx)
	}()
	wait, cancelWait := context.WithTimeout(ctx, 2*time.Second)
	defer cancelWait()
	tick := time.NewTicker(10 * time.Millisecond)
	defer tick.Stop()
	for {
		var blocked bool
		err := observer.QueryRowContext(wait, `SELECT EXISTS (
			SELECT 1 FROM pg_catalog.pg_stat_activity
			WHERE usename=current_user AND datname=current_database()
			AND pid<>pg_backend_pid() AND state='active' AND wait_event_type='Lock'
			AND (query LIKE 'SELECT %' AND strpos(query,$1)>0 OR left(query,length($1))=$1)
			AND $2::integer=ANY(pg_catalog.pg_blocking_pids(pid)))`, statement, blocker).Scan(&blocked)
		if err != nil {
			cancelOperation()
			t.Fatalf("cannot observe actual wallet lock: %v", err)
		}
		if blocked {
			return result
		}
		select {
		case <-finished:
			cancelOperation()
			t.Fatal("wallet operation settled before reaching its actual fixture lock")
		case <-wait.Done():
			cancelOperation()
			t.Fatal("wallet operation did not reach its actual fixture lock")
		case <-tick.C:
		}
	}
}

func validWalletFixturePassword(password string) bool {
	return len(password) == 64 && strings.IndexFunc(password, func(r rune) bool {
		return !(r >= '0' && r <= '9' || r >= 'a' && r <= 'f')
	}) == -1
}

func TestWalletFixtureCredentialAdmission(t *testing.T) {
	for _, tc := range []struct {
		password string
		want     bool
	}{
		{strings.Repeat("a", 64), true},
		{strings.Repeat("0", 64), true},
		{"", false}, {"synthetic-only", false},
		{strings.Repeat("a", 63), false},
		{strings.Repeat("A", 64), false},
		{strings.Repeat("a", 63) + "@", false},
	} {
		if validWalletFixturePassword(tc.password) != tc.want {
			t.Fatal("incorrect disposable credential admission")
		}
	}
}

// Full owner tests and fresh admission probes share the native runner's
// ephemeral secret and cannot run against an externally connected database.
func requireWalletFixture(t *testing.T) string {
	t.Helper()
	password := os.Getenv("BTHWANI_CI_DISPOSABLE_PASSWORD")
	if os.Getenv("BTHWANI_ISOLATED_TEST_MODE") != "true" ||
		os.Getenv("PGHOSTADDR") != "" || os.Getenv("PGSERVICE") != "" ||
		!validWalletFixturePassword(password) {
		t.Fatal("wallet fixture requires the isolated ephemeral credential")
	}
	if _, err := os.Stat("/.dockerenv"); err != nil {
		t.Fatal("wallet fixture requires disposable Docker")
	}
	interfaces, err := net.Interfaces()
	if err != nil {
		t.Fatal("wallet fixture network unavailable")
	}
	loopback := false
	for _, iface := range interfaces {
		if iface.Flags&net.FlagUp == 0 {
			continue
		}
		if iface.Flags&net.FlagLoopback == 0 {
			t.Fatal("wallet fixture has an active external network")
		}
		loopback = true
	}
	if !loopback {
		t.Fatal("wallet fixture requires loopback")
	}
	return password
}

func walletFixtureDSN(role, database, password string) string {
	return "postgres://" + role + ":" + password + "@127.0.0.1:5432/" + database + "?sslmode=disable"
}

func assertWalletFixturePrincipal(t *testing.T, db *sql.DB, database, role, owner string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	var admitted bool
	err := db.QueryRowContext(ctx, `SELECT current_database()=$1 AND current_user=$2 AND session_user=current_user
	  AND pg_catalog.inet_server_addr()='127.0.0.1'::inet AND r.rolcanlogin
	  AND d.datdba=(SELECT oid FROM pg_catalog.pg_roles WHERE rolname=$3)
	  AND NOT (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls)
	  AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m WHERE m.member=r.oid OR m.roleid=r.oid)
	  FROM pg_catalog.pg_roles r JOIN pg_catalog.pg_database d ON d.datname=current_database()
	  WHERE r.rolname=current_user`, database, role, owner).Scan(&admitted)
	if err != nil || !admitted {
		t.Fatal("wallet fixture owner identity not established")
	}
}

func openTestDB(t *testing.T, dsn string) *sql.DB {
	t.Helper()
	db, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	return db
}

func executeFixture(t *testing.T, ctx context.Context, db *sql.DB, statement string, args ...any) {
	t.Helper()
	if _, err := db.ExecContext(ctx, statement, args...); err != nil {
		t.Fatal(err)
	}
}

// A PostgreSQL large object has an owner but no schema. It is a native
// disposable proof that revoking schema CREATE alone cannot exclude ownership.
// The exact object created by the test is removed by its actual owner.
func createFixtureOwnedObject(t *testing.T, ctx context.Context, db *sql.DB) func() {
	t.Helper()
	var oid int64
	if err := db.QueryRowContext(ctx, "SELECT pg_catalog.lo_create(0)::bigint").Scan(&oid); err != nil || oid <= 0 {
		t.Fatalf("disposable object creation failed: %v", err)
	}
	remove := func() {
		t.Helper()
		if oid == 0 {
			return
		}
		cleanup, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		var removed int
		if err := db.QueryRowContext(cleanup, "SELECT pg_catalog.lo_unlink($1::oid)", oid).Scan(&removed); err != nil || removed != 1 {
			t.Fatalf("disposable object cleanup failed: %v", err)
		}
		oid = 0
	}
	t.Cleanup(remove)
	return remove
}

func verifyRuntimeOwnershipDrift(t *testing.T, ctx context.Context, db *sql.DB) {
	t.Helper()
	if err := wallet.VerifyRuntimeAdmission(ctx, db); err != nil {
		t.Fatal("valid initial runtime rejected", err)
	}
	remove := createFixtureOwnedObject(t, ctx, db)
	if err := wallet.VerifyRuntimeAdmission(ctx, db); err == nil {
		t.Error("runtime admitted while owning an object outside its schema")
	}
	remove()
	if err := wallet.VerifyRuntimeAdmission(ctx, db); err != nil {
		t.Fatal("runtime did not recover after removing its disposable object", err)
	}
}

func assertSQLState(t *testing.T, err error, state string) {
	t.Helper()
	var postgres *pq.Error
	if !errors.As(err, &postgres) || string(postgres.Code) != state {
		t.Fatalf("expected SQLSTATE %s, got %v", state, err)
	}
}

func startIdentity(t *testing.T, ctx context.Context, binary, dsn, schema string) string {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := listener.Addr().String()
	_ = listener.Close()
	command := exec.CommandContext(ctx, binary)
	command.Env = []string{"BTHWANI_ISOLATED_TEST_MODE=true", "IDENTITY_DEV_LISTEN_ADDR=" + addr,
		"IDENTITY_DB_SCHEMA=" + schema, "IDENTITY_TEST_DATABASE_URL=" + dsn,
		"IDENTITY_ENABLE_ISOLATED_OPERATOR_PASSKEY_AUTH=true", "IDENTITY_OPERATOR_PASSKEY_RPID=localhost",
		"IDENTITY_OPERATOR_PASSKEY_ORIGINS=" + operatorBrowserOrigin, "IDENTITY_BROWSER_SESSION_ORIGIN=http://identity.bthwani.localhost:" + strconv.Itoa(listener.Addr().(*net.TCPAddr).Port)}
	if err = command.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = command.Process.Kill(); _ = command.Wait() })
	origin := "http://" + addr
	client := &http.Client{Timeout: 150 * time.Millisecond}
	for range 50 {
		response, err := client.Get(origin + "/health")
		if err == nil {
			_ = response.Body.Close()
			if response.StatusCode == 200 {
				return origin
			}
		}
		time.Sleep(40 * time.Millisecond)
	}
	t.Fatal("isolated Identity HTTP owner failed readiness")
	return ""
}

func readWallet(t *testing.T, ctx context.Context, origin, token, route string, status int) []byte {
	t.Helper()
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, origin+route, nil)
	if err != nil {
		t.Fatal(err)
	}
	request.Header.Set("Authorization", "Bearer "+token)
	request.Header.Set("X-Actor-ID", "other-wallet")
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	body, err := io.ReadAll(response.Body)
	if err != nil || response.StatusCode != status || response.Header.Get("Cache-Control") != "no-store" {
		t.Fatalf("wallet HTTP status=%d expected=%d err=%v body=%s", response.StatusCode, status, err, body)
	}
	return body
}

// Use the actual installed owner inventory, independently of the admission
// fingerprints. Replace each body while retaining signature, properties and ACLs.
func verifyFinancialRoutineDefinitions(t *testing.T, ctx context.Context, owner, reader *sql.DB, sandbox bool) {
	t.Helper()
	rows, err := owner.QueryContext(ctx, `SELECT p.oid::regprocedure::text, pg_catalog.pg_get_functiondef(p.oid),
		l.lanname, pg_catalog.pg_get_function_result(p.oid) FROM pg_catalog.pg_proc p
		JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace JOIN pg_catalog.pg_language l ON l.oid=p.prolang
		WHERE n.nspname='wlt' ORDER BY p.oid::regprocedure::text COLLATE "C"`)
	if err != nil {
		t.Fatal(err)
	}
	type routine struct{ signature, definition, language, result string }
	var routines []routine
	for rows.Next() {
		var r routine
		if err := rows.Scan(&r.signature, &r.definition, &r.language, &r.result); err != nil {
			rows.Close()
			t.Fatal(err)
		}
		isSandbox := strings.Contains(r.signature, ".apply_sandbox_") || strings.Contains(r.signature, ".read_sandbox_") || strings.Contains(r.signature, ".record_sandbox_") || strings.Contains(r.signature, ".reverse_sandbox_")
		if isSandbox == sandbox {
			routines = append(routines, r)
		}
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		t.Fatal(err)
	}
	rows.Close()
	if len(routines) == 0 {
		t.Fatal("empty financial routine inventory")
	}
	for _, r := range routines {
		t.Run(r.signature+" altered body", func(t *testing.T) {
			start := strings.Index(r.definition, "AS $")
			if start < 0 {
				t.Fatal("missing native routine body")
			}
			start += len("AS ")
			end := strings.Index(r.definition[start+1:], "$")
			if end < 0 {
				t.Fatal("missing native routine delimiter")
			}
			delimiter := r.definition[start : start+end+2]
			var body string
			switch r.language {
			case "plpgsql":
				if r.result == "trigger" {
					body = " BEGIN RETURN NULL; END; "
				} else {
					body = " BEGIN RAISE EXCEPTION 'fixture semantic drift'; END; "
				}
			case "sql":
				switch r.result {
				case "boolean":
					body = " SELECT true; "
				case "numeric":
					body = " SELECT 0::numeric; "
				default:
					t.Fatal("unexpected SQL routine result", r.result)
				}
			default:
				t.Fatal("unexpected owner routine language", r.language)
			}
			executeFixture(t, ctx, owner, r.definition[:start]+delimiter+body+delimiter)
			defer executeFixture(t, ctx, owner, r.definition)
			if err := wallet.VerifyRuntimeAdmission(ctx, reader); err == nil {
				t.Fatal("reader admitted altered financial routine")
			}
		})
		if err := wallet.VerifyRuntimeAdmission(ctx, reader); err != nil {
			t.Fatal("restored financial routine refused", r.signature, err)
		}
	}
}

// Read the native installed inventory independently of the admission contract.
// Preserve identities and grants while replacing each projection and its options.
func verifyFinancialProjectionDefinitions(t *testing.T, ctx context.Context, owner, reader *sql.DB) {
	t.Helper()
	rows, err := owner.QueryContext(ctx, `SELECT c.relname,pg_catalog.pg_get_viewdef(c.oid,false),
        COALESCE(c.reloptions @> ARRAY['security_barrier=true'],false)
		FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
		WHERE n.nspname='wlt' AND c.relkind='v' ORDER BY c.relname COLLATE "C"`)
	if err != nil {
		t.Fatal(err)
	}
	type projection struct {
		name, definition string
		barrier          bool
	}
	var views []projection
	for rows.Next() {
		var v projection
		if err := rows.Scan(&v.name, &v.definition, &v.barrier); err != nil {
			rows.Close()
			t.Fatal(err)
		}
		views = append(views, v)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		t.Fatal(err)
	}
	rows.Close()
	if len(views) == 0 {
		t.Fatal("empty financial projection inventory")
	}
	for _, v := range views {
		qualified := "wlt." + pq.QuoteIdentifier(v.name)
		t.Run(v.name+" altered projection", func(t *testing.T) {
			// The original query retains its output contract in the replacement,
			// but all genuine financial facts disappear from its result.
			original := strings.TrimSuffix(strings.TrimSpace(v.definition), ";")
			prefix := "CREATE OR REPLACE VIEW " + qualified
			if v.barrier {
				prefix += " WITH (security_barrier=true)"
			}
			prefix += " AS "
			executeFixture(t, ctx, owner, prefix+"SELECT * FROM ("+original+") AS fixture_projection WHERE false")
			defer executeFixture(t, ctx, owner, prefix+original)
			if err := wallet.VerifyRuntimeAdmission(ctx, reader); err == nil {
				t.Fatal("reader admitted changed financial projection")
			}
		})
		if err := wallet.VerifyRuntimeAdmission(ctx, reader); err != nil {
			t.Fatal("restored financial projection refused", v.name, err)
		}
		t.Run(v.name+" altered security options", func(t *testing.T) {
			executeFixture(t, ctx, owner, "ALTER VIEW "+qualified+" SET (security_invoker=true)")
			defer executeFixture(t, ctx, owner, "ALTER VIEW "+qualified+" RESET (security_invoker)")
			if err := wallet.VerifyRuntimeAdmission(ctx, reader); err == nil {
				t.Fatal("reader admitted changed financial projection security")
			}
		})
		if err := wallet.VerifyRuntimeAdmission(ctx, reader); err != nil {
			t.Fatal("restored projection options refused", v.name, err)
		}
	}

}

// Exercise the actual installed financial relations independently of the
// admission inventory, including owner-private objects attached to them.
func verifyFinancialRelationExecution(t *testing.T, ctx context.Context, owner, reader *sql.DB) {
	t.Helper()
	type relation struct{ name, kind string }
	rows, err := owner.QueryContext(ctx, `SELECT c.relname,c.relkind::text FROM pg_catalog.pg_class c
		JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
		WHERE n.nspname='wlt' AND c.relkind IN ('r','v') ORDER BY c.relname`)
	if err != nil {
		t.Fatal(err)
	}
	var relations []relation
	for rows.Next() {
		var r relation
		if err := rows.Scan(&r.name, &r.kind); err != nil {
			rows.Close()
			t.Fatal(err)
		}
		relations = append(relations, r)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		t.Fatal(err)
	}
	rows.Close()
	if len(relations) == 0 {
		t.Fatal("empty financial relation inventory")
	}
	executeFixture(t, ctx, owner, "CREATE FUNCTION wlt.fixture_skip_write() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END; $$")
	defer executeFixture(t, ctx, owner, "DROP FUNCTION wlt.fixture_skip_write()")
	executeFixture(t, ctx, owner, "CREATE TABLE wlt.fixture_detached ()")
	defer executeFixture(t, ctx, owner, "DROP TABLE wlt.fixture_detached")
	executeFixture(t, ctx, owner, "CREATE TRIGGER fixture_skip_write BEFORE INSERT ON wlt.fixture_detached FOR EACH ROW EXECUTE FUNCTION wlt.fixture_skip_write()")
	if err := wallet.VerifyRuntimeAdmission(ctx, reader); err != nil {
		t.Fatal("detached private owner objects refused", err)
	}
	check := func(name, change, restore string) {
		t.Helper()
		t.Run(name, func(t *testing.T) {
			executeFixture(t, ctx, owner, change)
			defer executeFixture(t, ctx, owner, restore)
			if err := wallet.VerifyRuntimeAdmission(ctx, reader); err == nil {
				t.Fatal("reader admitted nonbaseline financial execution path")
			}
		})
		if err := wallet.VerifyRuntimeAdmission(ctx, reader); err != nil {
			t.Fatal("restored financial relation refused", name, err)
		}
	}
	for _, r := range relations {
		q := "wlt." + pq.QuoteIdentifier(r.name)
		event := " BEFORE INSERT ON "
		if r.kind == "v" {
			event = " INSTEAD OF INSERT ON "
		}
		check(r.name+" extra trigger", "CREATE TRIGGER fixture_skip_write"+event+q+" FOR EACH ROW EXECUTE FUNCTION wlt.fixture_skip_write()", "DROP TRIGGER fixture_skip_write ON "+q)
		check(r.name+" extra rewrite rule", "CREATE RULE fixture_skip_write AS ON INSERT TO "+q+" DO INSTEAD NOTHING", "DROP RULE fixture_skip_write ON "+q)
		if r.kind == "r" {
			check(r.name+" enabled row security", "ALTER TABLE "+q+" ENABLE ROW LEVEL SECURITY", "ALTER TABLE "+q+" DISABLE ROW LEVEL SECURITY")
			check(r.name+" forced row security", "ALTER TABLE "+q+" FORCE ROW LEVEL SECURITY", "ALTER TABLE "+q+" NO FORCE ROW LEVEL SECURITY")
			check(r.name+" extra policy", "CREATE POLICY fixture_policy ON "+q+" USING (false)", "DROP POLICY fixture_policy ON "+q)
			check(r.name+" inherited private parent", "ALTER TABLE "+q+" INHERIT wlt.fixture_detached", "ALTER TABLE "+q+" NO INHERIT wlt.fixture_detached")
		}
	}
	check("private foreign key attached to financial journal", "CREATE TABLE wlt.fixture_foreign (funding_id text REFERENCES wlt.wallet_funding_journal(funding_id))", "DROP TABLE wlt.fixture_foreign")
}

// Validate the single ACL boundary even for objects which a previously
// parsed statement can still address after namespace USAGE is revoked.
func verifyFinancialNamespaceAdmission(t *testing.T, ctx context.Context, owner, reader, sandbox *sql.DB) {
	t.Helper()
	assertAdmitted := func() {
		t.Helper()
		if err := wallet.VerifyRuntimeAdmission(ctx, reader); err != nil {
			t.Fatal("restored application access refused", err)
		}
	}
	assertDenied := func(err error) {
		t.Helper()
		var pgerr *pq.Error
		if !errors.As(err, &pgerr) || pgerr.Code != "42501" {
			t.Fatal("expected native permission denial", err)
		}
	}
	check := func(name, grant, revoke string) {
		t.Helper()
		t.Run(name, func(t *testing.T) {
			executeFixture(t, ctx, owner, grant)
			defer executeFixture(t, ctx, owner, revoke)
			if err := wallet.VerifyRuntimeAdmission(ctx, reader); err == nil {
				t.Fatal("admitted excess application grant")
			}
		})
		assertAdmitted()
	}
	recipients := []struct {
		name string
		db   *sql.DB
	}{
		{"bthwani_wlt_runtime", reader}, {"bthwani_wlt_sandbox", sandbox}, {"PUBLIC", reader},
	}
	executeFixture(t, ctx, owner, "CREATE SCHEMA fixture_private")
	defer executeFixture(t, ctx, owner, "DROP SCHEMA fixture_private")
	for _, schema := range []string{"public", "fixture_private"} {
		q := pq.QuoteIdentifier(schema)
		table := q + ".fixture_money"
		view := q + ".fixture_projection"
		sequence := q + ".fixture_sequence"
		routine := q + ".fixture_read()"
		executeFixture(t, ctx, owner, "CREATE TABLE "+table+"(v integer); INSERT INTO "+table+" VALUES(47)")
		defer executeFixture(t, ctx, owner, "DROP TABLE "+table)
		executeFixture(t, ctx, owner, "CREATE VIEW "+view+" AS SELECT v FROM "+table)
		defer executeFixture(t, ctx, owner, "DROP VIEW "+view)
		executeFixture(t, ctx, owner, "CREATE SEQUENCE "+sequence)
		defer executeFixture(t, ctx, owner, "DROP SEQUENCE "+sequence)
		executeFixture(t, ctx, owner, "CREATE FUNCTION "+routine+" RETURNS integer LANGUAGE sql AS 'SELECT 47'")
		defer executeFixture(t, ctx, owner, "DROP FUNCTION "+routine)
		assertAdmitted()
		for _, recipient := range recipients {
			for _, privilege := range []string{
				"USAGE ON SCHEMA " + q, "CREATE ON SCHEMA " + q,
				"SELECT,UPDATE ON TABLE " + table, "SELECT(v),UPDATE(v) ON TABLE " + table,
				"SELECT ON TABLE " + view, "USAGE,SELECT,UPDATE ON SEQUENCE " + sequence,
				"EXECUTE ON FUNCTION " + routine,
			} {
				check(schema+" "+recipient.name+" "+privilege, "GRANT "+privilege+" TO "+recipient.name, "REVOKE "+privilege+" FROM "+recipient.name)
			}
			t.Run(schema+" prepared "+recipient.name, func(t *testing.T) {
				usage := "USAGE ON SCHEMA " + q
				read := "SELECT ON TABLE " + table
				executeFixture(t, ctx, owner, "GRANT "+usage+" TO "+recipient.name)
				defer executeFixture(t, ctx, owner, "REVOKE "+usage+" FROM "+recipient.name)
				executeFixture(t, ctx, owner, "GRANT "+read+" TO "+recipient.name)
				defer executeFixture(t, ctx, owner, "REVOKE "+read+" FROM "+recipient.name)
				// A single simple-query message can retain an already resolved
				// prepared statement across a concurrent namespace revocation.
				// Synchronize on the exact server-side lock, not a sleep.
				lock, err := owner.BeginTx(ctx, nil)
				if err != nil {
					t.Fatal(err)
				}
				defer lock.Rollback()
				const barrier = "SELECT pg_catalog.pg_advisory_xact_lock(420764)"
				if _, err := lock.ExecContext(ctx, barrier); err != nil {
					t.Fatal(err)
				}
				query := "PREPARE fixture_retained_read AS SELECT v FROM " + table +
					"; EXECUTE fixture_retained_read; " + barrier +
					"; EXECUTE fixture_retained_read; DEALLOCATE fixture_retained_read"
				done := blockedWalletOperation(t, ctx, recipient.db, lock, query, func(opCtx context.Context) error {
					_, err := recipient.db.ExecContext(opCtx, query)
					return err
				})
				executeFixture(t, ctx, owner, "REVOKE "+usage+" FROM "+recipient.name)
				var got int
				assertDenied(recipient.db.QueryRowContext(ctx, "SELECT v FROM "+table).Scan(&got))
				if err := wallet.VerifyRuntimeAdmission(ctx, reader); err == nil {
					t.Fatal("admission accepted surviving object grant")
				}
				if err := lock.Commit(); err != nil {
					t.Fatal(err)
				}
				if err := <-done; err != nil {
					t.Fatal("single-message prepared read did not survive namespace revocation", err)
				}
				executeFixture(t, ctx, owner, "REVOKE "+read+" FROM "+recipient.name)
				executeFixture(t, ctx, owner, "GRANT "+usage+" TO "+recipient.name)
				assertDenied(recipient.db.QueryRowContext(ctx, "SELECT v FROM "+table).Scan(&got))
			})
			assertAdmitted()
		}
	}
	// Large objects have no schema, so namespace checks cannot enforce their ACL.
	var oid int64
	if err := owner.QueryRowContext(ctx, "SELECT pg_catalog.lo_from_bytea(0,pg_catalog.convert_to('fixture','UTF8'))::bigint").Scan(&oid); err != nil || oid <= 0 {
		t.Fatal("large object fixture", oid, err)
	}
	defer executeFixture(t, ctx, owner, "SELECT pg_catalog.lo_unlink($1::oid)", oid)
	assertAdmitted()
	for _, recipient := range recipients {
		t.Run("large object "+recipient.name, func(t *testing.T) {
			grant := fmt.Sprintf("SELECT,UPDATE ON LARGE OBJECT %d", oid)
			executeFixture(t, ctx, owner, "GRANT "+grant+" TO "+recipient.name)
			defer executeFixture(t, ctx, owner, "REVOKE "+grant+" FROM "+recipient.name)
			var got string
			if err := recipient.db.QueryRowContext(ctx, "SELECT pg_catalog.convert_from(pg_catalog.lo_get($1::oid),'UTF8')", oid).Scan(&got); err != nil || got != "fixture" {
				t.Fatal("native object grant not established", got, err)
			}
			if err := wallet.VerifyRuntimeAdmission(ctx, reader); err == nil {
				t.Fatal("admitted schema-less data grant")
			}
		})
		var got string
		assertDenied(recipient.db.QueryRowContext(ctx, "SELECT pg_catalog.convert_from(pg_catalog.lo_get($1::oid),'UTF8')", oid).Scan(&got))
		assertAdmitted()
	}
}

// Use independent DDL against the actual owner baseline, rather than
// computing the expected admission result from the fingerprint implementation.
func verifyFinancialTableStructure(t *testing.T, ctx context.Context, owner, reader *sql.DB) {
	t.Helper()
	check := func(name, change, restore string) {
		t.Helper()
		t.Run(name, func(t *testing.T) {
			executeFixture(t, ctx, owner, change)
			defer executeFixture(t, ctx, owner, restore)
			if err := wallet.VerifyRuntimeAdmission(ctx, reader); err == nil {
				t.Fatal("reader admitted drift in financial table structure")
			}
		})
		if err := wallet.VerifyRuntimeAdmission(ctx, reader); err != nil {
			t.Fatal("restored table refused", name, err)
		}
	}
	rows, err := owner.QueryContext(ctx, "SELECT c.relname FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='wlt' AND c.relkind='r' ORDER BY c.relname")
	if err != nil {
		t.Fatal(err)
	}
	var tables []string
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			rows.Close()
			t.Fatal(err)
		}
		tables = append(tables, name)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		t.Fatal(err)
	}
	rows.Close()
	if len(tables) == 0 {
		t.Fatal("no owner tables")
	}
	for _, name := range tables {
		q := "wlt." + pq.QuoteIdentifier(name)
		check(name+" extra column", "ALTER TABLE "+q+" ADD COLUMN fixture_extra text", "ALTER TABLE "+q+" DROP COLUMN fixture_extra")
		check(name+" extra index", "CREATE INDEX fixture_extra ON "+q+" ((1))", "DROP INDEX wlt.fixture_extra")
	}
	check("posting instant default", "ALTER TABLE wlt.wallet_funding_journal ALTER COLUMN posted_at SET DEFAULT '2020-01-01T00:00:00Z'::timestamptz", "ALTER TABLE wlt.wallet_funding_journal ALTER COLUMN posted_at SET DEFAULT transaction_timestamp()")
	check("additional unique requirement", "CREATE UNIQUE INDEX fixture_extra ON wlt.wallet_funding_journal(actor_id)", "DROP INDEX wlt.fixture_extra")
	check("cash allocation generated expression", "ALTER TABLE wlt.order_payment_allocations ALTER COLUMN cash_yer SET EXPRESSION AS (0)", "ALTER TABLE wlt.order_payment_allocations ALTER COLUMN cash_yer SET EXPRESSION AS (total_yer-wallet_yer)")
	check("financial history access index", "DROP INDEX wlt.wallet_funding_actor", "CREATE INDEX wallet_funding_actor ON wlt.wallet_funding_journal(beneficiary_role,actor_id)")
	executeFixture(t, ctx, owner, "CREATE TABLE wlt.fixture_detached_with_check (v integer CHECK(v>0))")
	defer executeFixture(t, ctx, owner, "DROP TABLE wlt.fixture_detached_with_check")
	if err := wallet.VerifyRuntimeAdmission(ctx, reader); err != nil {
		t.Fatal("detached owner-private check refused", err)
	}
}

func verifyCoreJournalAdmission(t *testing.T, ctx context.Context, owner, reader *sql.DB) {
	t.Helper()
	var absent bool
	if err := owner.QueryRowContext(ctx, "SELECT to_regprocedure('wlt.apply_sandbox_wallet_funding(text,text,bigint,bigint,text,text,bigint)') IS NULL AND to_regprocedure('wlt.reverse_sandbox_wallet_funding(text,text,text)') IS NULL AND to_regprocedure('wlt.record_sandbox_captain_financial_relationship(text,bigint,text,text,text,text,bigint)') IS NULL AND to_regprocedure('wlt.read_sandbox_funding_status(text,text,bigint,text,text)') IS NULL").Scan(&absent); err != nil || !absent {
		t.Fatalf("core proof requires no sandbox command: %t %v", absent, err)
	}
	if err := wallet.VerifyRuntimeAdmission(ctx, reader); err != nil {
		t.Fatal("complete core baseline refused without sandbox commands", err)
	}
	for _, trigger := range []struct{ relation, name string }{
		{"captain_financial_relationship_events", "captain_financial_relationship_immutable"},
		{"captain_financial_relationship_events", "captain_financial_relationship_transition"},
		{"funding_intents", "captain_provider_intent_activation"},
		{"funding_intents", "funding_intents_immutable"},
		{"wallet_funding_journal", "wallet_funding_matches_intent"},
		{"wallet_funding_journal", "wallet_funding_immutable"},
		{"wallet_funding_journal", "wallet_funding_reversal_matches_original"},
		{"wallet_funding_journal", "wallet_funding_reservation_guard"},
		{"store_commercial_agreement_proposals", "commercial_proposal_immutable"},
		{"store_commercial_agreement_decisions", "commercial_decision_immutable"},
		{"order_payment_allocations", "order_payment_allocations_immutable"},
		{"order_payment_releases", "order_payment_releases_immutable"},
	} {
		table := "wlt." + trigger.relation
		name := trigger.name
		t.Run(name+" disabled", func(t *testing.T) {
			executeFixture(t, ctx, owner, "ALTER TABLE "+table+" DISABLE TRIGGER "+name)
			defer executeFixture(t, ctx, owner, "ALTER TABLE "+table+" ENABLE TRIGGER "+name)
			if err := wallet.VerifyRuntimeAdmission(ctx, reader); err == nil {
				t.Fatal("reader admitted without required enabled financial trigger")
			}
		})
		t.Run(name+" absent", func(t *testing.T) {
			executeFixture(t, ctx, owner, "ALTER TRIGGER "+name+" ON "+table+" RENAME TO fixture_missing_trigger")
			defer executeFixture(t, ctx, owner, "ALTER TRIGGER fixture_missing_trigger ON "+table+" RENAME TO "+name)
			if err := wallet.VerifyRuntimeAdmission(ctx, reader); err == nil {
				t.Fatal("reader admitted without required financial trigger")
			}
		})
	}
	for _, trigger := range []struct{ name, function string }{
		{"wallet_funding_matches_intent", "wlt.verify_funding_intent()"},
		{"wallet_funding_reversal_matches_original", "wlt.verify_funding_reversal()"},
		{"wallet_funding_reservation_guard", "wlt.guard_reserved_funding_reversal()"},
	} {
		t.Run(trigger.name+" wrong predicate", func(t *testing.T) {
			const table = "wlt.wallet_funding_journal"
			executeFixture(t, ctx, owner, "ALTER TRIGGER "+trigger.name+" ON "+table+" RENAME TO fixture_original_trigger")
			defer executeFixture(t, ctx, owner, "ALTER TRIGGER fixture_original_trigger ON "+table+" RENAME TO "+trigger.name)
			executeFixture(t, ctx, owner, "CREATE TRIGGER "+trigger.name+" BEFORE INSERT ON "+table+
				" FOR EACH ROW WHEN (false) EXECUTE FUNCTION "+trigger.function)
			defer executeFixture(t, ctx, owner, "DROP TRIGGER "+trigger.name+" ON "+table)
			if err := wallet.VerifyRuntimeAdmission(ctx, reader); err == nil {
				t.Fatal("reader admitted a reversal trigger with an ineffective predicate")
			}
		})
	}
	if err := wallet.VerifyRuntimeAdmission(ctx, reader); err != nil {
		t.Fatal("restored financial trigger baseline refused", err)
	}
	t.Run("funding timestamp domain", func(t *testing.T) {
		const insert = "INSERT INTO wlt.wallet_funding_journal(funding_id,actor_id,beneficiary_role,provider_id,provider_reference,amount_yer,provider_fee_yer,posted_at) VALUES('core-proof-time','core-proof-time-actor','customer','synthetic','core-proof-time',19,0,$1::timestamptz)"
		for _, tc := range []struct {
			name, stamp string
			valid       bool
		}{
			{"earliest valid", "0001-01-01T00:00:00.000001Z", true},
			{"latest valid", "9999-12-31T23:59:59.999999Z", true},
			{"normal microsecond", "2026-11-29T00:00:00.123456Z", true},
			{"zero instant", "0001-01-01T00:00:00Z", false},
			{"BC", "0001-12-31 23:59:59+00 BC", false},
			{"year 10000", "10000-01-01 00:00:00+00", false},
			{"infinity", "infinity", false},
			{"negative infinity", "-infinity", false},
		} {
			t.Run(tc.name, func(t *testing.T) {
				tx, err := owner.BeginTx(ctx, nil)
				if err != nil {
					t.Fatal(err)
				}
				defer tx.Rollback()
				if _, err := tx.ExecContext(ctx, fundingIntentFixture, "core-proof-time", "core-proof-time-actor", "SYNTHETIC", "synthetic", "core-proof-time", int64(19)); err != nil {
					t.Fatal(err)
				}
				_, err = tx.ExecContext(ctx, insert, tc.stamp)
				if !tc.valid {
					assertSQLState(t, err, "23514")
					return
				}
				if err != nil {
					t.Fatal(err)
				}
				var equal bool
				if err := tx.QueryRowContext(ctx, "SELECT posted_at=$1::timestamptz FROM wlt.wallet_funding_journal WHERE funding_id='core-proof-time'", tc.stamp).Scan(&equal); err != nil || !equal {
					t.Fatalf("funding instant changed: %t %v", equal, err)
				}
			})
		}
		var retained int
		if err := owner.QueryRowContext(ctx, "SELECT count(*) FROM wlt.wallet_funding_journal WHERE funding_id='core-proof-time'").Scan(&retained); err != nil || retained != 0 {
			t.Fatalf("timestamp fixture survived rollback: %d %v", retained, err)
		}
	})
	t.Run("actor byte domain", func(t *testing.T) {
		for _, tc := range []struct {
			name, actor string
			valid       bool
		}{
			{"ASCII127", strings.Repeat("a", 127), true},
			{"ASCII128", strings.Repeat("a", 128), true},
			{"ASCII129", strings.Repeat("a", 129), false},
			{"Arabic64", strings.Repeat("\u0628", 64), true},
			{"Arabic65", strings.Repeat("\u0628", 65), false},
			{"astral32", strings.Repeat("\U0001F600", 32), true},
			{"astral33", strings.Repeat("\U0001F600", 33), false},
			{"empty", "", false},
			{"BOM", "\uFEFFactor", true},
			{"interior space", "actor one", true},
			{"leading NBSP", "\u00A0actor", false},
			{"trailing EM space", "actor\u2003", false},
			{"C1 control", "a\u0085b", false},
			{"C0 control", "a\u001Fb", false},
		} {
			t.Run(tc.name, func(t *testing.T) {
				tx, err := owner.BeginTx(ctx, nil)
				if err != nil {
					t.Fatal(err)
				}
				defer tx.Rollback()
				if _, err := tx.ExecContext(ctx, "SAVEPOINT actor_intent"); err != nil {
					t.Fatal(err)
				}
				_, intentErr := tx.ExecContext(ctx, fundingIntentFixture, "actor-domain-check", tc.actor, "SYNTHETIC", "synthetic", "actor-domain-check", int64(1))
				if !tc.valid {
					assertSQLState(t, intentErr, "23514")
					if _, err := tx.ExecContext(ctx, "ROLLBACK TO SAVEPOINT actor_intent"); err != nil {
						t.Fatal(err)
					}
				} else if intentErr != nil {
					t.Fatal(intentErr)
				}
				var actor string
				err = tx.QueryRowContext(ctx, "INSERT INTO wlt.wallet_funding_journal(funding_id,actor_id,beneficiary_role,provider_id,provider_reference,amount_yer,provider_fee_yer) VALUES('actor-domain-check',$1,'customer','synthetic','actor-domain-check',1,0) RETURNING actor_id", tc.actor).Scan(&actor)
				if !tc.valid {
					assertSQLState(t, err, "23514")
					return
				}
				if err != nil || actor != tc.actor {
					t.Fatalf("actor changed: %q %v", actor, err)
				}
			})
		}
		var retained int
		if err := owner.QueryRowContext(ctx, "SELECT count(*) FROM wlt.wallet_funding_journal WHERE funding_id='actor-domain-check'").Scan(&retained); err != nil || retained != 0 {
			t.Fatalf("actor fixture survived rollback: %d %v", retained, err)
		}
	})
	// Inventory the actual freshly installed owner constraints independently
	// of the runtime allowlist. Every CHECK, primary, unique and foreign key
	// identity must be recognized, not merely the constraints with hand-picked names.
	type constraint struct{ relation, name, kind string }
	var constraints []constraint
	rows, err := owner.QueryContext(ctx, `SELECT t.relname,c.conname,c.contype::text
		FROM pg_catalog.pg_constraint c JOIN pg_catalog.pg_class t ON t.oid=c.conrelid
		JOIN pg_catalog.pg_namespace n ON n.oid=t.relnamespace
		WHERE n.nspname='wlt' AND c.contype IN ('c','p','u','f')
		ORDER BY t.relname,c.conname`)
	if err != nil {
		t.Fatal(err)
	}
	for rows.Next() {
		var item constraint
		if err := rows.Scan(&item.relation, &item.name, &item.kind); err != nil {
			rows.Close()
			t.Fatal(err)
		}
		constraints = append(constraints, item)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		t.Fatal(err)
	}
	rows.Close()
	if len(constraints) == 0 {
		t.Fatal("empty owner constraint inventory")
	}
	for _, check := range constraints {
		name := check.name
		t.Run(name+" absent", func(t *testing.T) {
			executeFixture(t, ctx, owner, "ALTER TABLE wlt."+check.relation+" RENAME CONSTRAINT "+name+" TO fixture_missing_check")
			defer executeFixture(t, ctx, owner, "ALTER TABLE wlt."+check.relation+" RENAME CONSTRAINT fixture_missing_check TO "+name)
			if err := wallet.VerifyRuntimeAdmission(ctx, reader); err == nil {
				t.Fatal("reader admitted without required financial constraint identity")
			}
		})
		if err := wallet.VerifyRuntimeAdmission(ctx, reader); err != nil {
			t.Fatal("restored financial constraint refused", err)
		}
		if check.kind != "c" {
			continue
		}
		for _, mode := range []string{"", "NOT ENFORCED", "NOT VALID"} {
			label := mode
			if label == "" {
				label = "wrong enforced expression"
			}
			t.Run(name+" "+label, func(t *testing.T) {
				// Keep the actual enforced constraint intact while testing a
				// catalog entry with the expected name but inadequate status.
				executeFixture(t, ctx, owner, "ALTER TABLE wlt."+check.relation+" RENAME CONSTRAINT "+name+" TO fixture_original_check")
				defer executeFixture(t, ctx, owner, "ALTER TABLE wlt."+check.relation+" RENAME CONSTRAINT fixture_original_check TO "+name)
				executeFixture(t, ctx, owner, "ALTER TABLE wlt."+check.relation+" ADD CONSTRAINT "+name+" CHECK (true) "+mode)
				defer executeFixture(t, ctx, owner, "ALTER TABLE wlt."+check.relation+" DROP CONSTRAINT "+name)
				if err := wallet.VerifyRuntimeAdmission(ctx, reader); err == nil {
					t.Fatal("reader admitted without enforced and validated journal check")
				}
			})
		}
	}
	// A single same-count replacement also proves that the admission is not
	// merely checking the inventory size or the presence of extra constraints.
	t.Run("same count financial fee replacement", func(t *testing.T) {
		const table = "ALTER TABLE wlt.wallet_funding_journal"
		const name = "wallet_funding_fee_domain"
		var original string
		if err := owner.QueryRowContext(ctx, "SELECT pg_get_constraintdef(oid,false) FROM pg_constraint WHERE conrelid='wlt.wallet_funding_journal'::regclass AND conname=$1", name).Scan(&original); err != nil {
			t.Fatal(err)
		}
		executeFixture(t, ctx, owner, table+" DROP CONSTRAINT "+name+"; "+table+" ADD CONSTRAINT "+name+" CHECK (true)")
		defer executeFixture(t, ctx, owner, table+" DROP CONSTRAINT "+name+"; "+table+" ADD CONSTRAINT "+name+" "+original)
		if err := wallet.VerifyRuntimeAdmission(ctx, reader); err == nil {
			t.Fatal("reader admitted an enforced and validated replacement of the same identity and count")
		}
	})
	if err := wallet.VerifyRuntimeAdmission(ctx, reader); err != nil {
		t.Fatal("restored financial fee expression refused", err)
	}
	verifyFinancialRoutineDefinitions(t, ctx, owner, reader, false)
	verifyFinancialProjectionDefinitions(t, ctx, owner, reader)
	verifyFinancialRelationExecution(t, ctx, owner, reader)
	verifyFinancialTableStructure(t, ctx, owner, reader)
	t.Run("financial unique key requires the actual columns", func(t *testing.T) {
		const table = "wlt.wallet_funding_journal"
		const key = "wallet_funding_journal_provider_id_provider_reference_key"
		executeFixture(t, ctx, owner, "ALTER TABLE "+table+" RENAME CONSTRAINT "+key+" TO fixture_original_key")
		defer executeFixture(t, ctx, owner, "ALTER TABLE "+table+" RENAME CONSTRAINT fixture_original_key TO "+key)
		executeFixture(t, ctx, owner, "ALTER TABLE "+table+" ADD CONSTRAINT "+key+" UNIQUE (funding_id,provider_reference)")
		defer executeFixture(t, ctx, owner, "ALTER TABLE "+table+" DROP CONSTRAINT "+key)
		if err := wallet.VerifyRuntimeAdmission(ctx, reader); err == nil {
			t.Fatal("reader admitted an unrelated unique key under the required name")
		}
	})
	for _, column := range []struct{ relation, name string }{
		{"wallet_funding_journal", "amount_yer"},
		{"wallet_funding_journal", "provider_fee_yer"},
		{"wallet_funding_journal", "beneficiary_role"},
		{"store_commercial_agreement_proposals", "change_reason"},
		{"store_commercial_agreement_decisions", "reason"},
		{"order_payment_allocations", "total_yer"},
		{"order_payment_releases", "reason"},
	} {
		t.Run(column.relation+"/"+column.name+" nullable", func(t *testing.T) {
			statement := "ALTER TABLE wlt." + column.relation + " ALTER COLUMN " + column.name
			executeFixture(t, ctx, owner, statement+" DROP NOT NULL")
			defer executeFixture(t, ctx, owner, statement+" SET NOT NULL")
			if err := wallet.VerifyRuntimeAdmission(ctx, reader); err == nil {
				t.Fatal("reader admitted a nullable required financial column")
			}
		})
		if err := wallet.VerifyRuntimeAdmission(ctx, reader); err != nil {
			t.Fatal("restored not-null constraint refused", err)
		}
	}
	if err := wallet.VerifyRuntimeAdmission(ctx, reader); err != nil {
		t.Fatal("restored complete core baseline refused", err)
	}
	// Direct owner fixture writes exercise the durable constraints, not an
	// alternate financial API. Roll back each synthetic case; no fixture
	// posting survives this proof or changes subsequent balances.
	const post = "INSERT INTO wlt.wallet_funding_journal(funding_id,actor_id,beneficiary_role,provider_id,provider_reference,amount_yer,provider_fee_yer,posted_at,reverses_funding_id) VALUES($1,$2,'customer',$3,$4,$5,0,$6,$7)"
	for _, tc := range []struct {
		name, actor, provider, reference, originalProvider, originalID string
		amount                                                         int64
		offset                                                         time.Duration
		want                                                           string
	}{
		{"valid exact reversal", "core-proof-actor", "sandbox-reversal", "core-proof-reference", "sandbox", "core-proof-original", 19, 0, ""},
		{"foreign actor", "core-proof-other", "sandbox-reversal", "core-proof-reference", "sandbox", "core-proof-original", 19, 0, "23514"},
		{"wrong amount", "core-proof-actor", "sandbox-reversal", "core-proof-reference", "sandbox", "core-proof-original", 20, 0, "23514"},
		{"wrong reference", "core-proof-actor", "sandbox-reversal", "core-proof-other", "sandbox", "core-proof-original", 19, 0, "23514"},
		{"not sandbox original", "core-proof-actor", "sandbox-reversal", "core-proof-reference", "synthetic", "core-proof-original", 19, 0, "23514"},
		{"wrong reversal provider", "core-proof-actor", "synthetic", "core-proof-reference", "sandbox", "core-proof-original", 19, 0, "23514"},
		{"missing original", "core-proof-actor", "sandbox-reversal", "core-proof-reference", "sandbox", "core-proof-missing", 19, 0, "23514"},
		{"reversal before original", "core-proof-actor", "sandbox-reversal", "core-proof-reference", "sandbox", "core-proof-original", 19, -time.Second, "23514"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tx, err := owner.BeginTx(ctx, nil)
			if err != nil {
				t.Fatal(err)
			}
			defer tx.Rollback()
			at := time.Now().UTC().Truncate(time.Microsecond)
			if _, err := tx.ExecContext(ctx, fundingIntentFixture, "core-proof-original", "core-proof-actor", "SYNTHETIC", tc.originalProvider, "core-proof-reference", int64(19)); err != nil {
				t.Fatal(err)
			}
			if _, err := tx.ExecContext(ctx, post, "core-proof-original", "core-proof-actor", tc.originalProvider, "core-proof-reference", int64(19), at, nil); err != nil {
				t.Fatal(err)
			}
			_, err = tx.ExecContext(ctx, post, "core-proof-reversal", tc.actor, tc.provider, tc.reference, tc.amount, at.Add(tc.offset), tc.originalID)
			if tc.want != "" {
				assertSQLState(t, err, tc.want)
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			var balance string
			var legs int
			if err := tx.QueryRowContext(ctx, "SELECT balance_yer::text FROM wlt.customer_wallet_balances WHERE actor_id='core-proof-actor'").Scan(&balance); err != nil || balance != "0" {
				t.Fatalf("core reversal balance=%s err=%v", balance, err)
			}
			if err := tx.QueryRowContext(ctx, "SELECT count(*) FROM wlt.wallet_funding_entries WHERE actor_id='core-proof-actor'").Scan(&legs); err != nil || legs != 4 {
				t.Fatalf("core reversal legs=%d err=%v", legs, err)
			}
		})
	}
	t.Run("gross net fee and exact reversal", func(t *testing.T) {
		tx, err := owner.BeginTx(ctx, nil)
		if err != nil {
			t.Fatal(err)
		}
		defer tx.Rollback()
		const post = `INSERT INTO wlt.wallet_funding_journal
			(funding_id,actor_id,beneficiary_role,provider_id,provider_reference,amount_yer,provider_fee_yer,reverses_funding_id)
			VALUES($1,'core-fee-actor','customer',$2,'core-fee-reference',17,$3,$4)`
		if _, err := tx.ExecContext(ctx, fundingIntentFixture, "core-fee-original", "core-fee-actor", "PROVIDER", "sandbox", "core-fee-reference", int64(17)); err != nil {
			t.Fatal(err)
		}
		if _, err := tx.ExecContext(ctx, post, "core-fee-original", "sandbox", 3, nil); err != nil {
			t.Fatal(err)
		}
		var legs string
		const projection = `SELECT string_agg(account||':'||side||':'||amount_yer, ',' ORDER BY account)
			FROM wlt.wallet_funding_entries WHERE funding_id=$1`
		if err := tx.QueryRowContext(ctx, projection, "core-fee-original").Scan(&legs); err != nil ||
			legs != "customer_wallet_liability:credit:17,funding_clearing:debit:14,platform_cash_in_provider_fee_expense:debit:3" {
			t.Fatalf("gross/net/fee posting=%q err=%v", legs, err)
		}
		var posted string
		if err := tx.QueryRowContext(ctx, "SELECT balance_yer::text FROM wlt.customer_wallet_balances WHERE actor_id='core-fee-actor'").Scan(&posted); err != nil || posted != "17" {
			t.Fatalf("gross beneficiary credit=%s err=%v", posted, err)
		}
		if _, err := tx.ExecContext(ctx, "SAVEPOINT bad_fee"); err != nil {
			t.Fatal(err)
		}
		_, err = tx.ExecContext(ctx, post, "core-fee-reversal", "sandbox-reversal", 2, "core-fee-original")
		assertSQLState(t, err, "23514")
		if _, err := tx.ExecContext(ctx, "ROLLBACK TO SAVEPOINT bad_fee"); err != nil {
			t.Fatal(err)
		}
		if _, err := tx.ExecContext(ctx, post, "core-fee-reversal", "sandbox-reversal", 3, "core-fee-original"); err != nil {
			t.Fatal(err)
		}
		if err := tx.QueryRowContext(ctx, projection, "core-fee-reversal").Scan(&legs); err != nil ||
			legs != "customer_wallet_liability:debit:17,funding_clearing:credit:14,platform_cash_in_provider_fee_expense:credit:3" {
			t.Fatalf("exact inverse posting=%q err=%v", legs, err)
		}
		if err := tx.QueryRowContext(ctx, "SELECT balance_yer::text FROM wlt.customer_wallet_balances WHERE actor_id='core-fee-actor'").Scan(&posted); err != nil || posted != "0" {
			t.Fatalf("reversed beneficiary balance=%s err=%v", posted, err)
		}
	})
	t.Run("fee requires explicit bounded amount", func(t *testing.T) {
		const prefix = "INSERT INTO wlt.wallet_funding_journal(funding_id,actor_id,beneficiary_role,provider_id,provider_reference,amount_yer"
		for _, tc := range []struct {
			name, tail, state string
			legs              string
		}{
			{"missing", ") VALUES('core-fee-domain','core-fee-actor','customer','synthetic','core-fee-domain',17)", "23502", ""},
			{"null", ",provider_fee_yer) VALUES('core-fee-domain','core-fee-actor','customer','synthetic','core-fee-domain',17,NULL)", "23502", ""},
			{"negative", ",provider_fee_yer) VALUES('core-fee-domain','core-fee-actor','customer','synthetic','core-fee-domain',17,-1)", "23514", ""},
			{"above gross", ",provider_fee_yer) VALUES('core-fee-domain','core-fee-actor','customer','synthetic','core-fee-domain',17,18)", "23514", ""},
			{"zero", ",provider_fee_yer) VALUES('core-fee-domain','core-fee-actor','customer','synthetic','core-fee-domain',17,0)", "", "customer_wallet_liability:credit:17,funding_clearing:debit:17"},
			{"entire gross", ",provider_fee_yer) VALUES('core-fee-domain','core-fee-actor','customer','synthetic','core-fee-domain',17,17)", "", "customer_wallet_liability:credit:17,platform_cash_in_provider_fee_expense:debit:17"},
		} {
			t.Run(tc.name, func(t *testing.T) {
				tx, err := owner.BeginTx(ctx, nil)
				if err != nil {
					t.Fatal(err)
				}
				defer tx.Rollback()
				if _, err := tx.ExecContext(ctx, fundingIntentFixture, "core-fee-domain", "core-fee-actor", "PROVIDER", "synthetic", "core-fee-domain", int64(17)); err != nil {
					t.Fatal(err)
				}
				_, err = tx.ExecContext(ctx, prefix+tc.tail)
				if tc.state != "" {
					assertSQLState(t, err, tc.state)
					return
				}
				if err != nil {
					t.Fatal(err)
				}
				var legs string
				if err := tx.QueryRowContext(ctx, `SELECT string_agg(account||':'||side||':'||amount_yer, ',' ORDER BY account)
					FROM wlt.wallet_funding_entries WHERE funding_id='core-fee-domain'`).Scan(&legs); err != nil || legs != tc.legs {
					t.Fatalf("boundary fee legs=%q want=%q err=%v", legs, tc.legs, err)
				}
			})
		}
	})
	var retained int
	if err := owner.QueryRowContext(ctx, "SELECT count(*) FROM wlt.wallet_funding_journal WHERE funding_id IN ('core-proof-original','core-proof-reversal','core-fee-original','core-fee-reversal','core-fee-domain')").Scan(&retained); err != nil || retained != 0 {
		t.Fatalf("core proof fixture survived rollback: %d %v", retained, err)
	}
	if !t.Failed() {
		t.Log("WLT_CORE_JOURNAL_ADMISSION_PASS no_sandbox_required=true trigger_denial=true required_checks_enforced=true funding_timestamp_domain=true reversal_identity_amount_reference_time=true rollback=true")
	}
}

func withoutRuntimeExecute(t *testing.T, ctx context.Context, owner *sql.DB, signature string, verify func()) {
	t.Helper()
	executeFixture(t, ctx, owner, "REVOKE EXECUTE ON FUNCTION "+signature+" FROM bthwani_wlt_runtime")
	defer executeFixture(t, ctx, owner, "GRANT EXECUTE ON FUNCTION "+signature+" TO bthwani_wlt_runtime")
	verify()
}
