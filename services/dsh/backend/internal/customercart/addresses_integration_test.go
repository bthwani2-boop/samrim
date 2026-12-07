package customercart

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/customeraddress"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/testfixture"
)

func verifyAddressesOnRealPostgres(t *testing.T, ctx context.Context, db *sql.DB, schema string, h http.Handler, sessions *testfixture.CustomerSession) {
	t.Helper()
	run := func(method, path, actor string, input any, want int) []byte {
		t.Helper()
		var body []byte
		if input != nil {
			body, _ = json.Marshal(input)
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, testfixture.CustomerRequest(method, path, actor, body))
		if w.Code != want {
			t.Fatalf("address %s %s status=%d want=%d body=%s", method, path, w.Code, want, w.Body.String())
		}
		return w.Body.Bytes()
	}
	path := "/v1/addresses/" + testfixture.CustomerAddressID
	input := testfixture.CustomerAddressInput()
	var created customeraddress.AddressResult
	if err := json.Unmarshal(run("PUT", path, "customer-a", input, 200), &created); err != nil || created.Replay || created.ActorID != "customer-a" || created.Address.Version != 1 {
		t.Fatalf("create: %+v %v", created, err)
	}
	var replay customeraddress.AddressResult
	if err := json.Unmarshal(run("PUT", path, "customer-a", input, 200), &replay); err != nil || !replay.Replay || replay.Address != created.Address {
		t.Fatalf("replay: %+v %v", replay, err)
	}
	var page customeraddress.AddressPage
	if err := json.Unmarshal(run("GET", "/v1/addresses", "customer-b", nil, 200), &page); err != nil || len(page.Items) != 0 || page.ActorID != "customer-b" {
		t.Fatal("cross-actor read")
	}
	input["expectedVersion"] = 1
	input["label"] = "عنوان محدث"
	run("PUT", path, "customer-b", input, 409)
	var updated customeraddress.AddressResult
	if err := json.Unmarshal(run("PUT", path, "customer-a", input, 200), &updated); err != nil || updated.Address.Version != 2 || updated.Address.Label != "عنوان محدث" {
		t.Fatal("update failed")
	}
	input["label"] = "stale overwrite"
	run("PUT", path, "customer-a", input, 409)
	input["expectedVersion"] = 2
	input["cityId"] = "unknown-city"
	run("PUT", path, "customer-a", input, 404)
	input["cityId"] = "sanaa"
	input["label"] = "ack-lost"
	// Commit is independent of the response being delivered; exact retry retains version.
	b, _ := json.Marshal(input)
	ack := &closedAck{header: make(http.Header)}
	h.ServeHTTP(ack, testfixture.CustomerRequest("PUT", path, "customer-a", b))
	if ack.status != 200 {
		t.Fatal("write did not reach lost acknowledgement")
	}
	if err := json.Unmarshal(run("PUT", path, "customer-a", input, 200), &replay); err != nil || !replay.Replay || replay.Address.Version != 3 {
		t.Fatal("lost acknowledgement duplicate")
	}
	// Competing edits against the same version: one succeeds and one conflicts.
	statuses := make(chan int, 2)
	for _, label := range []string{"concurrent-a", "concurrent-b"} {
		go func(label string) {
			change := testfixture.CustomerAddressInput()
			change["expectedVersion"] = 3
			change["label"] = label
			data, _ := json.Marshal(change)
			w := httptest.NewRecorder()
			h.ServeHTTP(w, testfixture.CustomerRequest("PUT", path, "customer-a", data))
			statuses <- w.Code
		}(label)
	}
	a, z := <-statuses, <-statuses
	if !((a == 200 && z == 409) || (a == 409 && z == 200)) {
		t.Fatalf("competing edits: %d %d", a, z)
	}
	var count, version int
	if err := db.QueryRowContext(ctx, "SELECT count(*),max(version) FROM "+schema+".customer_addresses WHERE actor_id='customer-a' AND id=$1", testfixture.CustomerAddressID).Scan(&count, &version); err != nil || count != 1 || version != 4 {
		t.Fatalf("durable readback %d %d %v", count, version, err)
	}
	for n := 2; n <= 21; n++ {
		fullAddress := testfixture.CustomerAddressInput()
		fullAddress["label"] = strings.Repeat("<", 80)
		fullAddress["details"] = strings.Repeat("<", 300)
		run("PUT", fmt.Sprintf("/v1/addresses/addr-%032x", n), "customer-a", fullAddress, 200)
	}
	firstPage := run("GET", "/v1/addresses", "customer-a", nil, 200)
	// Native Go response encoding escapes HTML-sensitive text. The complete
	// valid page exceeds the former SDK text ceiling but fits the contract.
	if len(firstPage) <= 32*1024 || len(firstPage) > 128*1024 {
		t.Fatalf("full address page outside expected response budget: %d", len(firstPage))
	}
	if err := json.Unmarshal(firstPage, &page); err != nil || len(page.Items) != 20 || page.NextCursor == "" {
		t.Fatal("first page")
	}
	cursor := page.NextCursor
	page = customeraddress.AddressPage{}
	if err := json.Unmarshal(run("GET", "/v1/addresses?after="+cursor, "customer-a", nil, 200), &page); err != nil || len(page.Items) != 1 || page.NextCursor != "" {
		t.Fatal("second page")
	}
	secondPageAddress := "/v1/addresses/" + page.Items[0].ID
	var read struct {
		ActorID string                  `json:"actorId"`
		Address customeraddress.Address `json:"address"`
	}
	if err := json.Unmarshal(run("GET", secondPageAddress, "customer-a", nil, 200), &read); err != nil || read.ActorID != "customer-a" || read.Address != page.Items[0] {
		t.Fatalf("targeted later-page address read: %+v %v", read, err)
	}
	foreign := run("GET", secondPageAddress, "customer-b", nil, 404)
	missing := run("GET", "/v1/addresses/addr-ffffffffffffffffffffffffffffffff", "customer-b", nil, 404)
	if !bytes.Equal(foreign, missing) {
		t.Fatal("address lookup distinguishes foreign and missing records")
	}
	sessions.SetRevoked(true)
	run("GET", secondPageAddress, "customer-a", nil, 401)
	run("GET", "/v1/addresses", "customer-a", nil, 401)
	run("PUT", path, "customer-a", input, 401)
	sessions.SetRevoked(false)
}
