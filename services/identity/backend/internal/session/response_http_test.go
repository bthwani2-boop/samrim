package session

import (
	"errors"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"testing"
)

type failingIdentityResponse struct{}

func (failingIdentityResponse) MarshalJSON() ([]byte, error) {
	return []byte(`{"private":"credential"}`), errors.New("private encoding detail")
}

type rawIdentityResponse string

func (v rawIdentityResponse) MarshalJSON() ([]byte, error) {
	return []byte(v), nil
}

func TestIdentityResponseCompletesEncodingBeforeStatus(t *testing.T) {
	const unavailable = "{\"error\":\"OWNER_UNAVAILABLE\"}\n"
	for _, tc := range []struct {
		name         string
		status, want int
		value        any
		body         string
	}{
		{"success", 200, 200, map[string]string{"actorId": "actor-a"}, "{\"actorId\":\"actor-a\"}\n"},
		{"created", 201, 201, map[string]string{"actorId": "actor-a"}, "{\"actorId\":\"actor-a\"}\n"},
		{"denied", 401, 401, map[string]string{"error": "UNAUTHORIZED"}, "{\"error\":\"UNAUTHORIZED\"}\n"},
		{"unsupported value", 200, 503, make(chan int), unavailable},
		{"nonfinite value", 201, 503, math.Inf(1), unavailable},
		{"failed marshaler", 200, 503, failingIdentityResponse{}, unavailable},
		{"failed denial", 401, 503, failingIdentityResponse{}, unavailable},
		{"invalid UTF-8 value", 200, 503, map[string]string{"actorId": string([]byte{0xff})}, unavailable},
		{"invalid UTF-8 name", 200, 503, map[string]string{string([]byte{0xff}): "private"}, unavailable},
		{"duplicate decoded names", 201, 503, rawIdentityResponse(`{"nested":{"id":"a","\u0069d":"b"}}`), unavailable},
		{"unpaired surrogate value", 200, 503, rawIdentityResponse(`{"id":"\ud800"}`), unavailable},
		{"unpaired surrogate name", 401, 503, rawIdentityResponse(`{"\udc00":"private"}`), unavailable},
		{"valid Unicode", 200, 200, map[string]string{"actorId": "صالح😀"}, "{\"actorId\":\"صالح😀\"}\n"},
		{"wire representation", 200, 200, struct {
			HTML  string   `json:"html"`
			Items []string `json:"items"`
			Count int      `json:"count,omitempty"`
		}{HTML: "<>&"}, "{\"html\":\"\\u003c\\u003e\\u0026\",\"items\":null}\n"},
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
			defer r.Body.Close()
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

func TestIdentityResponseStrictOnHTTPTransport(t *testing.T) {
	for _, http2 := range []bool{false, true} {
		name := "HTTP1"
		if http2 {
			name = "HTTP2"
		}
		t.Run(name, func(t *testing.T) {
			srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/invalid" {
					respond(w, 200, rawIdentityResponse(`{"id":"a","\u0069d":"b"}`))
					return
				}
				respond(w, 200, map[string]string{"actorId": "actor-a"})
			}))
			srv.EnableHTTP2 = http2
			if http2 {
				srv.StartTLS()
			} else {
				srv.Start()
			}
			defer srv.Close()
			for _, tc := range []struct {
				path   string
				status int
				body   string
			}{
				{"/invalid", 503, "{\"error\":\"OWNER_UNAVAILABLE\"}\n"},
				{"/valid", 200, "{\"actorId\":\"actor-a\"}\n"},
			} {
				res, err := srv.Client().Get(srv.URL + tc.path)
				if err != nil {
					t.Fatal(err)
				}
				body, err := io.ReadAll(res.Body)
				res.Body.Close()
				if err != nil {
					t.Fatal(err)
				}
				if res.StatusCode != tc.status || string(body) != tc.body || (res.ProtoMajor == 2) != http2 {
					t.Fatalf("status=%d protocol=%s body=%q", res.StatusCode, res.Proto, body)
				}
			}
		})
	}
}
