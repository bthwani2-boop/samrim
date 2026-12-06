package jsonwire

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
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

type lateCommandTrailer struct {
	io.Reader
	request *http.Request
}

func (b *lateCommandTrailer) Read(p []byte) (int, error) {
	n, err := b.Reader.Read(p)
	if err == io.EOF {
		b.request.Trailer = http.Header{"X-Owner-Fact": []string{"uncontracted"}}
	}
	return n, err
}
func (*lateCommandTrailer) Close() error { return nil }

func TestCommandRequiresCompleteFraming(t *testing.T) {
	for _, tc := range []struct {
		name         string
		adjust       func(*http.Request)
		readsAllowed bool
	}{
		{"short-declaration", func(r *http.Request) { r.ContentLength = 1 }, true},
		{"long-declaration", func(r *http.Request) { r.ContentLength = 3 }, true},
		{"contradictory-transfer", func(r *http.Request) { r.TransferEncoding = []string{"chunked"} }, false},
		{"unsupported-transfer", func(r *http.Request) { r.ContentLength = -1; r.TransferEncoding = []string{"gzip"} }, false},
		{"multiple-transfers", func(r *http.Request) { r.ContentLength = -1; r.TransferEncoding = []string{"gzip", "chunked"} }, false},
		{"announced-trailer", func(r *http.Request) { r.Header.Set("Trailer", "X-Owner-Fact") }, false},
		{"initial-trailer", func(r *http.Request) { r.Trailer = http.Header{"X-Owner-Fact": []string{"uncontracted"}} }, false},
		{"late-trailer", func(r *http.Request) { r.Body = &lateCommandTrailer{Reader: r.Body, request: r} }, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := httptest.NewRequest(http.MethodPost, "/command", nil)
			body := &observedBody{Reader: strings.NewReader("{}")}
			r.Body, r.ContentLength = body, 2
			r.Header.Set("Content-Type", "application/json")
			tc.adjust(r)
			raw, ok := ReadCommand(httptest.NewRecorder(), r, 4)
			if ok || raw != nil {
				t.Errorf("invalid command admitted: %q", raw)
			}
			if !tc.readsAllowed && body.reads != 0 {
				t.Errorf("rejected header read body")
			}
		})
	}
	var accepted atomic.Int32
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if raw, ok := ReadCommand(w, r, 4); ok && string(raw) == "{}" {
			accepted.Add(1)
			w.WriteHeader(200)
			return
		}
		w.WriteHeader(400)
	})
	for _, h2 := range []bool{false, true} {
		t.Run(fmt.Sprintf("native-http2=%t", h2), func(t *testing.T) {
			server := httptest.NewUnstartedServer(handler)
			if h2 {
				server.EnableHTTP2 = true
				server.StartTLS()
			} else {
				server.Start()
			}
			defer server.Close()
			for _, trailer := range []bool{true, false} {
				before := accepted.Load()
				req, err := http.NewRequest(http.MethodPost, server.URL+"/command", strings.NewReader("{}"))
				if err != nil {
					t.Fatal(err)
				}
				req.ContentLength = -1
				req.Header.Set("Content-Type", "application/json")
				if trailer {
					req.Trailer = http.Header{"X-Owner-Fact": []string{"uncontracted"}}
				}
				res, err := server.Client().Do(req)
				if err != nil {
					t.Fatal(err)
				}
				_, err = io.Copy(io.Discard, res.Body)
				_ = res.Body.Close()
				if err != nil {
					t.Fatal(err)
				}
				want, wantCalls := 200, int32(1)
				if trailer {
					want, wantCalls = 400, 0
				}
				if (res.ProtoMajor == 2) != h2 || res.StatusCode != want || accepted.Load()-before != wantCalls {
					t.Errorf("native command framing accepted wrong representation: h2=%t trailer=%t status=%d calls=%d", h2, trailer, res.StatusCode, accepted.Load()-before)
				}
			}
		})
	}
}

