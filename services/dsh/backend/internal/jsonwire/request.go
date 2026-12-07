// Package jsonwire owns DSH's HTTP JSON representation profile.
// Domain decoding, authorization and command semantics remain with each owner.
package jsonwire

import (
	"io"
	"net/http"
	"net/url"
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

// validQuerySegments admits the raw query field framing, not endpoint-specific
// selectors. net/url intentionally ignores empty segments; the DSH owner
// rejects those representations instead of silently normalizing them.
// Percent-encoded delimiters and explicitly empty values retain their meaning.
func validQuerySegments(raw string) bool {
	return raw == "" || (!strings.HasPrefix(raw, "&") && !strings.HasSuffix(raw, "&") && !strings.Contains(raw, "&&"))
}

// SingleSelector admits exactly one named, nonempty query value. An absent
// optional selector is distinct from an explicitly empty value. The owner
// of the operation validates the returned value against its own contract.
// Use net/url's error-reporting decoder and do not normalize away empty,
// repeated or unrecognized fields.
func SingleSelector(raw, name string, optional bool) (string, bool) {
	if raw == "" {
		return "", optional
	}
	if !validQuerySegments(raw) || strings.Contains(raw, "&") {
		return "", false
	}
	values, err := url.ParseQuery(raw)
	if err != nil || len(values) != 1 || len(values[name]) != 1 || values[name][0] == "" {
		return "", false
	}
	return values[name][0], true
}

// The native HTTP server decodes framing. Admit only the complete declared
// representation, never authority or representation metadata in trailers.
func admitsRepresentation(r *http.Request) bool {
	return r.Context().Err() == nil && r.URL != nil && !r.URL.ForceQuery && r.URL.Fragment == "" &&
		validQuerySegments(r.URL.RawQuery) &&
		len(r.Header.Values("Content-Encoding")) == 0 && len(r.Header.Values("Trailer")) == 0 && len(r.Trailer) == 0
}

func admitsCommand(r *http.Request, limit int64) bool {
	return limit > 0 && admitsRepresentation(r) && MediaType(r.Header.Values("Content-Type")) &&
		r.URL.RawQuery == "" &&
		r.Body != nil && r.ContentLength >= -1 && r.ContentLength != 0 && r.ContentLength <= limit &&
		(len(r.TransferEncoding) == 0 || (len(r.TransferEncoding) == 1 && r.TransferEncoding[0] == "chunked" && r.ContentLength == -1))
}

// ReadCommand admits one bounded, unencoded JSON command representation.
// The caller owns strict decoding and validation of the command body.
// EOF must preserve the original admitted framing, including its length.
func ReadCommand(w http.ResponseWriter, r *http.Request, limit int64) ([]byte, bool) {
	if !admitsCommand(r, limit) {
		return nil, false
	}
	length, transfers := r.ContentLength, len(r.TransferEncoding)
	media := r.Header.Get("Content-Type")
	ceiling := limit
	if length >= 0 {
		ceiling = length
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, ceiling))
	if err != nil || len(body) == 0 || (length >= 0 && int64(len(body)) != length) ||
		!admitsCommand(r, limit) || r.ContentLength != length ||
		len(r.TransferEncoding) != transfers || r.Header.Get("Content-Type") != media {
		return nil, false
	}
	return body, true
}

func admitsEmptyRepresentation(r *http.Request) bool {
	return admitsRepresentation(r) && r.ContentLength == 0 &&
		len(r.TransferEncoding) == 0 && len(r.Header.Values("Content-Type")) == 0
}

// ReadEmpty admits a complete bodyless request before and after EOF. Query
// fields belong to the endpoint contract, not the representation profile.
func ReadEmpty(r *http.Request) bool {
	if !admitsEmptyRepresentation(r) {
		return false
	}
	if r.Body != nil {
		var probe [1]byte
		if n, err := io.ReadFull(r.Body, probe[:]); n != 0 || err != io.EOF {
			return false
		}
	}
	return admitsEmptyRepresentation(r)
}
