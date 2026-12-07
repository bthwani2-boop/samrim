package session

import (
	"errors"
	"math"
	"net/http/httptest"
	"testing"
)

type failingIdentityResponse struct{}

func (failingIdentityResponse) MarshalJSON() ([]byte, error) {
	return []byte("{\"private\":\"credential\"}"), errors.New("private encoding detail")
}

func TestIdentityResponseCompletesEncodingBeforeStatus(t *testing.T) {
	for _, tc := range []struct {
		name         string
		status, want int
		value        any
		body         string
	}{
		{"success", 200, 200, map[string]string{"actorId": "actor-a"}, "{\"actorId\":\"actor-a\"}\n"},
		{"created", 201, 201, map[string]string{"actorId": "actor-a"}, "{\"actorId\":\"actor-a\"}\n"},
		{"denied", 401, 401, map[string]string{"error": "UNAUTHORIZED"}, "{\"error\":\"UNAUTHORIZED\"}\n"},
		{"unsupported value", 200, 503, make(chan int), "{\"error\":\"OWNER_UNAVAILABLE\"}\n"},
		{"nonfinite value", 201, 503, math.Inf(1), "{\"error\":\"OWNER_UNAVAILABLE\"}\n"},
		{"failed marshaler", 200, 503, failingIdentityResponse{}, "{\"error\":\"OWNER_UNAVAILABLE\"}\n"},
		{"failed denial", 401, 503, failingIdentityResponse{}, "{\"error\":\"OWNER_UNAVAILABLE\"}\n"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w := httptest.NewRecorder()
			noStore(w)
			w.Header().Set("Access-Control-Allow-Origin", "http://app.invalid")
			// Existing cookie transitions may represent a completed durable
			// rotation or retirement. Response encoding must not change them.
			w.Header().Add("Set-Cookie", "test-cookie=; Max-Age=0; Secure; HttpOnly")
			if tc.status == 401 {
				w.Header().Set("WWW-Authenticate", "Bearer realm=\"identity\"")
			}
			respond(w, tc.status, tc.value)
			r := w.Result()
			challenge := ""
			if tc.want == 401 {
				challenge = "Bearer realm=\"identity\""
			}
			if r.StatusCode != tc.want || w.Body.String() != tc.body ||
				r.Header.Get("Content-Type") != "application/json; charset=utf-8" ||
				r.Header.Get("Cache-Control") != "no-store" ||
				r.Header.Get("X-Content-Type-Options") != "nosniff" ||
				r.Header.Get("Referrer-Policy") != "no-referrer" ||
				r.Header.Get("Access-Control-Allow-Origin") != "http://app.invalid" ||
				r.Header.Get("WWW-Authenticate") != challenge ||
				r.Header.Get("Set-Cookie") != "test-cookie=; Max-Age=0; Secure; HttpOnly" {
				t.Fatalf("status=%d headers=%v body=%q", r.StatusCode, r.Header, w.Body.String())
			}
		})
	}
}
