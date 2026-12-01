// Package jsonwire owns DSH's HTTP JSON representation profile.
// Domain decoding, authorization and command semantics remain with each owner.
package jsonwire

import (
	"io"
	"mime"
	"net/http"
	"strings"
)

// MediaType accepts a single JSON Content-Type, optionally declaring one
// explicit UTF-8 charset. MIME's general parser also accepts extended and
// identical repeated parameters; those are outside the DSH wire profile.
func MediaType(values []string) bool {
	if len(values) != 1 {
		return false
	}
	kind, params, err := mime.ParseMediaType(values[0])
	if err != nil || kind != "application/json" {
		return false
	}
	head, parameter, hasParameter := strings.Cut(values[0], ";")
	if !strings.EqualFold(strings.Trim(head, " \t"), "application/json") {
		return false
	}
	if !hasParameter {
		return true
	}
	name, _, assigned := strings.Cut(parameter, "=")
	return assigned && !strings.Contains(parameter, ";") &&
		strings.EqualFold(strings.Trim(name, " \t"), "charset") &&
		len(params) == 1 && strings.EqualFold(params["charset"], "utf-8")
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
