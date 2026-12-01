package storeavailability

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/testfixture"
)

type recordingPolicyWriter struct {
	count      int
	lastActor  string
	lastChange CityPolicyChange
	err        error
}

func (writer *recordingPolicyWriter) ApplyCityPolicy(_ context.Context, actorID string, change CityPolicyChange) (CityPolicy, bool, error) {
	writer.count++
	writer.lastActor, writer.lastChange = actorID, change
	if writer.err != nil {
		return CityPolicy{}, false, writer.err
	}
	return CityPolicy{CityID: change.CityID, Version: change.ExpectedVersion + 1,
		MaxPauseSeconds: change.MaxPauseSeconds, MaxPreparationMinutes: change.MaxPreparationMinutes,
		ChangedByActor: actorID, ChangeReason: change.Reason, UpdatedAt: time.Now().UTC()}, false, nil
}

func TestCityPolicyWriterRequiresExactIdentityScopeAndCompleteChange(t *testing.T) {
	for _, tc := range []struct {
		name               string
		identity           IdentitySessions
		token, payload     string
		writerError        error
		wantStatus, writes int
	}{
		{"authorized zero values", policyTestIdentity{actor: VerifiedActor{Subject: "operator-one", Role: OperatorRole}}, "token", `{"operationId":"city-policyaaa","expectedVersion":0,"maxPauseSeconds":0,"maxPreparationMinutes":0,"reason":"Initial reviewed limits"}`, nil, 200, 1},
		{"operator not permitted", policyTestIdentity{actor: VerifiedActor{Subject: "operator-one", Role: OperatorRole}, permissionDenied: true}, "token", `{"operationId":"city-policyaaa","expectedVersion":0,"maxPauseSeconds":0,"maxPreparationMinutes":0,"reason":"Reviewed"}`, nil, 403, 0},
		{"merchant denied", policyTestIdentity{actor: VerifiedActor{Subject: "merchant-one", Role: MerchantRole}}, "token", `{"operationId":"city-policyaaa","expectedVersion":0,"maxPauseSeconds":0,"maxPreparationMinutes":0,"reason":"Reviewed"}`, nil, 403, 0},
		{"revoked token", policyTestIdentity{denied: true}, "token", `{"operationId":"city-policyaaa","expectedVersion":0,"maxPauseSeconds":0,"maxPreparationMinutes":0,"reason":"Reviewed"}`, nil, 401, 0},
		{"no bearer", policyTestIdentity{actor: VerifiedActor{Subject: "operator-one", Role: OperatorRole}}, "", `{"operationId":"city-policyaaa","expectedVersion":0,"maxPauseSeconds":0,"maxPreparationMinutes":0,"reason":"Reviewed"}`, nil, 401, 0},
		{"no expected version", policyTestIdentity{actor: VerifiedActor{Subject: "operator-one", Role: OperatorRole}}, "token", `{"operationId":"city-policyaaa","maxPauseSeconds":0,"maxPreparationMinutes":0,"reason":"Reviewed"}`, nil, 400, 0},
		{"no max pause", policyTestIdentity{actor: VerifiedActor{Subject: "operator-one", Role: OperatorRole}}, "token", `{"operationId":"city-policyaaa","expectedVersion":0,"maxPreparationMinutes":0,"reason":"Reviewed"}`, nil, 400, 0},
		{"no preparation", policyTestIdentity{actor: VerifiedActor{Subject: "operator-one", Role: OperatorRole}}, "token", `{"operationId":"city-policyaaa","expectedVersion":0,"maxPauseSeconds":0,"reason":"Reviewed"}`, nil, 400, 0},
		{"unsupported key", policyTestIdentity{actor: VerifiedActor{Subject: "operator-one", Role: OperatorRole}}, "token", `{"operationId":"city-policyaaa","expectedVersion":0,"maxPauseSeconds":0,"maxPreparationMinutes":0,"reason":"Reviewed","admin":true}`, nil, 400, 0},
		{"duplicate policy amount", policyTestIdentity{actor: VerifiedActor{Subject: "operator-one", Role: OperatorRole}}, "token", `{"operationId":"city-policyaaa","expectedVersion":0,"maxPauseSeconds":0,"MaxPauseSeconds":900,"maxPreparationMinutes":0,"reason":"Reviewed"}`, nil, 400, 0},
		{"invalid policy bounds", policyTestIdentity{actor: VerifiedActor{Subject: "operator-one", Role: OperatorRole}}, "token", `{"operationId":"city-policyaaa","expectedVersion":0,"maxPauseSeconds":31536001,"maxPreparationMinutes":0,"reason":"Reviewed"}`, nil, 400, 0},
		{"owner version conflict", policyTestIdentity{actor: VerifiedActor{Subject: "operator-one", Role: OperatorRole}}, "token", `{"operationId":"city-policyaaa","expectedVersion":3,"maxPauseSeconds":15,"maxPreparationMinutes":10,"reason":"Reviewed"}`, ErrPolicyVersionConflict, 409, 1},
		{"key reused", policyTestIdentity{actor: VerifiedActor{Subject: "operator-one", Role: OperatorRole}}, "token", `{"operationId":"city-policyaaa","expectedVersion":3,"maxPauseSeconds":15,"maxPreparationMinutes":10,"reason":"Reviewed"}`, ErrOperationConflict, 409, 1},
		{"unknown persisted write result", policyTestIdentity{actor: VerifiedActor{Subject: "operator-one", Role: OperatorRole}}, "token", `{"operationId":"city-policyaaa","expectedVersion":3,"maxPauseSeconds":15,"maxPreparationMinutes":10,"reason":"Reviewed"}`, ErrUnknownResult, 503, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			writer := &recordingPolicyWriter{err: tc.writerError}
			reader := &recordedCityPolicyReader{}
			h, err := NewCityPolicyHandler(tc.identity, reader, writer)
			if err != nil {
				t.Fatal(err)
			}
			req := httptest.NewRequest(http.MethodPatch, "/v1/operators/cities/city-a/store-availability-policy", bytes.NewBufferString(tc.payload))
			req.Header.Set("Content-Type", "application/json")
			if tc.token != "" {
				req.Header.Set("Authorization", "Bearer "+testfixture.Bearer(tc.token))
			}
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			if rec.Code != tc.wantStatus || writer.count != tc.writes || reader.reads != 0 {
				t.Fatalf("status=%d want=%d writes=%d wantWrites=%d reads=%d body=%s", rec.Code, tc.wantStatus, writer.count, tc.writes, reader.reads, rec.Body.String())
			}
			if rec.Header().Get("Cache-Control") != "no-store" {
				t.Fatal("policy response is cacheable")
			}
			if tc.wantStatus == 200 {
				var reply struct {
					Policy CityPolicy `json:"policy"`
					Replay bool       `json:"replay"`
				}
				if err = json.Unmarshal(rec.Body.Bytes(), &reply); err != nil || reply.Policy.Version != 1 || reply.Policy.MaxPauseSeconds != 0 || reply.Replay {
					t.Fatalf("bad policy writer readback: %+v %v", reply, err)
				}
				if writer.lastActor != "operator-one" || writer.lastChange.CityID != "city-a" {
					t.Fatal("unverified actor/city used")
				}
			}
		})
	}
}
func TestCityPolicyWriterCannotAdmitNilWriterOrAdditionalWriters(t *testing.T) {
	id := policyTestIdentity{actor: VerifiedActor{Subject: "operator-one", Role: OperatorRole}}
	reader := &recordedCityPolicyReader{}
	if _, err := NewCityPolicyHandler(id, reader, (CityPolicyWriter)(nil)); !errors.Is(err, ErrPolicyUnavailable) {
		t.Fatalf("nil writer admitted %v", err)
	}
	if _, err := NewCityPolicyHandler(id, reader, &recordingPolicyWriter{}, &recordingPolicyWriter{}); !errors.Is(err, ErrPolicyUnavailable) {
		t.Fatalf("duplicate writers admitted %v", err)
	}
}

