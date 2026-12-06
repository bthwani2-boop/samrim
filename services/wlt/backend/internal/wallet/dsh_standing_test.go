package wallet

import (
	"bytes"
	"encoding/base64"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

func TestMerchantStandingRejectsAmbiguousOwnerWire(t *testing.T) {
	for _, body := range []string{
		`{"actorId":"other","actorId":"merchant-one","stores":[{"id":"store-a","name":"Shop","relation":"DIRECT","published":true}]}`,
		`{"actorId":"merchant-one","stores":[{"id":"store-a","name":"Shop","relation":"MARKETPLACE","relation":"DIRECT","published":true}]}`,
		`{"actorId":"merchant-one","Stores":[{"id":"store-a","name":"Shop","relation":"DIRECT","published":true}]}`,
	} {
		t.Run(body, func(t *testing.T) {
			owner := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Cache-Control", "no-store")
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(body))
			}))
			defer owner.Close()
			reader, err := newIdentityReader(owner.URL, false)
			if err != nil {
				t.Fatal(err)
			}
			token := "Bearer " + base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{4}, 32))
			if relation, status := ownedStoreRelation(t.Context(), reader.client, owner.URL, token, "merchant-one", "store-a", false); relation != "" || status != 503 {
				t.Fatalf("malformed standing status=%d relation=%s", status, relation)
			}
		})
	}
}

func TestMerchantStandingRejectsMalformedSiblingBeforeAuthority(t *testing.T) {
	for _, body := range []string{
		`{"actorId":"merchant-one","stores":[{"id":"store-a","name":"Valid","relation":"DIRECT","published":true},{"id":"store-b","name":"a\u0085b","relation":"DIRECT","published":true}]}`,
		`{"actorId":"merchant-one","stores":[{"id":"store-a","name":"Valid","relation":"DIRECT","published":true},{"id":"store-b","name":"a\u0000b","relation":"DIRECT","published":false}]}`,
	} {
		owner := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Cache-Control", "no-store")
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(body))
		}))
		reader, err := newIdentityReader(owner.URL, false)
		if err != nil {
			t.Fatal(err)
		}
		relation, status := ownedStoreRelation(t.Context(), reader.client, owner.URL, "Bearer AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", "merchant-one", "store-a", false)
		owner.Close()
		if relation != "" || status != 503 {
			t.Errorf("invalid sibling admitted: %d %s", status, relation)
		}
	}
}

func TestFinanceStoreStandingRequiresExactOwnerFacts(t *testing.T) {
	token := "Bearer " + base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{4}, 32))
	const valid = "{\"actorId\":\"operator-a\",\"storeId\":\"store-a\",\"relation\":\"DIRECT\",\"ownerActorId\":\"merchant-a\"}"
	replace := func(old, replacement string) string { return strings.Replace(valid, old, replacement, 1) }
	for _, tc := range []struct {
		name, body, cache string
		status, want      int
	}{
		{"direct", valid, "no-store", 200, 200},
		{"marketplace", replace("DIRECT", "MARKETPLACE"), "no-store", 200, 200},
		{"foreign actor", replace("operator-a", "operator-b"), "no-store", 200, 503},
		{"foreign store", replace("store-a", "store-b"), "no-store", 200, 503},
		{"invalid relation", replace("DIRECT", "UNKNOWN"), "no-store", 200, 503},
		{"empty owner", replace("merchant-a", ""), "no-store", 200, 503},
		{"ambiguous owner", replace("merchant-a", "merchant-a\",\"ownerActorId\":\"merchant-b"), "no-store", 200, 503},
		{"unknown member", strings.TrimSuffix(valid, "}") + ",\"amount\":1}", "no-store", 200, 503},
		{"cached", valid, "public", 200, 503},
		{"revoked session", "{\"code\":\"UNAUTHENTICATED\"}", "no-store", 401, 401},
		{"revoked grant", "{\"code\":\"STORE_OPERATION_FORBIDDEN\"}", "no-store", 403, 403},
		{"owner outage", "", "no-store", 503, 503},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var calls atomic.Int32
			owner := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls.Add(1)
				if r.Method != http.MethodGet || r.URL.RequestURI() != "/v1/operators/stores/store-a/financial-standing" || r.Header.Get("Authorization") != token || r.Header.Get("Cache-Control") != "no-store" {
					t.Error("unexpected DSH authority request")
				}
				w.Header().Set("Content-Type", "application/json")
				w.Header().Set("Cache-Control", tc.cache)
				w.WriteHeader(tc.status)
				_, _ = io.WriteString(w, tc.body)
			}))
			defer owner.Close()
			reader, err := newIdentityReader(owner.URL, false)
			if err != nil {
				t.Fatal(err)
			}
			standing, status := financeStoreStanding(t.Context(), reader.client, owner.URL, token, "operator-a", "store-a", false)
			if status != tc.want || calls.Load() != 1 {
				t.Fatalf("standing status=%d calls=%d", status, calls.Load())
			}
			if tc.want == 200 {
				if standing.ActorID != "operator-a" || standing.StoreID != "store-a" || standing.OwnerActorID != "merchant-a" {
					t.Fatal("incorrect owner facts")
				}
			} else if standing != (financialStanding{}) {
				t.Fatal("rejected standing escaped the owner boundary")
			}
		})
	}
}
