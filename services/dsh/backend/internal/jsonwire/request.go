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

// ReadCommand admits one bounded, unencoded JSON command representation.
// The caller owns strict decoding and validation of the command body.
func ReadCommand(w http.ResponseWriter, r *http.Request, limit int64) ([]byte, bool) {
	if !MediaType(r.Header.Values("Content-Type")) || len(r.Header.Values("Content-Encoding")) != 0 ||
		r.URL.RawQuery != "" || r.URL.ForceQuery || r.URL.Fragment != "" ||
		r.Body == nil || r.ContentLength == 0 || r.ContentLength < -1 || r.ContentLength > limit {
		return nil, false
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, limit))
	if err != nil || len(body) == 0 {
		return nil, false
	}
	return body, true
}