type fulfillmentTransportIdentity struct {
	resolves, permissions                 int
	secondActor                           string
	secondResolveErr, secondPermissionErr error
}

func (i *fulfillmentTransportIdentity) ResolveCurrentSession(_ context.Context, token string) (VerifiedActor, error) {
	i.resolves++
	if token != testfixture.Bearer("verified") {
		return VerifiedActor{}, ErrUnauthorized
	}
	if i.resolves == 2 {
		if i.secondResolveErr != nil {
			return VerifiedActor{}, i.secondResolveErr
		}
		if i.secondActor != "" {
			return VerifiedActor{Subject: i.secondActor, Role: OperatorRole}, nil
		}
	}
	return VerifiedActor{Subject: "operator-a", Role: OperatorRole}, nil
}

func (i *fulfillmentTransportIdentity) RequireOperatorPermission(_ context.Context, token, actor, permission string) error {
	i.permissions++
	if token != testfixture.Bearer("verified") || permission != "platform_policies" || (actor != "operator-a" && actor != i.secondActor) {
		return ErrForbidden
	}
	if i.permissions == 2 {
		return i.secondPermissionErr
	}
	return nil
}

type fulfillmentTransportOwner struct {
	recordedCityPolicyReader
	reads, writes                            int
	city, relation, actor, operation, reason string
	expected                                 int64
	modes                                    []string
	readErr, writeErr                        error
	replay                                   bool
	projection                               *CityFulfillmentPolicy
}

