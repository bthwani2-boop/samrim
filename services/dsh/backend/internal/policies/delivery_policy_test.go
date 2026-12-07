package policies

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/storeaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/testfixture"
)

type deliveryPolicyTestReader struct {
	recordedCityPolicyReader
	readsDelivery int
	fail          bool
}

func (r *deliveryPolicyTestReader) ReadCityDeliveryPolicy(_ context.Context, city string) (CityDeliveryPolicy, error) {
	r.readsDelivery++
	if r.fail {
		return CityDeliveryPolicy{}, storeaccess.ErrPolicyUnavailable
	}
	return CityDeliveryPolicy{CityID: city, Version: 2, RadiusMetres: 30000, UpdatedAt: time.Date(2026, 11, 24, 0, 0, 0, 0, time.UTC)}, nil
}

type deliveryProjectionOwner struct {
	recordedCityPolicyReader
	policy CityDeliveryPolicy
}

func (o deliveryProjectionOwner) ReadCityDeliveryPolicy(context.Context, string) (CityDeliveryPolicy, error) {
	return o.policy, nil
}
func (o deliveryProjectionOwner) ApplyCityDeliveryPolicy(context.Context, string, string, string, int64, int64, []DistanceBand, string) (CityDeliveryPolicy, bool, error) {
	return o.policy, false, nil
}

func TestDeliveryPolicyExactProjection(t *testing.T) {
	const path = "/v1/operators/cities/sanaa/delivery-policy"
	const preview = `{"expectedVersion":2,"radiusMetres":18000,"distanceMetres":1000,"distanceBands":[{"upToMeters":null,"ratePerKmMinor":300}]}`
	const change = `{"operationId":"delivery-001","expectedVersion":2,"radiusMetres":18000,"distanceBands":[{"upToMeters":null,"ratePerKmMinor":300}],"reason":"Reviewed"}`
	valid := CityDeliveryPolicy{CityID: "sanaa", Version: 2, RadiusMetres: 18000, UpdatedAt: time.Date(2026, 11, 30, 0, 0, 0, 0, time.UTC), DistanceBands: []DistanceBand{{RatePerKmMinor: 300}}}
	request := func(t *testing.T, policy CityDeliveryPolicy, method, target, body string, want int) {
		t.Helper()
		h, err := MountCityPolicyRoutes(http.NewServeMux(), policyTestIdentity{actor: identityaccess.VerifiedActor{Subject: "operator-a", Role: identityaccess.OperatorRole}}, &deliveryProjectionOwner{policy: policy})
		if err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequest(method, target, bytes.NewBufferString(body))
		req.Header.Set("Authorization", "Bearer "+testfixture.Bearer("verified"))
		if method != "GET" {
			req.Header.Set("Content-Type", "application/json")
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		if w.Code != want {
			t.Errorf("%s status=%d want=%d body=%s", method, w.Code, want, w.Body.String())
		}
	}
	request(t, valid, "GET", path, "", 200)
	request(t, valid, "POST", path+"/preview", preview, 200)
	committed := valid
	committed.Version = 3
	request(t, committed, "PATCH", path, change, 200)
	legacy := valid
	legacy.DistanceBands = nil
	request(t, legacy, "GET", path, "", 200)
	request(t, legacy, "POST", path+"/preview", preview, 200)
	request(t, CityDeliveryPolicy{CityID: "sanaa"}, "GET", path, "", 200)
	for name, alter := range map[string]func(*CityDeliveryPolicy){
		"negative version": func(p *CityDeliveryPolicy) { p.Version = -1 },
		"unsafe version":   func(p *CityDeliveryPolicy) { p.Version = 9007199254740992 },
		"zero radius":      func(p *CityDeliveryPolicy) { p.RadiusMetres = 0 },
		"overflow radius":  func(p *CityDeliveryPolicy) { p.RadiusMetres = 2147483648 },
		"zero timestamp":   func(p *CityDeliveryPolicy) { p.UpdatedAt = time.Time{} },
		"invalid tariff":   func(p *CityDeliveryPolicy) { p.DistanceBands = []DistanceBand{{RatePerKmMinor: 0}} },
		"empty tariff":     func(p *CityDeliveryPolicy) { p.DistanceBands = []DistanceBand{} },
	} {
		t.Run(name, func(t *testing.T) {
			bad := valid
			alter(&bad)
			request(t, bad, "GET", path, "", 503)
			request(t, bad, "POST", path+"/preview", preview, 503)
		})
	}
	for name, alter := range map[string]func(*CityDeliveryPolicy){
		"wrong radius":      func(p *CityDeliveryPolicy) { p.RadiusMetres = 18001 },
		"wrong tariff":      func(p *CityDeliveryPolicy) { p.DistanceBands = []DistanceBand{{RatePerKmMinor: 301}} },
		"missing tariff":    func(p *CityDeliveryPolicy) { p.DistanceBands = nil },
		"invalid timestamp": func(p *CityDeliveryPolicy) { p.UpdatedAt = time.Time{} },
	} {
		t.Run(name, func(t *testing.T) { bad := committed; alter(&bad); request(t, bad, "PATCH", path, change, 503) })
	}
}

func TestDeliveryPolicyReadBoundary(t *testing.T) {
	for _, tc := range []struct {
		name, method, suffix, token string
		identity                    policyTestIdentity
		fail                        bool
		status, reads               int
	}{
		{"current", "GET", "", "verified", policyTestIdentity{actor: identityaccess.VerifiedActor{Subject: "operator-a", Role: identityaccess.OperatorRole}}, false, 200, 1},
		{"missing", "GET", "", "verified", policyTestIdentity{actor: identityaccess.VerifiedActor{Subject: "operator-a", Role: identityaccess.OperatorRole}}, true, 503, 1},
		{"no token", "GET", "", "", policyTestIdentity{}, false, 401, 0},
		{"wrong role", "GET", "", "verified", policyTestIdentity{actor: identityaccess.VerifiedActor{Subject: "merchant-a", Role: identityaccess.MerchantRole}}, false, 403, 0},
		{"no grant", "GET", "", "verified", policyTestIdentity{actor: identityaccess.VerifiedActor{Subject: "operator-a", Role: identityaccess.OperatorRole}, permissionDenied: true}, false, 403, 0},
		{"foreign selector", "GET", "?actorId=other", "verified", policyTestIdentity{actor: identityaccess.VerifiedActor{Subject: "operator-a", Role: identityaccess.OperatorRole}}, false, 400, 0},
		{"write forbidden", "PATCH", "", "verified", policyTestIdentity{actor: identityaccess.VerifiedActor{Subject: "operator-a", Role: identityaccess.OperatorRole}}, false, 405, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			reader := &deliveryPolicyTestReader{fail: tc.fail}
			handler, err := MountCityPolicyRoutes(http.NewServeMux(), tc.identity, reader)
			if err != nil {
				t.Fatal(err)
			}
			req := httptest.NewRequest(tc.method, "/v1/operators/cities/sanaa/delivery-policy"+tc.suffix, nil)
			if tc.token != "" {
				req.Header.Set("Authorization", "Bearer "+testfixture.Bearer(tc.token))
			}
			w := httptest.NewRecorder()
			handler.ServeHTTP(w, req)
			if w.Code != tc.status || reader.readsDelivery != tc.reads {
				t.Fatalf("status=%d reads=%d body=%s", w.Code, reader.readsDelivery, w.Body.String())
			}
			if tc.status == 200 && w.Header().Get("Cache-Control") != "no-store" {
				t.Fatal("cacheable policy")
			}
		})
	}
}

