package session

import (
	"io"
	"net/http"
	"path"
	"strings"
)

// Reject noncanonical paths before ServeMux can clean, redirect, or dispatch
// them. This is transport admission, never session or permission authority.
func canonicalRequestPath(r *http.Request) bool {
	return r.URL != nil && r.URL.RawPath == "" && strings.HasPrefix(r.URL.Path, "/") && path.Clean(r.URL.Path) == r.URL.Path
}

// AdmitRequestTargets wraps native routing at both Identity listeners.
// Keep the native mux as the sole route matcher and operation dispatcher.
func AdmitRequestTargets(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !canonicalRequestPath(r) {
			respond(w, http.StatusBadRequest, map[string]string{"error": "INVALID_REQUEST"})
			return
		}
		next.ServeHTTP(w, r)
	})
}

// admitAuthorization is the single HTTP ingress for protected Identity routes.
// It only admits the credential representation; owner operations independently
// verify current session, role, permission and durable authority.
func admitAuthorization(w http.ResponseWriter, headers http.Header) (string, [32]byte, bool) {
	values := headers.Values("Authorization")
	if len(values) == 1 {
		if digest, err := bearerDigest(values[0]); err == nil {
			return values[0], digest, true
		}
	}
	w.Header().Set("WWW-Authenticate", `Bearer realm="identity"`)
	respond(w, http.StatusUnauthorized, map[string]string{"error": "UNAUTHORIZED"})
	return "", [32]byte{}, false
}

// Native credentials are never admitted through a browser transport. The
// absence of these fields is not authentication; each operation independently
// verifies its credential and authority. Undici sends Sec-Fetch-Mode alone
// for native server-side fetch; retain that existing transport.
func nativeRequestMetadata(r *http.Request) bool {
	for _, field := range []string{"Origin", "Cookie", "Sec-Fetch-Site", "Sec-Fetch-Dest", "Sec-Fetch-User",
		"Access-Control-Request-Method", "Access-Control-Request-Headers", "Access-Control-Request-Private-Network"} {
		if len(r.Header.Values(field)) != 0 {
			return false
		}
	}
	return true
}

func admitNativeTransport(w http.ResponseWriter, r *http.Request) bool {
	noStore(w)
	if !nativeRequestMetadata(r) {
		respond(w, http.StatusForbidden, map[string]string{"error": "FORBIDDEN"})
		return false
	}
	return true
}

// admitsJSONMedia admits only the HTTP JSON profile shared by the owner contracts:
// one media value, ASCII whitespace and at most one explicit UTF-8 charset.
func admitsJSONMedia(values []string) bool {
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

// admitsRequestEnvelope covers the common request-target and metadata profile.
// Native net/http owns transfer decoding and canonical header names. No
// authority or representation metadata may arrive in trailers.
func admitsRequestEnvelope(r *http.Request) bool {
	return r.Context().Err() == nil &&
		canonicalRequestPath(r) && r.URL.RawQuery == "" && !r.URL.ForceQuery && r.URL.Fragment == "" &&
		len(r.Header.Values("Content-Encoding")) == 0 &&
		len(r.Header.Values("Trailer")) == 0 && len(r.Trailer) == 0
}

func admitsEmptyRepresentation(r *http.Request) bool {
	return admitsRequestEnvelope(r) && r.ContentLength == 0 &&
		len(r.TransferEncoding) == 0 && len(r.Header.Values("Content-Type")) == 0
}

// admitEmptyRequest confirms EOF and the complete bodyless representation
// before owner access, including HTTP/2 streams with declared length zero.
func admitEmptyRequest(r *http.Request) bool {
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

// admitJSONRequest is the header-only admission step used before credential
// and owner checks. Chunked transfer or native HTTP/2 streaming may carry a
// bounded document; neither can change its representation after EOF.
func admitJSONRequest(r *http.Request, maxBody int64) bool {
	if maxBody <= 0 || !admitsRequestEnvelope(r) || !admitsJSONMedia(r.Header.Values("Content-Type")) ||
		r.Body == nil || r.ContentLength == 0 || r.ContentLength < -1 || r.ContentLength > maxBody {
		return false
	}
	return len(r.TransferEncoding) == 0 ||
		(len(r.TransferEncoding) == 1 && r.TransferEncoding[0] == "chunked" && r.ContentLength == -1)
}

// readJSONRequest admits one original bounded JSON representation. A declared
// length narrows the byte ceiling; EOF must preserve the admitted framing.
// Native server timeouts and operation-specific bounds remain authoritative.
func readJSONRequest(w http.ResponseWriter, r *http.Request, maxBody int64) ([]byte, bool) {
	if !admitJSONRequest(r, maxBody) {
		return nil, false
	}
	length, transfers := r.ContentLength, len(r.TransferEncoding)
	media := r.Header.Get("Content-Type")
	ceiling := maxBody
	if length >= 0 {
		ceiling = length
	}
	raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, ceiling))
	if err != nil || len(raw) == 0 || (length >= 0 && int64(len(raw)) != length) ||
		!admitJSONRequest(r, maxBody) || r.ContentLength != length ||
		len(r.TransferEncoding) != transfers || r.Header.Get("Content-Type") != media {
		return nil, false
	}
	return raw, true
}