func (o *fulfillmentTransportOwner) ReadCityFulfillmentPolicy(_ context.Context, city, relation string) (CityFulfillmentPolicy, error) {
	o.reads++
	o.city, o.relation = city, relation
	if o.readErr != nil {
		return CityFulfillmentPolicy{}, o.readErr
	}
	if o.projection != nil {
		return *o.projection, nil
	}
	at := time.Date(2026, 11, 30, 0, 0, 0, 0, time.UTC)
	return CityFulfillmentPolicy{CityID: city, Relation: relation, Version: 2, AllowedModes: []string{"CUSTOMER_PICKUP"}, ChangedByActor: "operator-a", Reason: "Reviewed limits", UpdatedAt: &at}, nil
}

func (o *fulfillmentTransportOwner) ApplyCityFulfillmentPolicy(_ context.Context, actor, city, relation, operation string, expected int64, modes []string, reason string) (CityFulfillmentPolicy, bool, error) {
	o.writes++
	o.actor, o.city, o.relation, o.operation, o.expected, o.modes, o.reason = actor, city, relation, operation, expected, modes, reason
	if o.writeErr != nil {
		return CityFulfillmentPolicy{}, false, o.writeErr
	}
	if o.projection != nil {
		return *o.projection, o.replay, nil
	}
	at := time.Date(2026, 11, 30, 0, 0, 0, 0, time.UTC)
	return CityFulfillmentPolicy{CityID: city, Relation: relation, Version: expected + 1, AllowedModes: modes, ChangedByActor: actor, Reason: reason, UpdatedAt: &at}, o.replay, nil
}