func TestDeliveryPolicyRevokedDuringRead(t *testing.T) {
	reader := &deliveryPolicyTestReader{}
	identity := &cityPolicyAuditIdentity{policyTestIdentity: policyTestIdentity{actor: identityaccess.VerifiedActor{Subject: "operator-a", Role: identityaccess.OperatorRole}}, revokeAfterFirst: true}
	h, err := MountCityPolicyRoutes(http.NewServeMux(), identity, reader)
	if err != nil {
		t.Fatal(err)
	}
	w := cityAuditRequest(h, "GET", "/v1/operators/cities/sanaa/delivery-policy", "verified")
	if w.Code != 403 || reader.readsDelivery != 1 || identity.calls != 2 {
		t.Fatalf("status=%d reads=%d checks=%d", w.Code, reader.readsDelivery, identity.calls)
	}
}

func TestDeliveryPolicyPreviewBoundary(t *testing.T) {
	const body = `{"expectedVersion":2,"radiusMetres":30000,"distanceMetres":2001,"distanceBands":[{"upToMeters":2000,"ratePerKmMinor":300},{"upToMeters":null,"ratePerKmMinor":200}]}`
	for _, tc := range []struct {
		name, body, token string
		identity          policyTestIdentity
		want, reads       int
	}{
		{"valid", body, "verified", policyTestIdentity{actor: identityaccess.VerifiedActor{Subject: "operator-a", Role: identityaccess.OperatorRole}}, 200, 1},
		{"stale", `{"expectedVersion":1,"radiusMetres":30000,"distanceMetres":1000,"distanceBands":[{"upToMeters":null,"ratePerKmMinor":200}]}`, "verified", policyTestIdentity{actor: identityaccess.VerifiedActor{Subject: "operator-a", Role: identityaccess.OperatorRole}}, 409, 1},
		{"out of radius", `{"expectedVersion":2,"radiusMetres":1000,"distanceMetres":1001,"distanceBands":[{"upToMeters":null,"ratePerKmMinor":200}]}`, "verified", policyTestIdentity{actor: identityaccess.VerifiedActor{Subject: "operator-a", Role: identityaccess.OperatorRole}}, 400, 0},
		{"bad band", `{"expectedVersion":2,"radiusMetres":30000,"distanceMetres":1000,"distanceBands":[{"ratePerKmMinor":200}]}`, "verified", policyTestIdentity{actor: identityaccess.VerifiedActor{Subject: "operator-a", Role: identityaccess.OperatorRole}}, 400, 0},
		{"no grant", body, "verified", policyTestIdentity{actor: identityaccess.VerifiedActor{Subject: "operator-a", Role: identityaccess.OperatorRole}, permissionDenied: true}, 403, 0},
		{"no bearer", body, "", policyTestIdentity{}, 401, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			reader := &deliveryPolicyTestReader{}
			h, err := MountCityPolicyRoutes(http.NewServeMux(), tc.identity, reader)
			if err != nil {
				t.Fatal(err)
			}
			req := httptest.NewRequest("POST", "/v1/operators/cities/sanaa/delivery-policy/preview", bytes.NewBufferString(tc.body))
			req.Header.Set("Content-Type", "application/json")
			if tc.token != "" {
				req.Header.Set("Authorization", "Bearer "+testfixture.Bearer(tc.token))
			}
			w := httptest.NewRecorder()
			h.ServeHTTP(w, req)
			if w.Code != tc.want || reader.readsDelivery != tc.reads {
				t.Fatalf("status=%d reads=%d body=%s", w.Code, reader.readsDelivery, w.Body.String())
			}
			if tc.want == 200 {
				var result map[string]any
				if json.Unmarshal(w.Body.Bytes(), &result) != nil || result["feeYer"] != "601" || result["cityId"] != "sanaa" || result["version"] != float64(2) || result["payable"] != false || len(result) != 6 {
					t.Fatalf("invalid preview: %s", w.Body.String())
				}
			}
		})
	}
}

