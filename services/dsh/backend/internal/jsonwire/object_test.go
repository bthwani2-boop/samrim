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