// These tests exercise the HTTP contract without a database. The existing
// TestRealCustomerCartPostgres suite separately proves durable owner behavior.
func TestFulfillmentPolicyTransportContract(t *testing.T) {
	const path = "/v1/operators/cities/city-a/fulfillment-policy/DIRECT"
	const command = `{"operationId":"mode-policy-001","expectedVersion":2,"allowedModes":[],"reason":"Reviewed limits"}`
	for _, tc := range []struct {
		name, method, suffix, body, token, contentType, encoding string
		identity                                                 fulfillmentTransportIdentity
		owner                                                    fulfillmentTransportOwner
		status, reads, writes, resolves, permissions             int
	}{
		{name: "read", method: "GET", token: "verified", status: 200, reads: 1, resolves: 2, permissions: 2},
		{name: "read anonymous", method: "GET", status: 401},
		{name: "read revoked", method: "GET", token: "verified", identity: fulfillmentTransportIdentity{secondResolveErr: ErrUnauthorized}, status: 401, reads: 1, resolves: 2, permissions: 1},
		{name: "read permission revoked", method: "GET", token: "verified", identity: fulfillmentTransportIdentity{secondPermissionErr: ErrForbidden}, status: 403, reads: 1, resolves: 2, permissions: 2},
		{name: "read actor changed", method: "GET", token: "verified", identity: fulfillmentTransportIdentity{secondActor: "operator-b"}, status: 403, reads: 1, resolves: 2, permissions: 2},
		{name: "read identity unavailable", method: "GET", token: "verified", identity: fulfillmentTransportIdentity{secondResolveErr: ErrIdentityUnavailable}, status: 503, reads: 1, resolves: 2, permissions: 1},
		{name: "read owner unavailable", method: "GET", token: "verified", owner: fulfillmentTransportOwner{readErr: ErrPolicyUnavailable}, status: 503, reads: 1, resolves: 2, permissions: 2},
		{name: "read body forbidden", method: "GET", token: "verified", body: "{}", status: 400, resolves: 1, permissions: 1},
		{name: "read empty query forbidden", method: "GET", token: "verified", suffix: "?", status: 400},
		{name: "read query forbidden", method: "GET", token: "verified", suffix: "?actorId=other", status: 400},
		{name: "head forbidden", method: "HEAD", token: "verified", status: 405},
		{name: "write explicit deny all", method: "PATCH", token: "verified", body: command, contentType: "application/json", status: 200, writes: 1, resolves: 3, permissions: 3},
		{name: "write replay", method: "PATCH", token: "verified", body: command, contentType: "application/json", owner: fulfillmentTransportOwner{replay: true}, status: 200, writes: 1, resolves: 3, permissions: 3},
		{name: "write actor changed", method: "PATCH", token: "verified", body: command, contentType: "application/json", identity: fulfillmentTransportIdentity{secondActor: "operator-b"}, status: 403, resolves: 2, permissions: 2},
		{name: "write permission revoked", method: "PATCH", token: "verified", body: command, contentType: "application/json", identity: fulfillmentTransportIdentity{secondPermissionErr: ErrForbidden}, status: 403, resolves: 2, permissions: 2},
		{name: "write session revoked", method: "PATCH", token: "verified", body: command, contentType: "application/json", identity: fulfillmentTransportIdentity{secondResolveErr: ErrUnauthorized}, status: 401, resolves: 2, permissions: 1},
		{name: "write duplicate key", method: "PATCH", token: "verified", contentType: "application/json", body: `{"operationId":"mode-policy-001","expectedVersion":2,"ExpectedVersion":3,"allowedModes":[],"reason":"Reviewed limits"}`, status: 400, resolves: 1, permissions: 1},
		{name: "write missing modes", method: "PATCH", token: "verified", contentType: "application/json", body: `{"operationId":"mode-policy-001","expectedVersion":2,"reason":"Reviewed limits"}`, status: 400, resolves: 1, permissions: 1},
		{name: "write null modes", method: "PATCH", token: "verified", contentType: "application/json", body: `{"operationId":"mode-policy-001","expectedVersion":2,"allowedModes":null,"reason":"Reviewed limits"}`, status: 400, resolves: 1, permissions: 1},
		{name: "write wrong media", method: "PATCH", token: "verified", body: command, contentType: "text/plain", status: 400, resolves: 1, permissions: 1},
		{name: "write encoded body", method: "PATCH", token: "verified", body: command, contentType: "application/json", encoding: "gzip", status: 400, resolves: 1, permissions: 1},
		{name: "write stale version", method: "PATCH", token: "verified", body: command, contentType: "application/json", owner: fulfillmentTransportOwner{writeErr: ErrPolicyVersionConflict}, status: 409, writes: 1, resolves: 3, permissions: 3},
		{name: "write conflicting receipt", method: "PATCH", token: "verified", body: command, contentType: "application/json", owner: fulfillmentTransportOwner{writeErr: ErrOperationConflict}, status: 409, writes: 1, resolves: 3, permissions: 3},
		{name: "write unknown result", method: "PATCH", token: "verified", body: command, contentType: "application/json", owner: fulfillmentTransportOwner{writeErr: ErrUnknownResult}, status: 503, writes: 1, resolves: 3, permissions: 3},
	} {
		t.Run(tc.name, func(t *testing.T) {
			identity, owner := tc.identity, tc.owner
			handler, err := NewCityPolicyHandler(&identity, &owner, &recordingPolicyWriter{})
			if err != nil {
				t.Fatal(err)
			}
			req := httptest.NewRequest(tc.method, path+tc.suffix, bytes.NewBufferString(tc.body))
			if tc.token != "" {
				req.Header.Set("Authorization", "Bearer "+testfixture.Bearer(tc.token))
			}
			if tc.contentType != "" {
				req.Header.Set("Content-Type", tc.contentType)
			}
			if tc.encoding != "" {
				req.Header.Set("Content-Encoding", tc.encoding)
			}
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, req)
			if rec.Code != tc.status || owner.reads != tc.reads || owner.writes != tc.writes || identity.resolves != tc.resolves || identity.permissions != tc.permissions {
				t.Fatalf("status=%d reads=%d writes=%d resolves=%d permissions=%d; expected %d/%d/%d/%d/%d", rec.Code, owner.reads, owner.writes, identity.resolves, identity.permissions, tc.status, tc.reads, tc.writes, tc.resolves, tc.permissions)
			}
			if rec.Header().Get("Cache-Control") != "no-store" {
				t.Fatal("policy response cacheable")
			}
			if tc.status != 200 && bytes.Contains(rec.Body.Bytes(), []byte("allowedModes")) {
				t.Fatal("policy data exposed on failure")
			}
			if tc.reads+tc.writes > 0 && (owner.city != "city-a" || owner.relation != "DIRECT") {
				t.Fatal("wrong owner scope")
			}
			if tc.writes > 0 && (owner.actor != "operator-a" || owner.operation != "mode-policy-001" || owner.expected != 2 || owner.modes == nil || len(owner.modes) != 0 || owner.reason != "Reviewed limits") {
				t.Fatal("owner command changed")
			}
			if tc.status == 200 {
				if tc.method == "GET" {
					var result CityFulfillmentPolicy
					if err := json.Unmarshal(rec.Body.Bytes(), &result); err != nil || result.CityID != "city-a" || result.Relation != "DIRECT" || result.Version != 2 || len(result.AllowedModes) != 1 || result.AllowedModes[0] != "CUSTOMER_PICKUP" {
						t.Fatalf("invalid policy readback: %+v %v", result, err)
					}
				} else {
					var result struct {
						Policy CityFulfillmentPolicy `json:"policy"`
						Replay bool                  `json:"replay"`
					}
					if err := json.Unmarshal(rec.Body.Bytes(), &result); err != nil || result.Policy.Version != 3 || result.Policy.AllowedModes == nil || len(result.Policy.AllowedModes) != 0 || result.Replay != owner.replay {
						t.Fatalf("invalid policy receipt: %+v %v", result, err)
					}
				}
			}
		})
	}
}

