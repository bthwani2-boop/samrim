package wallet

import (
	"bytes"
	"context"
	json "encoding/json/v2"
	"errors"
	"io"
	"net"
	"net/http"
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

// A status is returned without an error only after the complete response
// representation establishes the selected owner's success or denial within
// the original observation lifetime. The caller's earlier deadline wins.
// Unconfirmed responses are not evidence of a revoked credential or grant.
func requestOwnerDocument(ctx context.Context, client *http.Client, endpoint, auth string, destination any, limit int64, contract ownerDocumentContract, operation ...string) (int, error) {
	if client == nil || contract < identitySessionDocument || contract > sandboxProviderDocument {
		return 0, errors.New("owner request unavailable")
	}
	// Client.Timeout normally ends at response-body consumption. Admit the
	// same budget through strict decoding and classification instead. The
	// native transport respects this earlier context deadline without
	// renewing it on receipt of headers or EOF.
	if client.Timeout > 0 {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, client.Timeout)
		defer cancel()
	}
	current := func() error {
		if err := ctx.Err(); err != nil {
			return err
		}
		// A scheduled cancellation callback need not have run yet.
		if deadline, ok := ctx.Deadline(); ok && !time.Now().Before(deadline) {
			return context.DeadlineExceeded
		}
		return nil
	}
	if err := current(); err != nil {
		return 0, err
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
	if err := current(); err != nil {
		return 0, err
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
	if err := current(); err != nil {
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

// All direct owner evidence uses one uncached, unencoded JSON profile,
// whether a success or a denial. Accept-Encoding identity asks for an
// unencoded representation; it is not an admitted Content-Encoding value.
// Native net/http owns framing; only complete bounded objects are evidence.
func decodeBoundedOwnerReply(response *http.Response, destination any, limit int64) error {
	if response == nil || response.Body == nil || limit <= 0 || limit > maxOwnerReplyLimit {
		return errors.New("invalid owner response bound")
	}
	cache := response.Header.Values("Cache-Control")
	if len(cache) != 1 || !asciiOwnerField(cache[0]) || !strings.EqualFold(cache[0], "no-store") {
		return errors.New("invalid owner cache policy")
	}
	if !admitsJSONMedia(response.Header.Values("Content-Type")) {
		return errors.New("invalid owner response media type")
	}
	length := response.ContentLength
	transfer := response.TransferEncoding
	if response.Uncompressed || len(response.Header.Values("Content-Encoding")) != 0 ||
		length < -1 || length == 0 || length > limit ||
		(len(transfer) != 0 && (len(transfer) != 1 || transfer[0] != "chunked" || length != -1)) {
		return errors.New("invalid owner response representation")
	}
	ceiling := limit
	if length >= 0 {
		ceiling = length
	}
	body, err := io.ReadAll(io.LimitReader(response.Body, ceiling+1))
	if err != nil || len(body) == 0 || int64(len(body)) > ceiling || (length >= 0 && int64(len(body)) != length) {
		return errors.New("invalid owner response size")
	}
	// EOF publishes trailers. Never let them redefine initial controls.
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
