// Package jsonwire owns DSH's HTTP JSON representation profile.
// Domain decoding, authorization and command semantics remain with each owner.
package jsonwire

import (
	"io"
	"net/http"
	"strings"
)

// MediaType admits only the HTTP JSON profile shared by the owner contracts:
// one media value, ASCII whitespace and at most one explicit UTF-8 charset.
func MediaType(values []string) bool {
	if len(values) != 1 || strings.ContainsFunc(values[0], func(r rune) bool {
		return r != '\t' && (r < ' ' || r > '~')
	}) {
		return false
	}
	media, parameter, found := strings.Cut(strings.ToLower(values[0]), ";")
	if strings.Trim(media, " \t") != "application/json" {
		return false
	}
	if !found {
		return true
	}
	name, value, assigned := strings.Cut(parameter, "=")
	value = strings.Trim(value, " \t")
	return assigned && strings.Trim(name, " \t") == "charset" &&
		(value == "utf-8" || value == `"utf-8"`)
}

// The native HTTP server decodes framing. Admit only the complete declared
// representation, never authority or representation metadata in trailers.
func admitsCommand(r *http.Request, limit int64) bool {
	return limit > 0 && MediaType(r.Header.Values("Content-Type")) &&
		len(r.Header.Values("Content-Encoding")) == 0 &&
		r.URL.RawQuery == "" && !r.URL.ForceQuery && r.URL.Fragment == "" &&
		len(r.Header.Values("Trailer")) == 0 && len(r.Trailer) == 0 &&
		r.Body != nil && r.ContentLength >= -1 && r.ContentLength != 0 && r.ContentLength <= limit &&
		(len(r.TransferEncoding) == 0 || (len(r.TransferEncoding) == 1 && r.TransferEncoding[0] == "chunked" && r.ContentLength == -1))
}

// ReadCommand admits one bounded, unencoded JSON command representation.
// The caller owns strict decoding and validation of the command body.
// Recheck the metadata after EOF, when net/http publishes trailers.
func ReadCommand(w http.ResponseWriter, r *http.Request, limit int64) ([]byte, bool) {
	if !admitsCommand(r, limit) {
		return nil, false
	}
	length := r.ContentLength
	ceiling := limit
	if length >= 0 {
		ceiling = length
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, ceiling))
	if err != nil || len(body) == 0 || (length >= 0 && int64(len(body)) != length) || !admitsCommand(r, limit) {
		return nil, false
	}
	return body, true
}
