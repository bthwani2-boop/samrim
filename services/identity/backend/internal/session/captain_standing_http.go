package session

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	json "encoding/json/v2"
	"errors"
	"io"
	"mime"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"
)

var (
	ErrCaptainStandingNotApproved      = errors.New("captain standing not approved by DSH")
	ErrCaptainStandingOwnerUnavailable = errors.New("current DSH standing unavailable")
)

type CaptainStandingVerifier interface {
	Approved(context.Context, string, string) error
}
type CaptainStandingHTTP struct {
	endpoint string
	client   *http.Client
}

// The local integration constructor admits only an explicit loopback origin.
func NewCaptainStandingHTTP(base string) (*CaptainStandingHTTP, error) {
	return newCaptainStandingHTTP(base, nil)
}

// Container admission binds the exact private DSH peer to its dedicated trust anchor.
func NewContainerCaptainStandingHTTP(base, caPath string) (*CaptainStandingHTTP, error) {
	if base != "https://dsh:3344" || caPath == "" {
		return nil, errors.New("Captain standing requires the isolated DSH TLS peer")
	}
	pem, err := os.ReadFile(caPath)
	if err != nil {
		return nil, errors.New("Captain standing trust anchor unavailable")
	}
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM(pem) {
		return nil, errors.New("Captain standing trust anchor invalid")
	}
	return newCaptainStandingHTTP(base, &tls.Config{MinVersion: tls.VersionTLS12, RootCAs: roots})
}

func newCaptainStandingHTTP(base string, config *tls.Config) (*CaptainStandingHTTP, error) {
	root, err := url.Parse(base)
	if err != nil || root.Host == "" || root.User != nil || root.Opaque != "" || strings.ContainsAny(base, "?#") || root.RawPath != "" || (root.Path != "" && root.Path != "/") {
		return nil, errors.New("unsafe DSH Captain standing origin")
	}
	port, portErr := strconv.ParseUint(root.Port(), 10, 16)
	loopback := root.Hostname() == "127.0.0.1" || root.Hostname() == "localhost" || root.Hostname() == "::1"
	local := loopback && portErr == nil && port != 0 && ((root.Scheme == "http" && config == nil) || (root.Scheme == "https" && config != nil))
	container := base == "https://dsh:3344" && config != nil
	if !local && !container {
		return nil, errors.New("unsafe DSH Captain standing origin")
	}
	root.Path = "/v1/actors/me/captain-eligibility"
	// Never inherit ambient proxies or transparent decompression for a bearer read.
	transport := &http.Transport{TLSClientConfig: config, DisableCompression: true}
	return &CaptainStandingHTTP{endpoint: root.String(), client: &http.Client{
		Transport: transport, Timeout: 3 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}}, nil
}

// Approved admits only a complete decision from the current DSH owner.
// The eligibility route can return a matching APPROVED document or an
// explicit 403 denial. Transport and representation failures establish neither.
func (s *CaptainStandingHTTP) Approved(ctx context.Context, bearer, actorID string) error {
	if s == nil || s.client == nil {
		return ErrCaptainStandingOwnerUnavailable
	}
	if _, err := bearerDigest("Bearer " + bearer); err != nil || actorID == "" {
		return ErrCaptainStandingNotApproved
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, s.endpoint, nil)
	if err != nil {
		return ErrCaptainStandingOwnerUnavailable
	}
	req.Header.Set("Authorization", "Bearer "+bearer)
	req.Header.Set("Accept", "application/json")
	req.Header.Set("Accept-Encoding", "identity")
	req.Header.Set("Cache-Control", "no-store")
	resp, err := s.client.Do(req)
	if err != nil {
		return ErrCaptainStandingOwnerUnavailable
	}
	defer resp.Body.Close()
	switch resp.StatusCode {
	case http.StatusOK, http.StatusForbidden:
	default:
		return ErrCaptainStandingOwnerUnavailable
	}
	const limit int64 = 4096
	length := resp.ContentLength
	media := resp.Header.Values("Content-Type")
	cache := resp.Header.Values("Cache-Control")
	if resp.Uncompressed || length < -1 || length == 0 || length > limit ||
		(len(resp.TransferEncoding) != 0 && (len(resp.TransferEncoding) != 1 || resp.TransferEncoding[0] != "chunked" || length != -1)) ||
		len(media) != 1 || len(cache) != 1 || !strings.EqualFold(strings.TrimSpace(cache[0]), "no-store") || len(resp.Header.Values("Content-Encoding")) != 0 {
		return ErrCaptainStandingOwnerUnavailable
	}
	kind, params, err := mime.ParseMediaType(media[0])
	if err != nil || kind != "application/json" {
		return ErrCaptainStandingOwnerUnavailable
	}
	for key, value := range params {
		if key != "charset" || !strings.EqualFold(value, "utf-8") {
			return ErrCaptainStandingOwnerUnavailable
		}
	}
	ceiling := limit
	if length >= 0 {
		ceiling = length
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, ceiling+1))
	if err != nil || ctx.Err() != nil || len(raw) == 0 || int64(len(raw)) > ceiling ||
		(length >= 0 && int64(len(raw)) != length) {
		return ErrCaptainStandingOwnerUnavailable
	}
	// No late response control or content-format field may change the decision.
	for _, field := range []string{"Cache-Control", "Content-Type", "Content-Encoding", "WWW-Authenticate"} {
		if _, present := resp.Trailer[http.CanonicalHeaderKey(field)]; present {
			return ErrCaptainStandingOwnerUnavailable
		}
	}
	if resp.StatusCode == http.StatusForbidden {
		var denial struct {
			Error string `json:"error"`
		}
		if json.Unmarshal(raw, &denial, json.RejectUnknownMembers(true)) != nil || ctx.Err() != nil {
			return ErrCaptainStandingOwnerUnavailable
		}
		switch denial.Error {
		case "FORBIDDEN", "CAPTAIN_NOT_ELIGIBLE":
			return ErrCaptainStandingNotApproved
		default:
			return ErrCaptainStandingOwnerUnavailable
		}
	}
	// Required members must match the exact approved owner representation.
	var body struct {
		ActorID string `json:"actorId"`
		Status  string `json:"status"`
		Version int64  `json:"version"`
	}
	if json.Unmarshal(raw, &body, json.RejectUnknownMembers(true)) != nil || ctx.Err() != nil ||
		body.ActorID != actorID || body.Status != "APPROVED" || body.Version < 1 {
		return ErrCaptainStandingOwnerUnavailable
	}
	return nil
}
