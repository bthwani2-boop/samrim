package wallet

import (
	"bytes"
	"context"
	"encoding/base64"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestFundingHistoryRequiresCurrentRoleAndNeverLeaksOnChange(t *testing.T) {
	token := "Bearer " + base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{8}, 32))
	const customer = `{"actorId":"wallet-one","role":"customer","sessionExpiresAt":"2099-01-01T00:00:00Z"}`
	const another = `{"actorId":"wallet-two","role":"customer","sessionExpiresAt":"2099-01-01T00:00:00Z"}`
	const merchant = `{"actorId":"wallet-one","role":"merchant","sessionExpiresAt":"2099-01-01T00:00:00Z"}`
	const captain = `{"actorId":"wallet-one","role":"captain","sessionExpiresAt":"2099-01-01T00:00:00Z"}`
	const otherCaptain = `{"actorId":"wallet-two","role":"captain","sessionExpiresAt":"2099-01-01T00:00:00Z"}`
	for _, tc := range []struct {
		name, role, path, first, next string
		want, reads                   int
	}{
		{"customer authorized", "customer", "/v1/wallets/me/transactions", customer, customer, 200, 1},
		{"customer switch actor", "customer", "/v1/wallets/me/transactions", customer, another, 401, 1},
		{"customer switch role", "customer", "/v1/wallets/me/transactions", customer, captain, 403, 1},
		{"merchant first", "customer", "/v1/wallets/me/transactions", merchant, merchant, 403, 0},
		{"captain on customer route", "customer", "/v1/wallets/me/transactions", captain, captain, 403, 0},
		{"captain authorized", "captain", "/v1/captains/me/personal-funding/transactions", captain, captain, 200, 1},
		{"captain switch actor", "captain", "/v1/captains/me/personal-funding/transactions", captain, otherCaptain, 401, 1},
		{"captain switch role", "captain", "/v1/captains/me/personal-funding/transactions", captain, customer, 403, 1},
		{"customer on captain route", "captain", "/v1/captains/me/personal-funding/transactions", customer, customer, 403, 0},
		{"merchant on captain route", "captain", "/v1/captains/me/personal-funding/transactions", merchant, merchant, 403, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var calls atomic.Int32
			owner := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Cache-Control", "no-store")
				w.Header().Set("Content-Type", "application/json")
				if calls.Add(1) == 1 {
					_, _ = w.Write([]byte(tc.first))
				} else {
					_, _ = w.Write([]byte(tc.next))
				}
			}))
			defer owner.Close()
			reads := 0
			readMux := newWalletReadRoutes(fixtureOwnerPeers(t, owner.URL),
				func(context.Context, string) (walletAmounts, error) { return walletAmounts{"0", "0"}, nil },
				func(_ context.Context, actor, role string, _ *historyCursor) (fundingHistory, error) {
					reads++
					if actor != "wallet-one" || role != tc.role {
						t.Errorf("wrong actor or role: %s %s", actor, role)
					}
					return fundingHistory{ActorID: actor, Currency: "YER", Items: []fundingTransaction{
						{FundingID: "funding-0001", AmountYER: "9", PostedAt: time.Date(2026, 11, 20, 0, 0, 0, 0, time.UTC)},
					}}, nil
				}, nil, nil, nil)
			handler := walletTransport(readMux, nil)
			request := httptest.NewRequest(http.MethodGet, tc.path, nil)
			request.Header.Set("Authorization", token)
			request.Header.Set("X-Actor-ID", "wallet-two")
			response := httptest.NewRecorder()
			handler.ServeHTTP(response, request)
			if response.Code != tc.want || reads != tc.reads {
				t.Fatalf("history HTTP=%d reads=%d body=%s", response.Code, reads, response.Body.String())
			}
			if tc.want == 200 {
				if calls.Load() != 2 || !strings.Contains(response.Body.String(), `"fundingId":"funding-0001"`) {
					t.Fatalf("funding projection not read after two checks: %s", response.Body.String())
				}
			} else if strings.Contains(response.Body.String(), "funding-0001") {
				t.Fatal("history leaked across principal change")
			}
		})
	}
}

