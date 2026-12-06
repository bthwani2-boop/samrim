package wallet

import (
	"bytes"
	"context"
	json "encoding/json/v2"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

const (
	smallOwnerReplyLimit = 4096
	maxOwnerReplyLimit   = 262144
)

// The caller selects its actual owner contract, not a guessed contract from
// an HTTP status or a shared error vocabulary. Public health and provider
// evidence admit only successful documents.
type ownerDocumentContract uint8

const (
	identitySessionDocument ownerDocumentContract = iota + 1
	identityFinanceDocument
	identityGrantReadinessDocument
	dshStandingDocument
	identityHealthDocument
	dshHealthDocument
	dshCaptainStandingDocument
	sandboxProviderDocument
)

// Isolated direct owners emit uncompressed JSON. Never silently decompress,
// follow redirects, or use an ambient proxy for authority-bearing evidence.
func ownerHTTPClient(dialTimeout, totalTimeout time.Duration, keepAlive bool) *http.Client {
	return &http.Client{
		Transport: &http.Transport{
			Proxy:                  nil,
			DialContext:            (&net.Dialer{Timeout: dialTimeout, KeepAlive: 30 * time.Second}).DialContext,
			DisableCompression:     true,
			DisableKeepAlives:      !keepAlive,
			MaxIdleConns:           16,
			IdleConnTimeout:        90 * time.Second,
			MaxResponseHeaderBytes: 16384,
		},
		Timeout:       totalTimeout,
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse },
	}
}

var isolatedOwnerClient = ownerHTTPClient(2*time.Second, 2*time.Second, true)

type ownerPeers struct {
	identity      identityReader
	dshOrigin     string
	containerMode bool
}

// Admit both original owner connections for every serving operation.
// A rejected startup configuration is not an uncertain financial command.
func newOwnerPeers(identityOrigin, dshOrigin string, containerMode bool) (ownerPeers, error) {
	identity, err := newIdentityReader(identityOrigin, containerMode)
	if err != nil {
		return ownerPeers{}, err
	}
	if err := validateDSHOrigin(dshOrigin, containerMode); err != nil {
		return ownerPeers{}, err
	}
	return ownerPeers{identity: identity, dshOrigin: dshOrigin, containerMode: containerMode}, nil
}

func validLoopbackOwnerOrigin(origin string) bool {
	u, err := url.Parse(origin)
	if err != nil || u.Scheme != "http" || u.Hostname() != "127.0.0.1" ||
		u.User != nil || u.Path != "" || u.RawPath != "" || u.RawQuery != "" ||
		u.Fragment != "" || u.Opaque != "" || u.ForceQuery || u.String() != origin {
		return false
	}
	port, err := strconv.ParseUint(u.Port(), 10, 16)
	return err == nil && port > 0
}

// A status is returned without an error only after the complete response
// representation establishes the selected owner's success or denial.
// Unconfirmed responses are not evidence of a revoked credential or grant.
func requestOwnerDocument(ctx context.Context, client *http.Client, endpoint, auth string, destination any, limit int64, contract ownerDocumentContract, operation ...string) (int, error) {
	if client == nil || ctx.Err() != nil || contract < identitySessionDocument || contract > sandboxProviderDocument {
		return 0, errors.New("owner request unavailable")
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return 0, err
	}
	request.Header.Set("Accept", "application/json")
	request.Header.Set("Accept-Encoding", "identity")
	request.Header.Set("Cache-Control", "no-store")
	if auth != "" {
		request.Header.Set("Authorization", auth)
	}
	if len(operation) != 0 || contract == identityGrantReadinessDocument {
		if len(operation) != 1 || operation[0] == "" || !strings.HasSuffix(endpoint, "/v1/internal/browser/owner-session") {
			return 0, errors.New("invalid owner grant request")
		}
		if contract == identityGrantReadinessDocument {
			if auth != "" || operation[0] != "getCurrentCustomerWalletBalance" || destination != nil {
				return 0, errors.New("invalid owner readiness request")
			}
		} else if !validOwnerGrant(auth) || (contract != identitySessionDocument && contract != identityFinanceDocument) {
			return 0, errors.New("invalid owner grant request")
		}
		request.Header.Set("X-Bthwani-Owner-Operation", operation[0])
	}
	response, err := client.Do(request)
	if err != nil {
		return 0, err
	}
	defer response.Body.Close()
	// Every admitted owner document, including synthetic provider evidence,
	// uses the same uncached response profile. A cacheable funding receipt
	// cannot establish the current provider state required for posting.
	if !admitsOwnerToken(response.Header.Values("Cache-Control"), "no-store") {
		return 0, errors.New("invalid owner cache policy")
	}
	if contract == identityGrantReadinessDocument && response.StatusCode != http.StatusUnauthorized {
		return 0, errors.New("unexpected grant readiness result")
	}
	if response.StatusCode == http.StatusOK {
		err = decodeBoundedOwnerReply(response, destination, limit)
	} else {
		err = decodeOwnerDenial(response, contract, limit)
	}
	if err != nil {
		return 0, err
	}
	if err := ctx.Err(); err != nil {
		return 0, err
	}
	return response.StatusCode, nil
}

