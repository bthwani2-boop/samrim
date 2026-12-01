// Package identityaccess consumes canonical Identity decisions without owning
// principals, credentials, or permissions.
package identityaccess

import (
	"context"
	"crypto/tls"
	"encoding/base64"
	"encoding/json/v2"
	"io"
	"mime"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

const (
	identityJSONMediaType = "application/json"
	maxIdentityReplyBytes = 4096
	identityReadTimeout   = 3 * time.Second
	bearerBytes           = 32
)

// IdentitySessionHTTP reads current decisions directly from the Identity owner.
type IdentitySessionHTTP struct {
	endpoint       string
	permissionBase string
	client         *http.Client
}

func NewIdentitySessionHTTP(baseURL string) (*IdentitySessionHTTP, error) {
	root, err := url.Parse(baseURL)
	if err != nil || root.Hostname() == "" || root.User != nil ||
		root.Opaque != "" || root.RawPath != "" || strings.ContainsAny(baseURL, "?#") ||
		(root.Path != "" && root.Path != "/") || strings.HasSuffix(root.Host, ":") {
		return nil, ErrInvalidOrigin
	}
	if port := root.Port(); port != "" {
		number, err := strconv.ParseUint(port, 10, 16)
		if err != nil || number == 0 {
			return nil, ErrInvalidOrigin
		}
	}
	if root.Scheme != "https" &&
		!(root.Scheme == "http" && (root.Hostname() == "127.0.0.1" || root.Hostname() == "localhost")) {
		return nil, ErrInvalidOrigin
	}
	root.Path = "/v1/sessions/current"
	endpoint := root.String()
	root.Path = "/v1/operators/me/permissions/"
	return &IdentitySessionHTTP{
		endpoint:       endpoint,
		permissionBase: root.String(),
		client: &http.Client{
			// Owner credentials never transit ambient proxies or redirects.
			Transport: &http.Transport{
				Proxy:                  nil,
				DialContext:            (&net.Dialer{Timeout: identityReadTimeout, KeepAlive: 30 * time.Second}).DialContext,
				TLSClientConfig:        &tls.Config{MinVersion: tls.VersionTLS12},
				TLSHandshakeTimeout:    identityReadTimeout,
				ResponseHeaderTimeout:  identityReadTimeout,
				MaxResponseHeaderBytes: 16384,
				DisableCompression:     true,
				ForceAttemptHTTP2:      true,
				MaxIdleConns:           16,
				MaxIdleConnsPerHost:    4,
				IdleConnTimeout:        90 * time.Second,
			},
			Timeout: identityReadTimeout,
			CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
	}, nil
}

// ValidActorID checks the actor identifier representation, not its authority.
func ValidActorID(id string) bool {
	return id != "" && len(id) <= 128 && utf8.ValidString(id) &&
		strings.TrimSpace(id) == id && !strings.ContainsFunc(id, unicode.IsControl)
}

// Admission only checks Identity's canonical opaque 256-bit wire format.
// The owner must still verify the live session and each explicit grant.
func validBearer(token string) bool {
	if len(token) != base64.RawURLEncoding.EncodedLen(bearerBytes) {
		return false
	}
	decoded, err := base64.RawURLEncoding.Strict().DecodeString(token)
	return err == nil && len(decoded) == bearerBytes &&
		base64.RawURLEncoding.EncodeToString(decoded) == token
}

// Pointer fields reject absent/null required members; the native JSON v2
// decoder rejects duplicate names, malformed Unicode and unexpected fields.
type sessionReply struct {
	ActorID          *string    `json:"actorId"`
	Role             *string    `json:"role"`
	SessionExpiresAt *time.Time `json:"sessionExpiresAt"`
}

type permissionReply struct {
	ActorID    *string `json:"actorId"`
	Permission *string `json:"permission"`
}

// Admit one complete bounded, unencoded JSON document with an unambiguous
// no-store policy. Late metadata must not revise the admission decision.
func decodeOwnerReply(ctx context.Context, response *http.Response, destination any) error {
	cache, media := response.Header.Values("Cache-Control"), response.Header.Values("Content-Type")
	length := response.ContentLength
	if len(cache) != 1 || !strings.EqualFold(strings.TrimSpace(cache[0]), "no-store") ||
		len(media) != 1 || len(response.Header.Values("Content-Encoding")) != 0 ||
		response.Uncompressed || length < -1 || length == 0 || length > maxIdentityReplyBytes {
		return ErrIdentityUnavailable
	}
	if enc := response.TransferEncoding; len(enc) != 0 &&
		(len(enc) != 1 || enc[0] != "chunked" || length != -1) {
		return ErrIdentityUnavailable
	}
	mediaType, parameters, err := mime.ParseMediaType(media[0])
	if err != nil || mediaType != identityJSONMediaType {
		return ErrIdentityUnavailable
	}
	for name, value := range parameters {
		if name != "charset" || !strings.EqualFold(value, "utf-8") {
			return ErrIdentityUnavailable
		}
	}
	body, err := io.ReadAll(io.LimitReader(response.Body, maxIdentityReplyBytes+1))
	if err != nil || len(body) == 0 || len(body) > maxIdentityReplyBytes ||
		(length >= 0 && int64(len(body)) != length) || ctx.Err() != nil {
		return ErrIdentityUnavailable
	}
	for _, name := range []string{"Cache-Control", "Content-Type", "Content-Encoding"} {
		if _, present := response.Trailer[name]; present {
			return ErrIdentityUnavailable
		}
	}
	if err := json.Unmarshal(body, destination, json.RejectUnknownMembers(true)); err != nil || ctx.Err() != nil {
		return ErrIdentityUnavailable
	}
	return nil
}

func (identity *IdentitySessionHTTP) read(ctx context.Context, endpoint, token string, destination any, permission bool) error {
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return ErrIdentityUnavailable
	}
	request.Header.Set("Authorization", "Bearer "+token)
	request.Header.Set("Accept", identityJSONMediaType)
	request.Header.Set("Accept-Encoding", "identity")
	request.Header.Set("Cache-Control", "no-store")
	response, err := identity.client.Do(request)
	if err != nil {
		return ErrIdentityUnavailable
	}
	defer response.Body.Close()
	if ctx.Err() != nil {
		return ErrIdentityUnavailable
	}
	switch response.StatusCode {
	case http.StatusUnauthorized:
		return ErrUnauthorized
	case http.StatusForbidden:
		if permission {
			return ErrForbidden
		}
		return ErrIdentityUnavailable
	case http.StatusOK:
		return decodeOwnerReply(ctx, response, destination)
	default:
		return ErrIdentityUnavailable
	}
}

func (identity *IdentitySessionHTTP) ResolveCurrentSession(ctx context.Context, token string) (VerifiedActor, error) {
	if identity == nil || identity.client == nil || !validBearer(token) {
		return VerifiedActor{}, ErrUnauthorized
	}
	var reply sessionReply
	if err := identity.read(ctx, identity.endpoint, token, &reply, false); err != nil {
		return VerifiedActor{}, err
	}
	if reply.ActorID == nil || reply.Role == nil || reply.SessionExpiresAt == nil {
		return VerifiedActor{}, ErrIdentityUnavailable
	}
	if !ValidActorID(*reply.ActorID) || !reply.SessionExpiresAt.After(time.Now()) {
		return VerifiedActor{}, ErrUnauthorized
	}
	var role ActorRole
	switch *reply.Role {
	case "merchant":
		role = MerchantRole
	case "operator":
		role = OperatorRole
	case "customer":
		role = CustomerRole
	case "captain":
		role = CaptainRole
	default:
		return VerifiedActor{}, ErrUnauthorized
	}
	return VerifiedActor{Subject: *reply.ActorID, Role: role}, nil
}

// RequireOperatorPermission asks the owner for an explicit current DSH grant
// for the same verified actor. A role alone does not confer a permission.
func (identity *IdentitySessionHTTP) RequireOperatorPermission(ctx context.Context, token, verifiedActorID, permission string) error {
	if identity == nil || identity.client == nil {
		return ErrIdentityUnavailable
	}
	switch permission {
	case "operations", "platform_policies", "hr", "merchant", "finance":
	default:
		return ErrForbidden
	}
	if !ValidActorID(verifiedActorID) {
		return ErrForbidden
	}
	if !validBearer(token) {
		return ErrUnauthorized
	}
	var reply permissionReply
	if err := identity.read(ctx, identity.permissionBase+permission, token, &reply, true); err != nil {
		return err
	}
	if reply.ActorID == nil || reply.Permission == nil {
		return ErrIdentityUnavailable
	}
	if *reply.ActorID != verifiedActorID || *reply.Permission != permission {
		return ErrForbidden
	}
	return nil
}