func TestFulfillmentPolicyExactProjection(t *testing.T) {
	const path = "/v1/operators/cities/city-a/fulfillment-policy/DIRECT"
	const command = `{"operationId":"mode-policy-001","expectedVersion":2,"allowedModes":["CUSTOMER_PICKUP"],"reason":"Reviewed limits"}`
	at := time.Date(2026, 11, 30, 0, 0, 0, 0, time.UTC)
	valid := CityFulfillmentPolicy{CityID: "city-a", Relation: "DIRECT", Version: 2, AllowedModes: []string{"CUSTOMER_PICKUP"}, ChangedByActor: "operator-a", Reason: "Reviewed limits", UpdatedAt: &at}
	request := func(t *testing.T, p CityFulfillmentPolicy, method, body string, want int) {
		t.Helper()
		identity := &fulfillmentTransportIdentity{}
		owner := &fulfillmentTransportOwner{projection: &p}
		handler, err := NewCityPolicyHandler(identity, owner, &recordingPolicyWriter{})
		if err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequest(method, path, bytes.NewBufferString(body))
		req.Header.Set("Authorization", "Bearer "+testfixture.Bearer("verified"))
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code != want {
			t.Errorf("%s status=%d want=%d body=%s", method, rec.Code, want, rec.Body.String())
		}
		if want != 200 && bytes.Contains(rec.Body.Bytes(), []byte("allowedModes")) {
			t.Error("invalid policy leaked")
		}
	}
	request(t, valid, "GET", "", 200)
	committed := valid
	committed.Version = 3
	request(t, committed, "PATCH", command, 200)
	absent := CityFulfillmentPolicy{CityID: "city-a", Relation: "DIRECT", AllowedModes: []string{}}
	request(t, absent, "GET", "", 200)
	denied := valid
	denied.AllowedModes = []string{}
	request(t, denied, "GET", "", 200)
	for name, alter := range map[string]func(*CityFulfillmentPolicy){
		"foreign city":         func(p *CityFulfillmentPolicy) { p.CityID = "city-b" },
		"foreign relation":     func(p *CityFulfillmentPolicy) { p.Relation = "MARKETPLACE" },
		"negative version":     func(p *CityFulfillmentPolicy) { p.Version = -1 },
		"unsafe version":       func(p *CityFulfillmentPolicy) { p.Version = 9007199254740992 },
		"absent with metadata": func(p *CityFulfillmentPolicy) { p.Version = 0 },
		"null modes":           func(p *CityFulfillmentPolicy) { p.AllowedModes = nil },
		"duplicate modes":      func(p *CityFulfillmentPolicy) { p.AllowedModes = []string{"CUSTOMER_PICKUP", "CUSTOMER_PICKUP"} },
		"unknown mode":         func(p *CityFulfillmentPolicy) { p.AllowedModes = []string{"UNKNOWN"} },
		"noncanonical order":   func(p *CityFulfillmentPolicy) { p.AllowedModes = []string{"CUSTOMER_PICKUP", "BTHWANI_CAPTAIN"} },
		"missing actor":        func(p *CityFulfillmentPolicy) { p.ChangedByActor = "" },
		"invalid actor":        func(p *CityFulfillmentPolicy) { p.ChangedByActor = "operator\u0001" },
		"blank reason":         func(p *CityFulfillmentPolicy) { p.Reason = " " },
		"untrimmed reason":     func(p *CityFulfillmentPolicy) { p.Reason = " Reviewed limits" },
		"control reason":       func(p *CityFulfillmentPolicy) { p.Reason = "review\u0001" },
		"missing timestamp":    func(p *CityFulfillmentPolicy) { p.UpdatedAt = nil },
		"zero timestamp":       func(p *CityFulfillmentPolicy) { v := time.Time{}; p.UpdatedAt = &v },
	} {
		t.Run(name, func(t *testing.T) { bad := valid; alter(&bad); request(t, bad, "GET", "", 503) })
	}
	for name, alter := range map[string]func(*CityFulfillmentPolicy){
		"wrong version": func(p *CityFulfillmentPolicy) { p.Version = 4 },
		"wrong actor":   func(p *CityFulfillmentPolicy) { p.ChangedByActor = "operator-b" },
		"wrong reason":  func(p *CityFulfillmentPolicy) { p.Reason = "Other" },
		"wrong modes":   func(p *CityFulfillmentPolicy) { p.AllowedModes = []string{} },
	} {
		t.Run(name, func(t *testing.T) { bad := committed; alter(&bad); request(t, bad, "PATCH", command, 503) })
	}
}

