package storeavailability

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

type policyTestIdentity struct {
	actor            VerifiedActor
	denied           bool
	permissionDenied bool
}

func (x policyTestIdentity) ResolveCurrentSession(context.Context, string) (VerifiedActor, error) {
	if x.denied {
		return VerifiedActor{}, ErrUnauthorized
	}
	return x.actor, nil
}
func (x policyTestIdentity) RequireOperatorPermission(_ context.Context, _ string, actor, permission string) error {
	if x.permissionDenied || x.actor.Subject != actor || x.actor.Role != OperatorRole || permission != "platform_policies" {
		return ErrForbidden
	}
	return nil
}

type recordedCityPolicyReader struct {
	reads int
	value CityPolicy
	err   error
}

func (reader *recordedCityPolicyReader) ReadCityPolicy(_ context.Context, cityID string) (CityPolicy, error) {
	reader.reads++
	if reader.err != nil {
		return CityPolicy{}, reader.err
	}
	result := reader.value
	result.CityID = cityID
	return result, nil
}

func TestCityPolicyReadRequiresCurrentPlatformPoliciesPermission(t *testing.T) {
	for _, tc := range []struct {
		name, token, path, method string
		identity                  IdentitySessions
		sourceErr                 error
		wantStatus, wantReads     int
	}{
		{"authorized operator", "verified", "/v1/operators/cities/city-a/store-availability-policy", "GET", policyTestIdentity{actor: VerifiedActor{Subject: "operator-a", Role: OperatorRole}}, nil, 200, 1},
		{"missing session", "", "/v1/operators/cities/city-a/store-availability-policy", "GET", policyTestIdentity{actor: VerifiedActor{Subject: "operator-a", Role: OperatorRole}}, nil, 401, 0},
		{"revoked session", "revoked", "/v1/operators/cities/city-a/store-availability-policy", "GET", policyTestIdentity{denied: true}, nil, 401, 0},
		{"merchant is not operator", "verified", "/v1/operators/cities/city-a/store-availability-policy", "GET", policyTestIdentity{actor: VerifiedActor{Subject: "merchant-a", Role: MerchantRole}}, nil, 403, 0},
		{"operator without platform_policies", "verified", "/v1/operators/cities/city-a/store-availability-policy", "GET", policyTestIdentity{actor: VerifiedActor{Subject: "operator-a", Role: OperatorRole}, permissionDenied: true}, nil, 403, 0},
		{"invalid city ID", "verified", "/v1/operators/cities/CITY!/store-availability-policy", "GET", policyTestIdentity{actor: VerifiedActor{Subject: "operator-a", Role: OperatorRole}}, nil, 400, 0},
		{"query input forbidden", "verified", "/v1/operators/cities/city-a/store-availability-policy?actorId=other", "GET", policyTestIdentity{actor: VerifiedActor{Subject: "operator-a", Role: OperatorRole}}, nil, 400, 0},
		{"no authorized policy default", "verified", "/v1/operators/cities/city-a/store-availability-policy", "GET", policyTestIdentity{actor: VerifiedActor{Subject: "operator-a", Role: OperatorRole}}, ErrPolicyUnavailable, 503, 1},
		{"unavailable Identity", "verified", "/v1/operators/cities/city-a/store-availability-policy", "GET", unavailableIdentitySessionAdapter{}, nil, 503, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			repo := &recordedCityPolicyReader{value: CityPolicy{Version: 2, MaxPauseSeconds: 900, MaxPreparationMinutes: 40, ChangedByActor: "operator-a", ChangeReason: "Reviewed city limits", UpdatedAt: time.Date(2026, 11, 15, 12, 0, 0, 0, time.UTC)}, err: tc.sourceErr}
			handler, err := NewCityPolicyHandler(tc.identity, repo)
			if err != nil {
				t.Fatal(err)
			}
			req := httptest.NewRequest(tc.method, tc.path, nil)
			if tc.token != "" {
				req.Header.Set("Authorization", "Bearer "+tc.token)
			}
			result := httptest.NewRecorder()
			handler.ServeHTTP(result, req)
			if result.Code != tc.wantStatus || repo.reads != tc.wantReads {
				t.Fatalf("status=%d reads=%d wantStatus=%d wantReads=%d body=%s", result.Code, repo.reads, tc.wantStatus, tc.wantReads, result.Body.String())
			}
			if result.Header().Get("Cache-Control") != "no-store" {
				t.Fatal("policy read was cacheable")
			}
			if tc.wantStatus == 200 {
				var got CityPolicy
				if err := json.Unmarshal(result.Body.Bytes(), &got); err != nil {
					t.Fatal(err)
				}
				if got.CityID != "city-a" || got.Version != 2 || got.MaxPauseSeconds != 900 ||
					got.MaxPreparationMinutes != 40 || got.ChangedByActor != "operator-a" {
					t.Fatalf("not canonical city policy: %+v", got)
				}
			}
		})
	}
}

type unavailableIdentitySessionAdapter struct{}

func (unavailableIdentitySessionAdapter) ResolveCurrentSession(context.Context, string) (VerifiedActor, error) {
	return VerifiedActor{}, ErrIdentityUnavailable
}
func (unavailableIdentitySessionAdapter) RequireOperatorPermission(context.Context, string, string, string) error {
	return ErrIdentityUnavailable
}

