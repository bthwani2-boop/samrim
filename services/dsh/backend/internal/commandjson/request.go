// Package commandjson owns DSH's inbound HTTP JSON representation admission.
// Domain decoding, authorization and command semantics remain with each owner.
package commandjson

import (
	"io"
	"mime"
	"net/http"
	"strings"
)

// Read accepts one unencoded JSON representation, optionally declaring a
// single explicit UTF-8 charset. MIME's general parser also accepts extended
// and identical repeated parameters; those are outside this command profile.
func Read(w http.ResponseWriter, r *http.Request, limit int64) ([]byte, bool) {
	media := r.Header.Values("Content-Type")
	if len(media) != 1 || len(r.Header.Values("Content-Encoding")) != 0 ||
		r.URL.RawQuery != "" || r.URL.ForceQuery || r.URL.Fragment != "" ||
		r.Body == nil || r.ContentLength == 0 || r.ContentLength < -1 || r.ContentLength > limit {
		return nil, false
	}
	kind, params, err := mime.ParseMediaType(media[0])
	if err != nil || kind != "application/json" {
		return nil, false
	}
	head, parameter, hasParameter := strings.Cut(media[0], ";")
	if !strings.EqualFold(strings.Trim(head, " \t"), "application/json") {
		return nil, false
	}
	if hasParameter {
		name, _, assigned := strings.Cut(parameter, "=")
		if !assigned || strings.Contains(parameter, ";") ||
			!strings.EqualFold(strings.Trim(name, " \t"), "charset") ||
			len(params) != 1 || !strings.EqualFold(params["charset"], "utf-8") {
			return nil, false
		}
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, limit))
	if err != nil || len(body) == 0 {
		return nil, false
	}
	return body, true
}