func TestPolicyWritersRejectInvalidActorBeforeDatabase(t *testing.T) {
	db, err := sql.Open("postgres", "postgres://synthetic@127.0.0.1:1/unused?sslmode=disable")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	owner, err := NewPostgresPolicySource(db, "dsh_test_policy_actor")
	if err != nil {
		t.Fatal(err)
	}
	for _, actor := range []string{"operator\u0001", "operator\x00x", "operator\u0085actor"} {
		t.Run(actor, func(t *testing.T) {
			_, _, err := owner.ApplyCityPolicy(context.Background(), actor, CityPolicyChange{CityID: "city-a", OperationID: "policy-actor-001", Reason: "Synthetic"})
			if !errors.Is(err, ErrInvalidChange) {
				t.Errorf("operational owner admission: %v", err)
			}
			_, _, err = owner.ApplyCityDeliveryPolicy(context.Background(), actor, "city-a", "delivery-actor-001", 0, 100, []DistanceBand{{RatePerKmMinor: 100}}, "Synthetic")
			if !errors.Is(err, ErrInvalidChange) {
				t.Errorf("delivery owner admission: %v", err)
			}
		})
	}
}

func TestFulfillmentReasonWireAdmission(t *testing.T) {
	const path = "/v1/operators/cities/city-a/fulfillment-policy/DIRECT"
	for _, tc := range []struct {
		name, reason, normalized string
		status                   int
	}{
		{"raw limit", " " + strings.Repeat("ع", 298) + " ", strings.Repeat("ع", 298), 200},
		{"supplementary limit", strings.Repeat("😀", 300), strings.Repeat("😀", 300), 200},
		{"raw over limit", " " + strings.Repeat("ع", 299) + " ", "", 400},
		{"padding over limit", strings.Repeat(" ", 300) + "x", "", 400},
		{"blank", "\u0085 \t", "", 400},
		{"interior control", "a\u0085b", "", 400},
		{"edge whitespace", "\u0085review\t", "review", 200},
	} {
		t.Run(tc.name, func(t *testing.T) {
			identity, owner := &fulfillmentTransportIdentity{}, &fulfillmentTransportOwner{}
			handler, err := NewCityPolicyHandler(identity, owner, &recordingPolicyWriter{})
			if err != nil {
				t.Fatal(err)
			}
			body, err := json.Marshal(map[string]any{"operationId": "mode-policy-001", "expectedVersion": 2, "allowedModes": []string{}, "reason": tc.reason})
			if err != nil {
				t.Fatal(err)
			}
			req := httptest.NewRequest(http.MethodPatch, path, bytes.NewReader(body))
			req.Header.Set("Authorization", "Bearer "+testfixture.Bearer("verified"))
			req.Header.Set("Content-Type", "application/json")
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, req)
			if rec.Code != tc.status {
				t.Errorf("status=%d want=%d body=%s", rec.Code, tc.status, rec.Body.String())
			}
			if tc.status == 400 {
				if owner.writes != 0 {
					t.Error("invalid reason dispatched")
				}
				var source *PostgresPolicySource
				_, _, err := source.ApplyCityFulfillmentPolicy(context.Background(), "operator-a", "city-a", "DIRECT", "mode-policy-001", 2, []string{}, tc.reason)
				if !errors.Is(err, ErrInvalidChange) {
					t.Errorf("direct owner rejection: %v", err)
				}
			} else if owner.writes != 1 || owner.reason != tc.normalized {
				t.Error("canonical reason not dispatched")
			}
		})
	}
}