func TestCityPolicyReadDeniesUnsupportedMethods(t *testing.T) {
	repo := &recordedCityPolicyReader{}
	identity := policyTestIdentity{actor: VerifiedActor{Subject: "operator-a", Role: OperatorRole}}
	handler, err := NewCityPolicyHandler(identity, repo)
	if err != nil {
		t.Fatal(err)
	}
	for _, method := range []string{"POST", "PATCH", "DELETE", "HEAD"} {
		req := httptest.NewRequest(method, "/v1/operators/cities/city-a/store-availability-policy", nil)
		req.Header.Set("Authorization", "Bearer verified")
		result := httptest.NewRecorder()
		handler.ServeHTTP(result, req)
		if result.Code != http.StatusMethodNotAllowed || repo.reads != 0 {
			t.Fatalf("%s status=%d reads=%d", method, result.Code, repo.reads)
		}
	}
	if _, err = NewCityPolicyHandler(nil, repo); !errors.Is(err, ErrUnauthorized) {
		t.Fatal("nil Identity source accepted")
	}
	if _, err = NewCityPolicyHandler(identity, nil); !errors.Is(err, ErrPolicyUnavailable) {
		t.Fatal("nil DSH source accepted")
	}
}

func TestOperationalPolicyCurrentOperatorLifecycle(t *testing.T) {
	const path = "/v1/operators/cities/city-a/store-availability-policy"
	const payload = `{"operationId":"city-policyaaa","expectedVersion":0,"maxPauseSeconds":0,"maxPreparationMinutes":0,"reason":"Reviewed"}`
	for _, tc := range []struct {
		name     string
		identity IdentitySessions
		want     int
	}{
		{"valid", &fulfillmentTransportIdentity{}, 200},
		{"revoked", &fulfillmentTransportIdentity{secondResolveErr: ErrUnauthorized}, 401},
		{"changed", &fulfillmentTransportIdentity{secondActor: "operator-b"}, 403},
		{"grant-revoked", &fulfillmentTransportIdentity{secondPermissionErr: ErrForbidden}, 403},
		{"identity-unavailable", &fulfillmentTransportIdentity{secondResolveErr: ErrIdentityUnavailable}, 503},
		{"empty-actor", policyTestIdentity{actor: VerifiedActor{Role: OperatorRole}}, 401},
		{"control-actor", policyTestIdentity{actor: VerifiedActor{Subject: "operator\u0001", Role: OperatorRole}}, 401},
		{"invalid-utf8", policyTestIdentity{actor: VerifiedActor{Subject: "operator\xff", Role: OperatorRole}}, 401},
		{"oversize-actor", policyTestIdentity{actor: VerifiedActor{Subject: strings.Repeat("ش", 65), Role: OperatorRole}}, 401},
		{"exact-byte-boundary", policyTestIdentity{actor: VerifiedActor{Subject: strings.Repeat("ش", 64), Role: OperatorRole}}, 200},
	} {
		for _, method := range []string{"GET", "PATCH"} {
			t.Run(tc.name+"/"+method, func(t *testing.T) {
				// Each request gets its own current-session sequence.
				id := tc.identity
				if seq, ok := id.(*fulfillmentTransportIdentity); ok {
					copy := *seq
					id = &copy
				}
				reader := &recordedCityPolicyReader{value: CityPolicy{Version: 1}}
				writer := &recordingPolicyWriter{}
				h, err := NewCityPolicyHandler(id, reader, writer)
				if err != nil {
					t.Fatal(err)
				}
				req := httptest.NewRequest(method, path, nil)
				if method == "PATCH" {
					req = httptest.NewRequest(method, path, strings.NewReader(payload))
					req.Header.Set("Content-Type", "application/json")
				}
				req.Header.Set("Authorization", "Bearer verified")
				w := httptest.NewRecorder()
				h.ServeHTTP(w, req)
				wantWrites := 0
				if method == "PATCH" && tc.want == 200 {
					wantWrites = 1
				}
				if w.Code != tc.want || writer.count != wantWrites || w.Header().Get("Cache-Control") != "no-store" {
					t.Fatalf("status=%d want=%d writes=%d want=%d body=%s", w.Code, tc.want, writer.count, wantWrites, w.Body.String())
				}
				if tc.want != 200 && strings.Contains(w.Body.String(), `"version"`) {
					t.Fatal("private policy leaked")
				}
			})
		}
	}
	for _, tc := range []struct{ method, suffix, body string }{
		{"GET", "?", ""}, {"GET", "", "unexpected"}, {"PATCH", "?", payload},
	} {
		t.Run("framing/"+tc.method+tc.suffix, func(t *testing.T) {
			reader := &recordedCityPolicyReader{}
			writer := &recordingPolicyWriter{}
			h, err := NewCityPolicyHandler(policyTestIdentity{actor: VerifiedActor{Subject: "operator-a", Role: OperatorRole}}, reader, writer)
			if err != nil {
				t.Fatal(err)
			}
			req := httptest.NewRequest(tc.method, path+tc.suffix, strings.NewReader(tc.body))
			req.Header.Set("Authorization", "Bearer verified")
			req.Header.Set("Content-Type", "application/json")
			w := httptest.NewRecorder()
			h.ServeHTTP(w, req)
			if w.Code != 400 || reader.reads != 0 || writer.count != 0 {
				t.Fatalf("status=%d reads=%d writes=%d", w.Code, reader.reads, writer.count)
			}
		})
	}
}
