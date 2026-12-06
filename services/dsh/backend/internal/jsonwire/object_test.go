package jsonwire

import (
	"net/http/httptest"
	"strings"
	"testing"
)

func TestDecodeObjectBoundaries(t *testing.T) {
	type payload struct {
		Value string `json:"value"`
	}
	for _, tc := range []struct {
		name          string
		body          string
		media         string
		suffix        string
		limit         int64
		unknownLength bool
		want          bool
	}{
		{"exact", "{\"value\":\"ok\"}", "application/json", "", 14, false, true},
		{"utf8", "{\"value\":\"بثواني\"}", "application/json; charset=UTF-8", "", 128, false, true},
		{"duplicate-escaped", "{\"value\":\"a\",\"\\u0076alue\":\"b\"}", "application/json", "", 128, false, false},
		{"unknown", "{\"value\":\"a\",\"extra\":true}", "application/json", "", 128, false, false},
		{"trailing", "{\"value\":\"a\"}{}", "application/json", "", 128, false, false},
		{"case", "{\"Value\":\"a\"}", "application/json", "", 128, false, false},
		{"null", "null", "application/json", "", 128, false, false},
		{"array", "[]", "application/json", "", 128, false, false},
		{"scalar", "true", "application/json", "", 128, false, false},
		{"leading JSON whitespace", " \t\r\n{\"value\":\"ok\"}", "application/json", "", 128, false, true},
		{"query", "{\"value\":\"a\"}", "application/json", "?x=1", 128, false, false},
		{"empty-query", "{\"value\":\"a\"}", "application/json", "?", 128, false, false},
		{"declared-over-limit", "{\"value\":\"ok\"}", "application/json", "", 13, false, false},
		{"stream-over-limit", "{\"value\":\"ok\"}", "application/json", "", 13, true, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest("PUT", "/command"+tc.suffix, strings.NewReader(tc.body))
			req.Header.Set("Content-Type", tc.media)
			if tc.unknownLength {
				req.ContentLength = -1
			}
			var result payload
			if got := (DecodeObject(httptest.NewRecorder(), req, tc.limit, &result) == nil); got != tc.want {
				t.Fatalf("decode=%v want=%v", got, tc.want)
			}
			if tc.want && result.Value == "" {
				t.Fatal("missing decoded value")
			}
		})
	}
}

func TestDecodeObjectRequiredMembers(t *testing.T) {
	type payload struct {
		Enabled  bool    `json:"enabled"`
		Version  int     `json:"version"`
		Optional *string `json:"optional"`
	}
	for _, tc := range []struct {
		name, body string
		required   []string
		want       bool
	}{
		{"explicit zero and false", `{"enabled":false,"version":0}`, []string{"enabled", "version"}, true},
		{"missing boolean", `{"version":0}`, []string{"enabled", "version"}, false},
		{"missing version", `{"enabled":false}`, []string{"enabled", "version"}, false},
		{"null required", `{"enabled":null,"version":0}`, []string{"enabled", "version"}, false},
		{"null optional", `{"enabled":false,"version":0,"optional":null}`, []string{"enabled", "version"}, false},
		{"non-null optional", `{"enabled":false,"version":0,"optional":""}`, []string{"enabled", "version"}, true},
		{"escaped member", `{"\u0065nabled":false,"version":0}`, []string{"enabled", "version"}, true},
		{"duplicate escaped", `{"enabled":false,"\u0065nabled":true,"version":0}`, []string{"enabled", "version"}, false},
		{"unknown member", `{"enabled":false,"version":0,"other":false}`, []string{"enabled", "version"}, false},
		{"ordinary nullable contract", `{"optional":null}`, nil, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest("POST", "/command", strings.NewReader(tc.body))
			req.Header.Set("Content-Type", "application/json")
			var result payload
			if got := DecodeObject(httptest.NewRecorder(), req, 1024, &result, tc.required...) == nil; got != tc.want {
				t.Fatalf("admitted=%v want=%v", got, tc.want)
			}
		})
	}
}