func TestEmptyRepresentation(t *testing.T) {
	for _, tc := range []struct {
		name  string
		alter func(*http.Request)
		want  bool
	}{
		{"empty", func(*http.Request) {}, true},
		{"nil", func(r *http.Request) { r.Body = nil }, true},
		{"query", func(r *http.Request) { r.URL.RawQuery = "after=a" }, true},
		{"leading empty query field", func(r *http.Request) { r.URL.RawQuery = "&after=a" }, false},
		{"trailing empty query field", func(r *http.Request) { r.URL.RawQuery = "after=a&" }, false},
		{"internal empty query field", func(r *http.Request) { r.URL.RawQuery = "after=a&&limit=2" }, false},
		{"only empty query fields", func(r *http.Request) { r.URL.RawQuery = "&&" }, false},
		{"two selectors", func(r *http.Request) { r.URL.RawQuery = "after=a&limit=2" }, true},
		{"encoded ampersand", func(r *http.Request) { r.URL.RawQuery = "q=%D8%B9%26a" }, true},
		{"explicit empty value", func(r *http.Request) { r.URL.RawQuery = "q=" }, true},
		{"force query", func(r *http.Request) { r.URL.ForceQuery = true }, false},
		{"unknown length", func(r *http.Request) { r.ContentLength = -1 }, false},
		{"length", func(r *http.Request) { r.ContentLength = 1 }, false},
		{"transfer", func(r *http.Request) { r.TransferEncoding = []string{"chunked"} }, false},
		{"empty media header", func(r *http.Request) { r.Header.Set("Content-Type", "") }, false},
		{"late trailer", func(r *http.Request) { r.Body = &lateCommandTrailer{Reader: strings.NewReader(""), request: r} }, false},
		{"read failure", func(r *http.Request) { r.Body = io.NopCloser(failingReader{}) }, false},
		{"cancelled", func(r *http.Request) {
			ctx, cancel := context.WithCancel(r.Context())
			cancel()
			*r = *r.WithContext(ctx)
		}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := httptest.NewRequest("GET", "/read", nil)
			tc.alter(r)
			if got := ReadEmpty(r); got != tc.want {
				t.Fatalf("got %v want %v", got, tc.want)
			}
		})
	}
	for _, h2 := range []bool{false, true} {
		t.Run(fmt.Sprintf("native-http2=%t", h2), func(t *testing.T) {
			server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if ReadEmpty(r) {
					w.WriteHeader(204)
				} else {
					w.WriteHeader(400)
				}
			}))
			server.EnableHTTP2 = h2
			if h2 {
				server.StartTLS()
			} else {
				server.Start()
			}
			defer server.Close()
			for _, tc := range []struct {
				query string
				media string
				body  string
				want  int
			}{
				{"after=a", "", "", 204},
				{"after=a", "application/json", "", 400},
				{"after=a", "", "x", 400},
				{"&after=a", "", "", 400},
				{"after=a&", "", "", 400},
				{"after=a&&limit=2", "", "", 400},
				{"&&", "", "", 400},
				{"q=%D8%B9%26a&limit=2", "", "", 204},
				{"q=", "", "", 204},
			} {
				req, err := http.NewRequest("GET", server.URL+"/read?"+tc.query, strings.NewReader(tc.body))
				if err != nil {
					t.Fatal(err)
				}
				if tc.media != "" {
					req.Header.Set("Content-Type", tc.media)
				}
				res, err := server.Client().Do(req)
				if err != nil {
					t.Fatal(err)
				}
				res.Body.Close()
				if res.StatusCode != tc.want || (res.ProtoMajor == 2) != h2 {
					t.Fatalf("status %d protocol %s", res.StatusCode, res.Proto)
				}
			}
		})
	}
}

func TestCancelledCommandRepresentation(t *testing.T) {
	r := httptest.NewRequest("POST", "/command", strings.NewReader("{}"))
	r.Header.Set("Content-Type", "application/json")
	ctx, cancel := context.WithCancel(r.Context())
	cancel()
	if _, ok := ReadCommand(httptest.NewRecorder(), r.WithContext(ctx), 2); ok {
		t.Fatal("cancelled command admitted")
	}
}

func TestSingleSelectorAdmission(t *testing.T) {
	for _, tc := range []struct {
		raw, name, want string
		optional, ok    bool
	}{
		{"", "after", "", true, true},
		{"", "after", "", false, false},
		{"after=store-a", "after", "store-a", true, true},
		{"%61fter=store%2Da", "after", "store-a", true, true},
		{"expectedVersion=0", "expectedVersion", "0", false, true},
		{"after=x%26y", "after", "x&y", true, true},
		{"after", "after", "", true, false},
		{"after=", "after", "", true, false},
		{"after=%ZZ", "after", "", true, false},
		{"&after=x", "after", "", true, false},
		{"after=x&", "after", "", true, false},
		{"after=x&&after=y", "after", "", true, false},
		{"after=x&after=y", "after", "", true, false},
		{"after=x&%61fter=y", "after", "", true, false},
		{"after=x&actorId=y", "after", "", true, false},
		{"actorId=x", "after", "", true, false},
		{"after=x;y=z", "after", "", true, false},
	} {
		if got, ok := SingleSelector(tc.raw, tc.name, tc.optional); got != tc.want || ok != tc.ok {
			t.Errorf("%q: got %q/%v, want %q/%v", tc.raw, got, ok, tc.want, tc.ok)
		}
	}
}

type framingChangeAtEOF struct {
	io.Reader
	change func()
}

func (b framingChangeAtEOF) Read(p []byte) (int, error) {
	n, err := b.Reader.Read(p)
	if err == io.EOF {
		b.change()
	}
	return n, err
}

func (framingChangeAtEOF) Close() error { return nil }

func TestRequestFramingCannotChangeAtEOF(t *testing.T) {
	for _, tc := range []struct {
		name   string
		adjust func(*http.Request)
	}{
		{"length", func(r *http.Request) { r.ContentLength = -1 }},
		{"media", func(r *http.Request) { r.Header.Set("Content-Type", "text/plain") }},
		{"different admitted media", func(r *http.Request) { r.Header.Set("Content-Type", "application/json; charset=utf-8") }},
		{"transfer", func(r *http.Request) { r.TransferEncoding = []string{"gzip"} }},
	} {
		t.Run("command/"+tc.name, func(t *testing.T) {
			r := httptest.NewRequest(http.MethodPost, "/command", nil)
			r.Header.Set("Content-Type", "application/json")
			r.ContentLength = 2
			r.Body = framingChangeAtEOF{Reader: strings.NewReader("{}"), change: func() { tc.adjust(r) }}
			_, admitted := ReadCommand(httptest.NewRecorder(), r, 8)
			if admitted {
				t.Fatal("changed command framing admitted")
			}
		})
		t.Run("empty/"+tc.name, func(t *testing.T) {
			r := httptest.NewRequest(http.MethodGet, "/read", nil)
			r.Body = framingChangeAtEOF{Reader: strings.NewReader(""), change: func() { tc.adjust(r) }}
			if ReadEmpty(r) {
				t.Fatal("changed empty framing admitted")
			}
		})
	}
}
