package testfixture

import (
	"io"
	"net/http"
	"strings"
)

// InvalidEmptyRepresentations supplies malformed wire inputs, never a second admission implementation.
func InvalidEmptyRepresentations() map[string]func(*http.Request) {
	return map[string]func(*http.Request){
		"content-type":        func(r *http.Request) { r.Header.Set("Content-Type", "application/json") },
		"encoding":            func(r *http.Request) { r.Header.Set("Content-Encoding", "gzip") },
		"trailer-declaration": func(r *http.Request) { r.Header.Set("Trailer", "X-Result") },
		"trailers":            func(r *http.Request) { r.Trailer = http.Header{"X-Result": []string{"unexpected"}} },
		"hidden-content":      func(r *http.Request) { r.Body = io.NopCloser(strings.NewReader("x")); r.ContentLength = 0 },
		"unknown-length":      func(r *http.Request) { r.ContentLength = -1 },
		"chunked":             func(r *http.Request) { r.TransferEncoding = []string{"chunked"}; r.ContentLength = -1 },
	}
}