type deliveryPolicyWriteFixture struct {
	deliveryPolicyTestReader
	writes int
}

func (f *deliveryPolicyWriteFixture) ApplyCityDeliveryPolicy(_ context.Context, actor, city, operation string, expected, radius int64, bands []DistanceBand, reason string) (CityDeliveryPolicy, bool, error) {
	f.writes++
	if actor != "operator-a" || city != "sanaa" || operation != "delivery-001" || expected != 2 || radius != 18000 || reason != "Reviewed" || len(bands) != 1 {
		return CityDeliveryPolicy{}, false, storeaccess.ErrInvalidChange
	}
	return CityDeliveryPolicy{CityID: city, Version: 3, RadiusMetres: radius, DistanceBands: bands, UpdatedAt: time.Now().UTC()}, false, nil
}
func TestDeliveryPolicyVersionedWriteBoundary(t *testing.T) {
	const valid = `{"operationId":"delivery-001","expectedVersion":2,"radiusMetres":18000,"distanceBands":[{"upToMeters":null,"ratePerKmMinor":300}],"reason":"Reviewed"}`
	for _, tc := range []struct {
		name, body, token string
		denied            bool
		status, writes    int
	}{
		{"valid", valid, "verified", false, 200, 1},
		{"no permission", valid, "verified", true, 403, 0},
		{"anonymous", valid, "", false, 401, 0},
		{"unpersistable NUL reason", `{"operationId":"delivery-001","expectedVersion":2,"radiusMetres":18000,"distanceBands":[{"upToMeters":null,"ratePerKmMinor":300}],"reason":"review\u0000reason"}`, "verified", false, 400, 0},
		{"invalid reason", `{"operationId":"delivery-001","expectedVersion":2,"radiusMetres":18000,"distanceBands":[{"upToMeters":null,"ratePerKmMinor":300}],"reason":""}`, "verified", false, 400, 0},
		{"invalid tariff", `{"operationId":"delivery-001","expectedVersion":2,"radiusMetres":18000,"distanceBands":[{"upToMeters":null,"ratePerKmMinor":0}],"reason":"Reviewed"}`, "verified", false, 400, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := &deliveryPolicyWriteFixture{}
			h, e := MountCityPolicyRoutes(http.NewServeMux(), policyTestIdentity{actor: identityaccess.VerifiedActor{Subject: "operator-a", Role: identityaccess.OperatorRole}, permissionDenied: tc.denied}, f)
			if e != nil {
				t.Fatal(e)
			}
			req := httptest.NewRequest("PATCH", "/v1/operators/cities/sanaa/delivery-policy", bytes.NewBufferString(tc.body))
			req.Header.Set("Content-Type", "application/json")
			if tc.token != "" {
				req.Header.Set("Authorization", "Bearer "+testfixture.Bearer(tc.token))
			}
			w := httptest.NewRecorder()
			h.ServeHTTP(w, req)
			if w.Code != tc.status || f.writes != tc.writes {
				t.Fatalf("status=%d writes=%d body=%s", w.Code, f.writes, w.Body.String())
			}
		})
	}
}
