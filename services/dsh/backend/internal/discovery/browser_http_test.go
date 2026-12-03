package discovery

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestPublicBrowserPreflightEnvelope(t *testing.T) {
	const origin = "http://localhost:8081"
	const target = "/v1/public/stores?limit=1"
	server := httptest.NewServer(&Server{AllowedOrigins: map[string]bool{origin: true}})
	defer server.Close()
	for _, tc := range []struct {
		name, route, body string
		headers           map[string]string
		status            int
	}{
		{"valid", target, "", map[string]string{"Access-Control-Request-Headers": "accept, content-type"}, 204},
		{"foreign", target, "", map[string]string{"Origin": "http://foreign.invalid"}, 403},
		{"body", target, "unexpected", nil, 403},
		{"cookie", target, "", map[string]string{"Cookie": "synthetic=value"}, 403},
		{"bearer", target, "", map[string]string{"Authorization": "Bearer synthetic"}, 403},
		{"private network", target, "", map[string]string{"Access-Control-Request-Private-Network": "true"}, 403},
		{"duplicate requested header", target, "", map[string]string{"Access-Control-Request-Headers": "accept, Accept"}, 403},
		{"private requested header", target, "", map[string]string{"Access-Control-Request-Headers": "authorization"}, 403},
		{"invalid representation", target, "", map[string]string{"Content-Encoding": "gzip"}, 403},
		{"content type on preflight", target, "", map[string]string{"Content-Type": "application/json"}, 403},
		{"wrong method", target, "", map[string]string{"Access-Control-Request-Method": "POST"}, 403},
		{"encoded path", "/v1/public/%73tores", "", nil, 403},
		{"unknown route", "/v1/public/unknown", "", nil, 403},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req, err := http.NewRequest(http.MethodOptions, server.URL+tc.route, strings.NewReader(tc.body))
			if err != nil {
				t.Fatal(err)
			}
			req.Header.Set("Origin", origin)
			req.Header.Set("Access-Control-Request-Method", "GET")
			for k, v := range tc.headers {
				req.Header.Set(k, v)
			}
			reply, err := server.Client().Do(req)
			if err != nil {
				t.Fatal(err)
			}
			defer reply.Body.Close()
			if reply.StatusCode != tc.status {
				t.Errorf("status=%d want=%d", reply.StatusCode, tc.status)
			}
			wantOrigin, wantMethod, wantHeaders := "", "", ""
			if tc.status == 204 {
				wantOrigin, wantMethod, wantHeaders = origin, "GET", "Accept, Content-Type"
			}
			if reply.Header.Get("Access-Control-Allow-Origin") != wantOrigin ||
				reply.Header.Get("Access-Control-Allow-Methods") != wantMethod ||
				reply.Header.Get("Access-Control-Allow-Headers") != wantHeaders ||
				reply.Header.Get("Access-Control-Allow-Credentials") != "" ||
				reply.Header.Get("Cache-Control") != "no-store" {
				t.Errorf("unexpected grant: %v", reply.Header)
			}
		})
	}
}
