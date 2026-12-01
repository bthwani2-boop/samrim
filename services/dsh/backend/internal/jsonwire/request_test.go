package jsonwire

import (
	"errors"
	"io"
	"net/http/httptest"
	"strings"
	"testing"
)

type observedBody struct {
	io.Reader
	reads int
}

func (b *observedBody) Read(p []byte) (int, error) {
	b.reads++
	return b.Reader.Read(p)
}

func (*observedBody) Close() error { return nil }

func TestReadRepresentation(t *testing.T) {
	for _, tc := range []struct {
		name, media               string
		encoding, query, fragment string
		length                    int64
		valid                     bool
	}{
		{name: "plain", media: "application/json", length: 2, valid: true},
		{name: "explicit quoted utf8", media: "Application/JSON; Charset=\"UTF-8\"", length: 2, valid: true},
		{name: "stream", media: "application/json", length: -1, valid: true},
		{name: "duplicate charset", media: "application/json; charset=utf-8; charset=utf-8", length: 2},
		{name: "extended charset", media: "application/json; charset*=utf-8''utf-8", length: 2},
		{name: "continuation charset", media: "application/json; charset*0=utf-; charset*1=8", length: 2},
		{name: "empty separator", media: "application/json;", length: 2},
		{name: "trailing separator", media: "application/json; charset=utf-8;", length: 2},
		{name: "unknown parameter", media: "application/json; profile=example", length: 2},
		{name: "non utf8", media: "application/json; charset=latin1", length: 2},
		{name: "missing", length: 2},
		{name: "invalid MIME", media: "application/json; charset", length: 2},
		{name: "other media", media: "text/plain", length: 2},
		{name: "non HTTP whitespace", media: "\u00a0application/json", length: 2},
		{name: "Unicode whitespace after equals", media: "application/json; charset=\u00a0utf-8", length: 2},
		{name: "Unicode whitespace at end", media: "application/json; charset=utf-8\u00a0", length: 2},
		{name: "ASCII OWS", media: "Application/JSON \t;\tCharset \t=\t\"UTF-8\" ", length: 2, valid: true},
		{name: "encoded", media: "application/json", encoding: "gzip", length: 2},
		{name: "query", media: "application/json", query: "?x=1", length: 2},
		{name: "empty query", media: "application/json", query: "?", length: 2},
		{name: "fragment", media: "application/json", fragment: "x", length: 2},
		{name: "zero length", media: "application/json", length: 0},
		{name: "invalid length", media: "application/json", length: -2},
		{name: "declared over limit", media: "application/json", length: 3},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := httptest.NewRequest("POST", "/command"+tc.query, nil)
			body := &observedBody{Reader: strings.NewReader("{}")}
			r.Body, r.ContentLength, r.URL.Fragment = body, tc.length, tc.fragment
			if tc.media != "" {
				r.Header.Set("Content-Type", tc.media)
			}
			if tc.encoding != "" {
				r.Header.Set("Content-Encoding", tc.encoding)
			}
			data, ok := ReadCommand(httptest.NewRecorder(), r, 2)
			if ok != tc.valid {
				t.Fatalf("valid=%v want=%v", ok, tc.valid)
			}
			if ok && string(data) != "{}" {
				t.Fatalf("body=%q", data)
			}
			if !ok && (data != nil || body.reads != 0) {
				t.Fatal("invalid envelope read body")
			}
		})
	}
}

type failingReader struct{}

func (failingReader) Read([]byte) (int, error) { return 0, errors.New("read failed") }

func TestReadBodyFailures(t *testing.T) {
	for _, tc := range []struct {
		name string
		body io.Reader
	}{
		{"over limit", strings.NewReader("{}x")},
		{"empty stream", strings.NewReader("")},
		{"read error", failingReader{}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := httptest.NewRequest("POST", "/command", tc.body)
			r.ContentLength = -1
			r.Header.Set("Content-Type", "application/json")
			if b, ok := ReadCommand(httptest.NewRecorder(), r, 2); ok || b != nil {
				t.Fatalf("invalid body admitted: %q", b)
			}
		})
	}
	for _, duplicate := range []bool{false, true} {
		r := httptest.NewRequest("POST", "/command", strings.NewReader("{}"))
		r.Header.Set("Content-Type", "application/json")
		if duplicate {
			r.Header.Add("Content-Type", "application/json")
		} else {
			r.Body = nil
		}
		if _, ok := ReadCommand(httptest.NewRecorder(), r, 2); ok {
			t.Fatal("invalid envelope admitted")
		}
	}
}