func TestFundingHistoryRejectsActorSelectionAndWrites(t *testing.T) {
	identity := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"actorId":"wallet-one","role":"customer","sessionExpiresAt":"2099-01-01T00:00:00Z"}`))
	}))
	defer identity.Close()
	readMux := newWalletReadRoutes(fixtureOwnerPeers(t, identity.URL),
		func(context.Context, string) (walletAmounts, error) { return walletAmounts{"0", "0"}, nil },
		func(context.Context, string, string, *historyCursor) (fundingHistory, error) {
			t.Fatal("untrusted history input reached the owner")
			return fundingHistory{}, nil
		}, nil, nil, nil)
	handler := walletTransport(readMux, nil)
	for _, tc := range []struct {
		method, path string
		want         int
	}{
		{"GET", "/v1/wallets/me/transactions?actorId=wallet-two", 400},
		{"POST", "/v1/wallets/me/transactions", 405},
		{"GET", "/v1/wallets/me/transactions", 401},
	} {
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, httptest.NewRequest(tc.method, tc.path, nil))
		if response.Code != tc.want {
			t.Errorf("%s %s: %d", tc.method, tc.path, response.Code)
		}
	}
}

func TestFundingHistoryCursorIsCanonicalAndCannotSelectAnActor(t *testing.T) {
	item := fundingTransaction{FundingID: "funding-0001", AmountYER: "9",
		PostedAt: time.Date(2026, 11, 20, 1, 2, 3, 123456000, time.UTC)}
	encoded := makeHistoryCursor(item)
	cursor, err := parseHistoryCursor("cursor=" + encoded)
	if err != nil || cursor == nil || cursor.fundingID != item.FundingID ||
		!cursor.postedAt.Equal(item.PostedAt) {
		t.Fatalf("canonical cursor failed roundtrip: %+v %v", cursor, err)
	}
	empty, err := parseHistoryCursor("")
	if err != nil || empty != nil {
		t.Fatalf("first page must not require a cursor: %+v %v", empty, err)
	}
	malformed := []string{
		"actorId=wallet-two", "cursor=", "cursor=!",
		"cursor=" + encoded + "&actorId=wallet-two",
		"cursor=" + encoded + "&cursor=" + encoded,
		"cursor=" + strings.Repeat("x", 241),
		"cursor=" + base64.RawURLEncoding.EncodeToString([]byte("2026-11-20T01:02:03+03:00|funding-0001")),
		"cursor=" + base64.RawURLEncoding.EncodeToString([]byte("2026-11-20T01:02:03Z|short")),
		"cursor=" + base64.RawURLEncoding.EncodeToString([]byte("not-a-time|funding-0001")),
		"cursor=" + base64.RawURLEncoding.EncodeToString([]byte("2026-11-20T01:02:03.123456001Z|funding-0001")),
		"cursor=" + base64.RawURLEncoding.EncodeToString([]byte("2026-11-20T01:02:03.123456789Z|funding-0001")),
		"cursor=" + base64.RawURLEncoding.EncodeToString([]byte("0000-12-31T23:59:59Z|funding-0001")),
		"cursor=" + base64.RawURLEncoding.EncodeToString([]byte("0001-01-01T00:00:00Z|funding-0001")),
	}
	for _, raw := range malformed {
		if parsed, err := parseHistoryCursor(raw); err == nil || parsed != nil {
			t.Errorf("noncanonical actor/page selector admitted: %q: %+v %v", raw, parsed, err)
		}
	}
}

func TestFundingHistoryRejectsNoncanonicalQueryAtAdmission(t *testing.T) {
	item := fundingTransaction{FundingID: "funding-0001", PostedAt: time.Date(2026, 11, 20, 1, 2, 3, 123456000, time.UTC)}
	cursor := makeHistoryCursor(item)
	readMux := newWalletReadRoutes(fixtureOwnerPeers(t, "http://127.0.0.1:1"), func(context.Context, string) (walletAmounts, error) {
		t.Fatal("unexpected balance read")
		return walletAmounts{}, nil
	}, func(context.Context, string, string, *historyCursor) (fundingHistory, error) {
		t.Fatal("unexpected history read")
		return fundingHistory{}, nil
	}, nil, nil, nil)
	h := walletTransport(readMux, nil)
	cases := []struct {
		name, query string
		want        int
	}{
		{"first", "", 401}, {"canonical", "?cursor=" + cursor, 401}, {"empty", "?", 400},
		{"leading", "?&cursor=" + cursor, 400}, {"trailing", "?cursor=" + cursor + "&", 400}, {"multiple", "?&&cursor=" + cursor + "&&", 400},
		{"encoded_name", "?%63ursor=" + cursor, 400}, {"encoded_value", "?cursor=%" + fmt.Sprintf("%02X", cursor[0]) + cursor[1:], 400},
		{"duplicate", "?cursor=" + cursor + "&cursor=" + cursor, 400}, {"unknown", "?cursor=" + cursor + "&actorId=wallet-two", 400}}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			w := httptest.NewRecorder()
			h.ServeHTTP(w, httptest.NewRequest("GET", "/v1/wallets/me/transactions"+c.query, nil))
			if w.Code != c.want {
				t.Errorf("status=%d want=%d", w.Code, c.want)
			}
		})
	}
}

func TestFundingHistoryAdmitsExactOwnerPage(t *testing.T) {
	const actor = "wallet-one"
	const path = "/v1/wallets/me/transactions"
	token := "Bearer " + base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{8}, 32))
	stamp := time.Date(2026, 11, 20, 0, 0, 0, 123456000, time.UTC)
	first := fundingTransaction{FundingID: "funding-0099", AmountYER: "9223372036854775807", PostedAt: stamp}
	boundary := fundingTransaction{FundingID: "funding-0100", AmountYER: "1", PostedAt: stamp}
	cursor := makeHistoryCursor(boundary)
	original := "funding-0001"
	cases := []struct {
		name   string
		query  string
		change func(*fundingHistory)
		want   int
	}{
		{"exact maximum", "", func(*fundingHistory) {}, 200},
		{"empty", "", func(p *fundingHistory) { p.Items = []fundingTransaction{} }, 200},
		{"partial reversal", cursor, func(p *fundingHistory) { p.Items[0].ReversesFundingID = &original }, 200},
		{"complete orphan reversal", "", func(p *fundingHistory) { p.Items[0].ReversesFundingID = &original }, 503},
		{"equal instant lower ID", cursor, func(*fundingHistory) {}, 200},
		{"full continuation", "", func(p *fundingHistory) {
			for n := 98; n >= 90; n-- {
				row := first
				row.FundingID = fmt.Sprintf("funding-%04d", n)
				p.Items = append(p.Items, row)
			}
			p.HasMore = true
			next := makeHistoryCursor(p.Items[9])
			p.NextCursor = &next
		}, 200},
		{"foreign actor", "", func(p *fundingHistory) { p.ActorID = "wallet-two" }, 503},
		{"foreign empty", "", func(p *fundingHistory) { p.ActorID = "wallet-two"; p.Items = []fundingTransaction{} }, 503},
		{"wrong currency", "", func(p *fundingHistory) { p.Currency = "USD" }, 503},
		{"null items", "", func(p *fundingHistory) { p.Items = nil }, 503},
		{"invalid ID", "", func(p *fundingHistory) { p.Items[0].FundingID = "bad" }, 503},
		{"zero amount", "", func(p *fundingHistory) { p.Items[0].AmountYER = "0" }, 503},
		{"leading zero", "", func(p *fundingHistory) { p.Items[0].AmountYER = "01" }, 503},
		{"negative", "", func(p *fundingHistory) { p.Items[0].AmountYER = "-1" }, 503},
		{"overflow", "", func(p *fundingHistory) { p.Items[0].AmountYER = "9223372036854775808" }, 503},
		{"zero time", "", func(p *fundingHistory) { p.Items[0].PostedAt = time.Time{} }, 503},
		{"submicrosecond", "", func(p *fundingHistory) { p.Items[0].PostedAt = stamp.Add(time.Nanosecond) }, 503},
		{"non UTC", "", func(p *fundingHistory) { p.Items[0].PostedAt = stamp.In(time.FixedZone("offset", 3600)) }, 503},
		{"self reversal", "", func(p *fundingHistory) { p.Items[0].ReversesFundingID = &p.Items[0].FundingID }, 503},
		{"invalid reversal ID", "", func(p *fundingHistory) { bad := "bad"; p.Items[0].ReversesFundingID = &bad }, 503},
		{"exact reversal pair", "", func(p *fundingHistory) {
			p.Items[0].ReversesFundingID = &original
			p.Items = append(p.Items, fundingTransaction{FundingID: original, AmountYER: first.AmountYER, PostedAt: stamp})
		}, 200},
		{"wrong reversal amount", "", func(p *fundingHistory) {
			p.Items[0].ReversesFundingID = &original
			p.Items = append(p.Items, fundingTransaction{FundingID: original, AmountYER: "1", PostedAt: stamp})
		}, 503},
		{"duplicate reversal target", "", func(p *fundingHistory) {
			p.Items[0].ReversesFundingID = &original
			p.Items = append(p.Items, fundingTransaction{FundingID: "funding-0098", AmountYER: first.AmountYER, PostedAt: stamp, ReversesFundingID: &original})
		}, 503},
		{"reversal of reversal", "", func(p *fundingHistory) {
			target := first.FundingID
			p.Items[0].ReversesFundingID = &original
			p.Items = append(p.Items, fundingTransaction{FundingID: "funding-0098", AmountYER: first.AmountYER, PostedAt: stamp, ReversesFundingID: &target})
		}, 503},
		{"reversal precedes original", "", func(p *fundingHistory) {
			p.Items[0].FundingID = original
			p.Items = append(p.Items, fundingTransaction{FundingID: first.FundingID, AmountYER: first.AmountYER, PostedAt: stamp.Add(-time.Second), ReversesFundingID: &original})
		}, 503},
		{"duplicate ID", "", func(p *fundingHistory) {
			row := first
			row.PostedAt = stamp.Add(-time.Second)
			p.Items = append(p.Items, row)
		}, 503},
		{"ascending key", "", func(p *fundingHistory) { p.Items = append(p.Items, boundary) }, 503},
		{"repeated boundary", cursor, func(p *fundingHistory) { p.Items[0] = boundary }, 503},
		{"boundary ID older instant", cursor, func(p *fundingHistory) { p.Items[0] = boundary; p.Items[0].PostedAt = stamp.Add(-time.Second) }, 503},
		{"newer than boundary", cursor, func(p *fundingHistory) { p.Items[0].PostedAt = stamp.Add(time.Second) }, 503},
		{"short continuation", "", func(p *fundingHistory) { p.HasMore = true; next := makeHistoryCursor(first); p.NextCursor = &next }, 503},
		{"terminal cursor", "", func(p *fundingHistory) { next := makeHistoryCursor(first); p.NextCursor = &next }, 503},
		{"oversize page", "", func(p *fundingHistory) {
			for n := 98; n >= 89; n-- {
				row := first
				row.FundingID = fmt.Sprintf("funding-%04d", n)
				p.Items = append(p.Items, row)
			}
		}, 503},
		{"wrong continuation", "", func(p *fundingHistory) {
			for n := 98; n >= 90; n-- {
				row := first
				row.FundingID = fmt.Sprintf("funding-%04d", n)
				p.Items = append(p.Items, row)
			}
			p.HasMore = true
			next := makeHistoryCursor(first)
			p.NextCursor = &next
		}, 503},
		{"missing continuation", "", func(p *fundingHistory) {
			for n := 98; n >= 90; n-- {
				row := first
				row.FundingID = fmt.Sprintf("funding-%04d", n)
				p.Items = append(p.Items, row)
			}
			p.HasMore = true
		}, 503},
	}
	identity := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		fmt.Fprint(w, `{"actorId":"wallet-one","role":"customer","sessionExpiresAt":"2099-01-01T00:00:00Z"}`)
	}))
	defer identity.Close()
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			page := fundingHistory{ActorID: actor, Currency: "YER", Items: []fundingTransaction{first}}
			tc.change(&page)
			readMux := newWalletReadRoutes(fixtureOwnerPeers(t, identity.URL), nil, func(_ context.Context, a, role string, c *historyCursor) (fundingHistory, error) {
				if a != actor || role != "customer" || (tc.query == "") != (c == nil) {
					t.Error("incorrect requested owner scope")
				}
				return page, nil
			}, nil, nil, nil)
			h := walletTransport(readMux, nil)
			url := path
			if tc.query != "" {
				url += "?cursor=" + tc.query
			}
			req := httptest.NewRequest(http.MethodGet, url, nil)
			req.Header.Set("Authorization", token)
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			if rec.Code != tc.want || rec.Header().Get("Cache-Control") != "no-store" {
				t.Fatalf("status=%d want=%d body=%s", rec.Code, tc.want, rec.Body.String())
			}
			if tc.want == 503 && strings.TrimSpace(rec.Body.String()) != `{"error":"OWNER_UNAVAILABLE"}` {
				t.Fatal("invalid financial evidence disclosed")
			}
		})
	}
}

func TestFundingHistoryRejectsUnadmittedProjectionBeforeDatabaseAccess(t *testing.T) {
	for _, role := range []string{"", "merchant", "operator", "Customer", "customer;SELECT 1"} {
		t.Run(role, func(t *testing.T) {
			page, err := readFundingHistory(t.Context(), nil, "wallet-one", role, nil)
			if err == nil || len(page.Items) != 0 || page.HasMore || page.NextCursor != nil {
				t.Fatalf("unadmitted role returned a history projection: %+v, %v", page, err)
			}
		})
	}
}