type policyPublicationIdentity struct {
	fulfillmentTransportIdentity
	withdrawal string
}

func (i *policyPublicationIdentity) ResolveCurrentSession(ctx context.Context, token string) (VerifiedActor, error) {
	actor, err := i.fulfillmentTransportIdentity.ResolveCurrentSession(ctx, token)
	if err != nil || i.resolves < 3 {
		return actor, err
	}
	switch i.withdrawal {
	case "session":
		return VerifiedActor{}, ErrUnauthorized
	case "unavailable":
		return VerifiedActor{}, ErrIdentityUnavailable
	case "actor":
		return VerifiedActor{Subject: "operator-b", Role: OperatorRole}, nil
	}
	return actor, nil
}

func (i *policyPublicationIdentity) RequireOperatorPermission(ctx context.Context, token, actor, permission string) error {
	if i.resolves >= 3 && i.withdrawal == "grant" {
		return ErrForbidden
	}
	return i.fulfillmentTransportIdentity.RequireOperatorPermission(ctx, token, actor, permission)
}

func TestCityPolicyCommandPublication(t *testing.T) {
	for _, surface := range []string{"operational", "fulfillment", "delivery"} {
		for _, withdrawal := range []string{"none", "session", "grant", "actor", "unavailable"} {
			t.Run(surface+"/"+withdrawal, func(t *testing.T) {
				id := &policyPublicationIdentity{withdrawal: withdrawal}
				id.secondActor = "operator-a"
				writer := &recordingPolicyWriter{}
				fulfillment := &fulfillmentTransportOwner{replay: true}
				delivery := &deliveryPolicyWriteFixture{}
				var reader CityPolicyReader = &recordedCityPolicyReader{}
				path := "/v1/operators/cities/city-a/store-availability-policy"
				body := "{\"operationId\":\"city-policy-001\",\"expectedVersion\":0,\"maxPauseSeconds\":0,\"maxPreparationMinutes\":0,\"reason\":\"Reviewed\"}"
				switch surface {
				case "fulfillment":
					reader = fulfillment
					path = "/v1/operators/cities/city-a/fulfillment-policy/DIRECT"
					body = "{\"operationId\":\"mode-policy-001\",\"expectedVersion\":2,\"allowedModes\":[],\"reason\":\"Reviewed limits\"}"
				case "delivery":
					reader = delivery
					path = "/v1/operators/cities/sanaa/delivery-policy"
					body = "{\"operationId\":\"delivery-001\",\"expectedVersion\":2,\"radiusMetres\":18000,\"distanceBands\":[{\"upToMeters\":null,\"ratePerKmMinor\":300}],\"reason\":\"Reviewed\"}"
				}
				handler, err := NewCityPolicyHandler(id, reader, writer)
				if err != nil {
					t.Fatal(err)
				}
				req := httptest.NewRequest(http.MethodPatch, path, strings.NewReader(body))
				req.Header.Set("Authorization", "Bearer "+testfixture.Bearer("verified"))
				req.Header.Set("Content-Type", "application/json")
				rec := httptest.NewRecorder()
				handler.ServeHTTP(rec, req)
				want := http.StatusOK
				if withdrawal != "none" {
					want = http.StatusServiceUnavailable
				}
				if rec.Code != want || writer.count+fulfillment.writes+delivery.writes != 1 {
					t.Fatalf("status=%d want=%d writes=%d body=%s", rec.Code, want, writer.count+fulfillment.writes+delivery.writes, rec.Body.String())
				}
				if rec.Header().Get("Cache-Control") != "no-store" {
					t.Fatal("cacheable result")
				}
				if want == 503 && (!strings.Contains(rec.Body.String(), "OPERATION_RESULT_UNKNOWN") || strings.Contains(rec.Body.String(), "\"policy\"")) {
					t.Fatal("disclosed or misclassified committed outcome")
				}
				if id.resolves != 3 {
					t.Fatalf("expected three current-session checks, got %d", id.resolves)
				}
			})
		}
	}
}