// Identity and DSH publish different exact error envelopes. The session
// endpoint does not publish 403; only the permission endpoint does.
// A denial never populates the caller's success destination.
func decodeOwnerDenial(response *http.Response, contract ownerDocumentContract, limit int64) error {
	field, code := "", ""
	switch contract {
	case identitySessionDocument, identityFinanceDocument, identityGrantReadinessDocument:
		field = "error"
		switch response.StatusCode {
		case http.StatusUnauthorized:
			challenge := response.Header.Values("WWW-Authenticate")
			if len(challenge) != 1 || challenge[0] != "Bearer realm=\"identity\"" {
				return errors.New("invalid Identity bearer challenge")
			}
			code = "UNAUTHORIZED"
		case http.StatusForbidden:
			if contract == identityFinanceDocument {
				code = "FORBIDDEN"
			}
		}
	case dshCaptainStandingDocument:
		field = "error"
		switch response.StatusCode {
		case http.StatusUnauthorized:
			challenge := response.Header.Values("WWW-Authenticate")
			if len(challenge) != 1 || challenge[0] != `Bearer realm="dsh"` {
				return errors.New("invalid DSH bearer challenge")
			}
			code = "UNAUTHORIZED"
		case http.StatusForbidden:
			var denial map[string]string
			if err := decodeBoundedOwnerReply(response, &denial, limit); err != nil {
				return err
			}
			if len(denial) != 1 || (denial["error"] != "FORBIDDEN" && denial["error"] != "CAPTAIN_NOT_ELIGIBLE") {
				return errors.New("invalid Captain standing denial")
			}
			return nil
		}
	case dshStandingDocument:
		field = "code"
		switch response.StatusCode {
		case http.StatusUnauthorized:
			code = "UNAUTHENTICATED"
		case http.StatusForbidden:
			code = "STORE_OPERATION_FORBIDDEN"
		}
	}
	if code == "" {
		return errors.New("unconfirmed owner response status")
	}
	var denial map[string]string
	if err := decodeBoundedOwnerReply(response, &denial, limit); err != nil {
		return err
	}
	if len(denial) != 1 || denial[field] != code {
		return errors.New("invalid owner denial document")
	}
	return nil
}

// Owner control fields use HTTP ASCII syntax, not Unicode case equivalence.
// In particular, Unicode folding must not turn an invalid directive into
// an admitted no-store token. HTTP optional whitespace is SP or HTAB.
func asciiOwnerField(value string) bool {
	return !strings.ContainsFunc(value, func(r rune) bool {
		return r != '\t' && (r < ' ' || r > '~')
	})
}

func admitsOwnerToken(values []string, token string) bool {
	return len(values) == 1 && asciiOwnerField(values[0]) && strings.EqualFold(values[0], token)
}

// admitsJSONMedia admits only the HTTP JSON profile shared by the owner contracts:
// one media value, ASCII whitespace and at most one explicit UTF-8 charset.
func admitsJSONMedia(values []string) bool {
	if len(values) != 1 || !asciiOwnerField(values[0]) {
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

// net/http owns HTTP framing. Admit one complete bounded JSON object and
// its initial metadata, never a late redefinition of response controls.
func decodeBoundedOwnerReply(response *http.Response, destination any, limit int64) error {
	if response == nil || response.Body == nil || limit <= 0 || limit > maxOwnerReplyLimit {
		return errors.New("invalid owner response bound")
	}
	length := response.ContentLength
	encodings := response.Header.Values("Content-Encoding")
	contentTypes := response.Header.Values("Content-Type")
	if response.Uncompressed ||
		(len(encodings) != 0 && !admitsOwnerToken(encodings, "identity")) ||
		length < -1 || length == 0 || length > limit ||
		(len(response.TransferEncoding) != 0 &&
			(len(response.TransferEncoding) != 1 || response.TransferEncoding[0] != "chunked" || length != -1)) {
		return errors.New("invalid owner response representation")
	}
	if !admitsJSONMedia(contentTypes) {
		return errors.New("invalid owner response media type")
	}
	ceiling := limit
	if length >= 0 {
		ceiling = length
	}
	body, err := io.ReadAll(io.LimitReader(response.Body, ceiling+1))
	if err != nil || int64(len(body)) > ceiling || (length >= 0 && int64(len(body)) != length) {
		return errors.New("invalid owner response size")
	}
	for _, field := range []string{"Cache-Control", "Content-Type", "Content-Encoding", "WWW-Authenticate"} {
		if _, present := response.Trailer[http.CanonicalHeaderKey(field)]; present {
			return errors.New("invalid owner response trailer")
		}
	}
	trimmed := bytes.Trim(body, " \t\r\n")
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return errors.New("owner response must be a JSON object")
	}
	// JSON v2 rejects duplicate names, invalid Unicode and unknown members.
	return json.Unmarshal(body, destination, json.RejectUnknownMembers(true))
}
