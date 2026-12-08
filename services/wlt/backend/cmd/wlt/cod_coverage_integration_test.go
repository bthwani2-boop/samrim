package main

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/bthwani2-boop/samrim/services/wlt/backend/internal/wallet"
)

// Isolated WLT owner proof for Captain physical COD coverage, atomic hold,
// pre-collection release, once-only collection debit, and reversal protection.
func verifyCaptainCodCoverage(t *testing.T, ctx context.Context, owner, reader *sql.DB) {
	t.Helper()
	const (
		reserveSQL = "SELECT wlt.reserve_captain_cod_coverage($1,$2,$3,$4,$5,$6)"
		releaseSQL = "SELECT wlt.release_captain_cod_hold($1,$2,$3,$4)"
		debitSQL   = "SELECT wlt.debit_captain_cod_collection($1,$2,$3)"
	)
	reserve := func(db *sql.DB, assignment, order, captain, store string, total, cash int64) (string, error) {
		var state string
		err := db.QueryRowContext(ctx, reserveSQL, assignment, order, captain, store, total, cash).Scan(&state)
		return state, err
	}
	release := func(db *sql.DB, assignment, captain, op, reason string) (string, error) {
		var state string
		err := db.QueryRowContext(ctx, releaseSQL, assignment, captain, op, reason).Scan(&state)
		return state, err
	}
	debit := func(db *sql.DB, assignment, captain, op string) (string, error) {
		var state string
		err := db.QueryRowContext(ctx, debitSQL, assignment, captain, op).Scan(&state)
		return state, err
	}
	assertCover := func(captain, posted, held, debited, available string) {
		t.Helper()
		var gotPosted, gotHeld, gotDebited, gotAvail string
		err := reader.QueryRowContext(ctx, `SELECT posted_personal_funding_yer::text,
			active_cod_hold_yer::text, debited_cod_yer::text, available_cod_cover_yer::text
			FROM wlt.captain_cod_coverage WHERE actor_id = $1`, captain).
			Scan(&gotPosted, &gotHeld, &gotDebited, &gotAvail)
		if err != nil || gotPosted != posted || gotHeld != held || gotDebited != debited || gotAvail != available {
			t.Fatalf("captain %s cover: got (%s,%s,%s,%s) want (%s,%s,%s,%s): %v",
				captain, gotPosted, gotHeld, gotDebited, gotAvail, posted, held, debited, available, err)
		}
	}
	assertState := func(assignment, wantState string) {
		t.Helper()
		var got string
		err := reader.QueryRowContext(ctx,
			"SELECT state FROM wlt.captain_cod_hold_readback WHERE assignment_id = $1", assignment).Scan(&got)
		if err != nil || got != wantState {
			t.Fatalf("hold %s state: got %q want %q: %v", assignment, got, wantState, err)
		}
	}

	const captain = "captain-cod-active"
	const inactiveCaptain = "captain-cod-inactive"
	terms := strings.Repeat("b", 64)

	// Fund active Captain with 1000 YER personal funding (sandbox provider so we can test reversal guard).
	executeFixture(t, ctx, owner, `INSERT INTO wlt.captain_financial_relationship_events
		(actor_id,revision,operation_id,action,terms_digest,performed_by,dsh_standing_version) VALUES
		($1,1,'cod-rel-propose-1','PROPOSE',$2,'operator-fin-1',NULL),
		($1,2,'cod-rel-accept-1','ACCEPT',$2,$1,1),
		($1,3,'cod-rel-activate-1','ACTIVATE',$2,'operator-fin-2',NULL)`, captain, terms)
	executeFixture(t, ctx, owner, `INSERT INTO wlt.funding_intents
		(intent_id,actor_id,purpose,evidence_kind,provider_id,provider_reference,amount_yer,currency,relationship_revision)
		VALUES ('cod-fund-0001',$1,'CAPTAIN_BALANCE_FUNDING','SYNTHETIC','sandbox','cod-ref-0001',1000,'YER',NULL)`, captain)
	executeFixture(t, ctx, owner, `INSERT INTO wlt.wallet_funding_journal
		(funding_id,actor_id,beneficiary_role,provider_id,provider_reference,amount_yer,provider_fee_yer,currency)
		VALUES ('cod-fund-0001',$1,'captain','sandbox','cod-ref-0001',1000,0,'YER')`, captain)
	assertCover(captain, "1000", "0", "0", "1000")

	// Least-privilege runtime role cannot invoke COD mutation commands.
	if _, err := reserve(reader, "assign-denied-1", "order-denied-1", captain, "store-a", 100, 100); err == nil {
		t.Fatal("runtime role reserved COD coverage")
	} else {
		assertSQLState(t, err, "42501")
	}
	if _, err := release(reader, "assign-denied-1", captain, "rel-denied-1", "denied"); err == nil {
		t.Fatal("runtime role released COD hold")
	} else {
		assertSQLState(t, err, "42501")
	}
	if _, err := debit(reader, "assign-denied-1", captain, "deb-denied-1"); err == nil {
		t.Fatal("runtime role debited COD collection")
	} else {
		assertSQLState(t, err, "42501")
	}

	// Inactive Captain financial relationship is rejected.
	if _, err := reserve(owner, "assign-inactive-1", "order-inactive-1", inactiveCaptain, "store-a", 100, 100); err == nil {
		t.Fatal("inactive captain reserved COD coverage")
	} else {
		assertSQLState(t, err, "23514")
	}

	// Prepaid-only (cash=0) and invalid amounts are rejected by the COD hold boundary.
	for _, bad := range []struct{ total, cash int64 }{{100, 0}, {100, -1}, {100, 101}, {0, 0}, {-5, 5}} {
		if _, err := reserve(owner, "assign-bad-amt", "order-bad-amt", captain, "store-a", bad.total, bad.cash); err == nil {
			t.Fatalf("invalid COD amounts admitted: %+v", bad)
		} else {
			assertSQLState(t, err, "23514")
		}
	}

	// Strict > order_total_yer boundary: equal (1000 == 1000) is REJECTED even when cash_yer is 100.
	if _, err := reserve(owner, "assign-eq-total", "order-eq-total", captain, "store-a", 1000, 100); err == nil {
		t.Fatal("equal coverage == order_total_yer admitted")
	} else {
		assertSQLState(t, err, "23514")
	}
	if _, err := reserve(owner, "assign-gt-total", "order-gt-total", captain, "store-a", 1001, 50); err == nil {
		t.Fatal("insufficient coverage < order_total_yer admitted")
	} else {
		assertSQLState(t, err, "23514")
	}

	// Mixed order (total 999, cash 300): strictly greater (1000 > 999) succeeds and reserves 100% of cash_yer (300) only.
	if state, err := reserve(owner, "assign-mixed-01", "order-mixed-01", captain, "store-a", 999, 300); err != nil || state != "HELD" {
		t.Fatalf("mixed COD hold: %s %v", state, err)
	}
	assertCover(captain, "1000", "300", "0", "700")
	assertState("assign-mixed-01", "HELD")

	// Exact replay returns REPLAYED; changed payload raises 23505; second active hold on same order raises 23505.
	if state, err := reserve(owner, "assign-mixed-01", "order-mixed-01", captain, "store-a", 999, 300); err != nil || state != "REPLAYED" {
		t.Fatalf("COD hold replay: %s %v", state, err)
	}
	if _, err := reserve(owner, "assign-mixed-01", "order-mixed-01", captain, "store-a", 999, 301); err == nil {
		t.Fatal("conflicting hold payload admitted")
	} else {
		assertSQLState(t, err, "23505")
	}
	if _, err := reserve(owner, "assign-mixed-02", "order-mixed-01", captain, "store-a", 600, 100); err == nil {
		t.Fatal("duplicate active hold on same order admitted")
	} else {
		assertSQLState(t, err, "23505")
	}

	// Funding reversal guard rejects reversing the 1000 YER funding while 300 YER is held (available = 700 < 1000).
	if _, err := owner.ExecContext(ctx, `INSERT INTO wlt.wallet_funding_journal
		(funding_id,actor_id,beneficiary_role,provider_id,provider_reference,amount_yer,provider_fee_yer,currency,reverses_funding_id)
		VALUES ('cod-rev-blocked-1',$1,'captain','sandbox-reversal','cod-ref-0001',1000,0,'YER','cod-fund-0001')`, captain); err == nil {
		t.Fatal("funding reversal succeeded while COD hold active")
	} else {
		assertSQLState(t, err, "23514")
	}

	// Pre-collection release restores cover to 1000 and allows reassignment of the same order.
	if state, err := release(owner, "assign-mixed-01", captain, "cod-rel-op-01", "reassigned before pickup"); err != nil || state != "RELEASED" {
		t.Fatalf("COD hold release: %s %v", state, err)
	}
	assertCover(captain, "1000", "0", "0", "1000")
	assertState("assign-mixed-01", "RELEASED")
	if state, err := release(owner, "assign-mixed-01", captain, "cod-rel-op-01", "reassigned before pickup"); err != nil || state != "REPLAYED" {
		t.Fatalf("COD release replay: %s %v", state, err)
	}
	if _, err := release(owner, "assign-mixed-01", captain, "cod-rel-op-02", "reassigned before pickup"); err == nil {
		t.Fatal("conflicting release payload admitted")
	} else {
		assertSQLState(t, err, "23505")
	}
	// Released hold cannot be debited; replaying reserve returns RELEASED without reviving the hold.
	if _, err := debit(owner, "assign-mixed-01", captain, "cod-deb-after-rel"); err == nil {
		t.Fatal("released hold debited")
	} else {
		assertSQLState(t, err, "23514")
	}
	if state, err := reserve(owner, "assign-mixed-01", "order-mixed-01", captain, "store-a", 999, 300); err != nil || state != "RELEASED" {
		t.Fatalf("released hold resurrected: %s %v", state, err)
	}

	// Concurrent competing holds for the same Captain (available 1000): two orders of total 600, cash 600 cannot both win.
	type raceResult struct {
		state string
		err   error
	}
	results := make(chan raceResult, 2)
	var wg sync.WaitGroup
	for _, pair := range [][2]string{{"assign-race-01", "order-race-01"}, {"assign-race-02", "order-race-02"}} {
		wg.Add(1)
		go func(assignment, order string) {
			defer wg.Done()
			st, err := reserve(owner, assignment, order, captain, "store-a", 600, 600)
			results <- raceResult{st, err}
		}(pair[0], pair[1])
	}
	wg.Wait()
	close(results)
	heldCount, rejectedCount := 0, 0
	for r := range results {
		if r.err == nil && r.state == "HELD" {
			heldCount++
		} else {
			assertSQLState(t, r.err, "23514")
			rejectedCount++
		}
	}
	if heldCount != 1 || rejectedCount != 1 {
		t.Fatalf("concurrent COD race: held=%d rejected=%d want 1/1", heldCount, rejectedCount)
	}
	assertCover(captain, "1000", "600", "0", "400")

	// Find which assignment won and debit it once.
	var winner string
	if err := reader.QueryRowContext(ctx,
		"SELECT assignment_id FROM wlt.captain_cod_hold_readback WHERE captain_actor_id = $1 AND state = 'HELD'",
		captain).Scan(&winner); err != nil {
		t.Fatalf("locate winning hold: %v", err)
	}
	if state, err := debit(owner, winner, captain, "cod-debit-op-01"); err != nil || state != "DEBITED" {
		t.Fatalf("COD debit: %s %v", state, err)
	}
	assertCover(captain, "1000", "0", "600", "400")
	assertState(winner, "DEBITED")

	// Replay debit returns REPLAYED; conflicting op raises 23505; release after debit is rejected.
	if state, err := debit(owner, winner, captain, "cod-debit-op-01"); err != nil || state != "REPLAYED" {
		t.Fatalf("COD debit replay: %s %v", state, err)
	}
	if _, err := debit(owner, winner, captain, "cod-debit-op-02"); err == nil {
		t.Fatal("conflicting debit operation admitted")
	} else {
		assertSQLState(t, err, "23505")
	}
	if _, err := release(owner, winner, captain, "cod-rel-after-deb", "late cancel"); err == nil {
		t.Fatal("release admitted after COD debit")
	} else {
		assertSQLState(t, err, "23514")
	}
	// Debited order cannot receive a new hold or second debit.
	var debitedOrder string
	if err := reader.QueryRowContext(ctx,
		"SELECT order_id FROM wlt.captain_cod_hold_readback WHERE assignment_id = $1", winner).Scan(&debitedOrder); err != nil {
		t.Fatal(err)
	}
	if _, err := reserve(owner, "assign-second-debit", debitedOrder, captain, "store-a", 100, 100); err == nil {
		t.Fatal("second hold admitted on already-debited order")
	} else {
		assertSQLState(t, err, "23505")
	}
	// Funding reversal guard still blocks reversing the 1000 YER funding because 600 YER was debited (available = 400 < 1000).
	if _, err := owner.ExecContext(ctx, `INSERT INTO wlt.wallet_funding_journal
		(funding_id,actor_id,beneficiary_role,provider_id,provider_reference,amount_yer,provider_fee_yer,currency,reverses_funding_id)
		VALUES ('cod-rev-blocked-2',$1,'captain','sandbox-reversal','cod-ref-0001',1000,0,'YER','cod-fund-0001')`, captain); err == nil {
		t.Fatal("funding reversal succeeded after COD debit")
	} else {
		assertSQLState(t, err, "23514")
	}

	// Prove real HTTP readback via wallet.NewHandler against live PostgreSQL 18 views
	// (debited state, released state, cross-actor non-disclosure, and zero-funding Captain).
	tokenA := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{7}, 32))
	tokenB := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{8}, 32))
	identityStub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		actor := captain
		if r.Header.Get("Authorization") == "Bearer "+tokenB {
			actor = inactiveCaptain
		}
		fmt.Fprintf(w, `{"actorId":%q,"role":"captain","sessionExpiresAt":%q}`, actor, time.Now().Add(time.Minute).UTC().Format(time.RFC3339Nano))
	}))
	defer identityStub.Close()
	dshStub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(200) }))
	defer dshStub.Close()
	handler, err := wallet.NewHandler(reader, identityStub.URL, dshStub.URL, false, "", "")
	if err != nil {
		t.Fatalf("NewHandler: %v", err)
	}
	getJSON := func(bearer, path string) map[string]any {
		t.Helper()
		req := httptest.NewRequest(http.MethodGet, path, nil)
		req.Header.Set("Authorization", "Bearer "+bearer)
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code != 200 {
			t.Fatalf("GET %s: status=%d body=%s", path, rec.Code, rec.Body.String())
		}
		var out map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
			t.Fatalf("GET %s json: %v", path, err)
		}
		return out
	}
	covA := getJSON(tokenA, "/v1/captains/me/cod-coverage")
	if covA["postedPersonalFundingYer"] != "1000" || covA["activeCodHoldYer"] != "0" ||
		covA["debitedCodYer"] != "600" || covA["availableCodCoverYer"] != "400" {
		t.Fatalf("unexpected HTTP COD coverage for active captain: %+v", covA)
	}
	covB := getJSON(tokenB, "/v1/captains/me/cod-coverage")
	if covB["postedPersonalFundingYer"] != "0" || covB["availableCodCoverYer"] != "0" {
		t.Fatalf("unexpected HTTP COD coverage for zero-funding captain: %+v", covB)
	}
	holdA := getJSON(tokenA, "/v1/captains/me/cod-holds/"+winner)
	holdObj, ok := holdA["hold"].(map[string]any)
	if !ok || holdObj["state"] != "DEBITED" || holdObj["cashYer"] != "600" {
		t.Fatalf("unexpected HTTP COD hold readback for owner: %+v", holdA)
	}
	holdForeign := getJSON(tokenB, "/v1/captains/me/cod-holds/"+winner)
	if holdForeign["hold"] != nil {
		t.Fatalf("foreign captain observed another captain's COD hold: %+v", holdForeign)
	}
}