func TestCityPolicyReadDecisionPublication(t *testing.T) {
	for _, tc := range []struct {
		name, method, path, body string
		reader                   CityPolicyReader
	}{
		{"operational error", "GET", "/v1/operators/cities/city-a/store-availability-policy", "", &recordedCityPolicyReader{err: ErrPolicyUnavailable}},
		{"fulfillment error", "GET", "/v1/operators/cities/city-a/fulfillment-policy/DIRECT", "", &fulfillmentTransportOwner{readErr: ErrPolicyUnavailable}},
		{"delivery stale preview", "POST", "/v1/operators/cities/sanaa/delivery-policy/preview", "{\"expectedVersion\":1,\"radiusMetres\":18000,\"distanceMetres\":1000,\"distanceBands\":[{\"upToMeters\":null,\"ratePerKmMinor\":300}]}", &deliveryProjectionOwner{policy: CityDeliveryPolicy{CityID: "sanaa", Version: 2, RadiusMetres: 18000, UpdatedAt: time.Now().UTC(), DistanceBands: []DistanceBand{{RatePerKmMinor: 300}}}}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			id := &fulfillmentTransportIdentity{secondPermissionErr: ErrForbidden}
			h, err := NewCityPolicyHandler(id, tc.reader)
			if err != nil {
				t.Fatal(err)
			}
			req := httptest.NewRequest(tc.method, tc.path, strings.NewReader(tc.body))
			req.Header.Set("Authorization", "Bearer "+testfixture.Bearer("verified"))
			req.Header.Set("Content-Type", "application/json")
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			if rec.Code != 403 || id.resolves != 2 {
				t.Fatalf("private owner decision released: %d %s", rec.Code, rec.Body.String())
			}
		})
	}
}
