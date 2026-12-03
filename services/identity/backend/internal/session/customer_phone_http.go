package session

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	jsonv2 "encoding/json/v2"
	"encoding/pem"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/smtp"
	"strconv"
	"strings"
	"time"
)

const (
	PhoneChallengePath = "/v1/customer-auth/phone-challenges"
	PhoneVerifyPath    = "/v1/customer-auth/phone-verification"
)

type customerPhoneHandler struct {
	owner          *PostgresReader
	key            []byte
	smtp           *phoneSMTP
	phones         map[string]struct{}
	browserOrigins map[string]struct{}
}

// NewCustomerPhoneHandler admits only isolated synthetic phone verification.
// Destination, dedicated trust roots and recipient are never caller-controlled.
func NewCustomerPhoneHandler(owner *PostgresReader, keyHex, address string, containerMode bool, approvedPhones string, caPEM []byte, browserOrigins string) (http.Handler, error) {
	key, err := hex.DecodeString(keyHex)
	if owner == nil || err != nil || len(key) != 32 {
		return nil, errors.New("invalid isolated phone verification configuration")
	}
	delivery, err := newPhoneSMTP(address, containerMode, caPEM)
	if err != nil {
		return nil, err
	}
	phones := make(map[string]struct{})
	for _, value := range strings.Split(approvedPhones, ",") {
		phone := strings.TrimSpace(value)
		if !syntheticPhone.MatchString(phone) {
			return nil, errors.New("invalid isolated Yemeni phone allowlist")
		}
		phones[phone] = struct{}{}
	}
	origins, err := phoneChallengeBrowserOrigins(browserOrigins)
	if err != nil {
		return nil, err
	}
	return &customerPhoneHandler{owner: owner, key: key, smtp: delivery, phones: phones, browserOrigins: origins}, nil
}

// This owner is isolated development only. An absent configuration grants no
// browser origin. Match the browser's serialized origin, not a URL pattern,
// host suffix, normalized spelling or a different service's allowlist.
func phoneChallengeBrowserOrigins(raw string) (map[string]struct{}, error) {
	origins := make(map[string]struct{})
	if raw == "" {
		return origins, nil
	}
	for _, origin := range strings.Split(raw, ",") {
		address, ok := strings.CutPrefix(origin, "http://")
		host, port, err := net.SplitHostPort(address)
		number, portErr := strconv.ParseUint(port, 10, 16)
		_, duplicate := origins[origin]
		if !ok || err != nil || portErr != nil || number == 0 || number == 80 ||
			strconv.FormatUint(number, 10) != port ||
			(host != "localhost" && host != "127.0.0.1") || duplicate ||
			origin != "http://"+net.JoinHostPort(host, port) {
			return nil, errors.New("invalid isolated phone challenge browser origin")
		}
		origins[origin] = struct{}{}
	}
	return origins, nil
}

// Admit the anonymous phone transport before parsing any proof or touching
// the owner. Only the challenge is a browser operation. Native/server callers
// carry no ambient credentials or browser preflight metadata.
func (h *customerPhoneHandler) admitBrowser(w http.ResponseWriter, r *http.Request) bool {
	headers := w.Header()
	headers.Set("Vary", "Origin, Access-Control-Request-Method, Access-Control-Request-Headers")
	deny := func() bool {
		phoneError(w, http.StatusForbidden, "FORBIDDEN")
		return false
	}
	origin := r.Header.Values("Origin")
	method := r.Header.Values("Access-Control-Request-Method")
	fields := r.Header.Values("Access-Control-Request-Headers")
	target := r.URL.EscapedPath()
	if len(r.Header.Values("Authorization")) != 0 || len(r.Header.Values("Cookie")) != 0 ||
		len(r.Header.Values("Access-Control-Request-Private-Network")) != 0 ||
		r.URL.RawPath != "" {
		return deny()
	}
	if len(origin) == 0 {
		if len(method) != 0 || len(fields) != 0 ||
			len(r.Header.Values("Sec-Fetch-Site")) != 0 ||
			len(r.Header.Values("Sec-Fetch-Dest")) != 0 ||
			len(r.Header.Values("Sec-Fetch-User")) != 0 {
			return deny()
		}
		// Node/Undici sends Sec-Fetch-Mode even for server-side fetch.
		// Header absence does not authenticate a native client. The owner
		// still enforces allowlist, proof, expiry and single-use semantics.
		return true
	}
	if len(origin) != 1 || target != PhoneChallengePath {
		return deny()
	}
	if _, allowed := h.browserOrigins[origin[0]]; !allowed {
		return deny()
	}
	if r.Method == http.MethodOptions {
		if len(method) != 1 || method[0] != http.MethodPost || len(fields) != 1 || !admitEmptyRequest(r) {
			return deny()
		}
		seen := make(map[string]bool)
		for _, field := range strings.Split(fields[0], ",") {
			name := strings.ToLower(strings.Trim(field, " \t"))
			if seen[name] || (name != "cache-control" && name != "content-type") {
				return deny()
			}
			seen[name] = true
		}
		if !seen["content-type"] {
			return deny()
		}
		headers.Set("Access-Control-Allow-Origin", origin[0])
		headers.Set("Access-Control-Allow-Methods", http.MethodPost)
		headers.Set("Access-Control-Allow-Headers", "Cache-Control, Content-Type")
		w.WriteHeader(http.StatusNoContent)
		return false
	}
	if r.Method != http.MethodPost || len(method) != 0 || len(fields) != 0 {
		return deny()
	}
	headers.Set("Access-Control-Allow-Origin", origin[0])
	headers.Set("Access-Control-Expose-Headers", "Retry-After")
	return true
}

func phoneError(w http.ResponseWriter, status int, code string) {
	respond(w, status, map[string]string{"error": code})
}

func (h *customerPhoneHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	noStore(w)
	if !h.admitBrowser(w, r) {
		return
	}
	w.Header().Set("Allow", "POST")
	if r.Method != http.MethodPost {
		phoneError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED")
		return
	}
	if !admitJSONRequest(r, 512) {
		phoneError(w, http.StatusBadRequest, "INVALID_REQUEST")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 4*time.Second)
	defer cancel()
	body, ok := readJSONRequest(w, r, 512)
	if !ok {
		phoneError(w, http.StatusBadRequest, "INVALID_REQUEST")
		return
	}
	switch r.URL.Path {
	case PhoneChallengePath:
		h.challenge(ctx, w, body)
	case PhoneVerifyPath:
		h.verify(ctx, w, body)
	default:
		phoneError(w, http.StatusNotFound, "NOT_FOUND")
	}
}

func (h *customerPhoneHandler) challenge(ctx context.Context, w http.ResponseWriter, body []byte) {
	var input struct {
		Phone string `json:"phone"`
	}
	if jsonv2.Unmarshal(body, &input, jsonv2.RejectUnknownMembers(true)) != nil {
		phoneError(w, http.StatusBadRequest, "INVALID_REQUEST")
		return
	}
	if _, allowed := h.phones[input.Phone]; !allowed {
		phoneError(w, http.StatusBadRequest, "INVALID_REQUEST")
		return
	}
	ticket, code, err := h.owner.issuePhoneChallenge(ctx, h.key, input.Phone)
	var limit *phoneChallengeLimit
	switch {
	case errors.As(err, &limit):
		w.Header().Set("Retry-After", strconv.Itoa(limit.retryAfterSeconds))
		phoneError(w, http.StatusTooManyRequests, "PHONE_CHALLENGE_LIMIT")
		return
	case err != nil:
		phoneError(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
		return
	}

	// Never release a challenge ticket without authenticated delivery and a
	// live request. Compensation retains the send count and has its own bound.
	if err := h.smtp.deliver(ctx, input.Phone, code); err != nil || ctx.Err() != nil {
		cleanupCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = h.owner.cancelUndeliveredPhoneChallenge(cleanupCtx, ticket)
		phoneError(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
		return
	}
	respond(w, http.StatusCreated, map[string]string{"ticket": ticket})
}

func (h *customerPhoneHandler) verify(ctx context.Context, w http.ResponseWriter, body []byte) {
	var input struct {
		Ticket string `json:"ticket"`
		Code   string `json:"code"`
	}
	if jsonv2.Unmarshal(body, &input, jsonv2.RejectUnknownMembers(true)) != nil ||
		!phoneTicket.MatchString(input.Ticket) || !phoneCode.MatchString(input.Code) {
		phoneError(w, http.StatusBadRequest, "INVALID_REQUEST")
		return
	}
	issued, err := h.owner.verifyPhoneChallenge(ctx, h.key, input.Ticket, input.Code)
	switch {
	case errors.Is(err, ErrUnauthorized):
		phoneError(w, http.StatusUnauthorized, "UNAUTHORIZED")
	case err != nil:
		phoneError(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
	default:
		respond(w, http.StatusOK, issued)
	}
}

// phoneSMTP owns destination admission and the complete authenticated exchange.
// The same implicit TLS protocol is mandatory for the container and loopback.
type phoneSMTP struct {
	address string
	dialer  tls.Dialer
}

func newPhoneSMTP(address string, containerMode bool, caPEM []byte) (*phoneSMTP, error) {
	host, port, err := net.SplitHostPort(address)
	number, portErr := strconv.ParseUint(port, 10, 16)
	if err != nil || portErr != nil || number == 0 ||
		!(host == "127.0.0.1" || (containerMode && address == "mailpit:1025")) {
		return nil, errors.New("invalid isolated phone SMTP destination")
	}

	// Only the explicitly provisioned CA bundle is trusted. Never inherit
	// machine roots or silently accept a leaf certificate as a trust anchor.
	roots := x509.NewCertPool()
	rest := bytes.TrimSpace(caPEM)
	if len(rest) == 0 {
		return nil, errors.New("missing isolated phone SMTP trust anchor")
	}
	for len(rest) != 0 {
		if !bytes.HasPrefix(rest, []byte("-----BEGIN CERTIFICATE-----")) {
			return nil, errors.New("invalid isolated phone SMTP trust anchor")
		}
		block, next := pem.Decode(rest)
		if block == nil || block.Type != "CERTIFICATE" || len(block.Headers) != 0 {
			return nil, errors.New("invalid isolated phone SMTP trust anchor")
		}
		cert, err := x509.ParseCertificate(block.Bytes)
		if err != nil || !cert.BasicConstraintsValid || !cert.IsCA ||
			(cert.KeyUsage != 0 && cert.KeyUsage&x509.KeyUsageCertSign == 0) {
			return nil, errors.New("invalid isolated phone SMTP trust anchor")
		}
		roots.AddCert(cert)
		rest = bytes.TrimSpace(next)
	}
	return &phoneSMTP{
		address: address,
		dialer: tls.Dialer{Config: &tls.Config{
			MinVersion: tls.VersionTLS12,
			ServerName: host,
			RootCAs:    roots,
		}},
	}, nil
}

func (s *phoneSMTP) deliver(ctx context.Context, phone, code string) error {
	if !syntheticPhone.MatchString(phone) || !phoneCode.MatchString(code) {
		return errors.New("invalid synthetic phone verification payload")
	}
	phoneSuffix, err := strconv.ParseUint(phone[4:], 10, 32)
	if err != nil {
		return errors.New("invalid synthetic phone verification payload")
	}
	verificationCode, err := strconv.ParseUint(code, 10, 32)
	if err != nil {
		return errors.New("invalid synthetic phone verification payload")
	}

	// DialContext authenticates the peer before handing a connection to SMTP.
	conn, err := s.dialer.DialContext(ctx, "tcp", s.address)
	if err != nil {
		return err
	}
	defer conn.Close()
	// TLS dialing observes ctx through the handshake. SMTP requires its own
	// deadline and interruption because its client methods take no context.
	stop := context.AfterFunc(ctx, func() { _ = conn.SetDeadline(time.Now()) })
	defer stop()
	if deadline, ok := ctx.Deadline(); ok {
		if err := conn.SetDeadline(deadline); err != nil {
			return err
		}
	}

	if err := ctx.Err(); err != nil {
		return err
	}
	client, err := smtp.NewClient(conn, s.dialer.Config.ServerName)
	if err != nil {
		return err
	}
	const sender, inbox = "identity@identity.test", "verification@identity.test"
	if err := client.Mail(sender); err != nil {
		return err
	}
	if err := client.Rcpt(inbox); err != nil {
		return err
	}
	payload, err := client.Data()
	if err != nil {
		return err
	}
	// Reconstruct values from integers, never from untrusted header text.
	if _, err := fmt.Fprintf(payload, "From: %s\r\nTo: %s\r\nSubject: BThwani synthetic phone verification\r\n\r\nPhone: +967%09d\r\nCode: %06d\r\n", sender, inbox, phoneSuffix, verificationCode); err != nil {
		return err
	}
	if err := payload.Close(); err != nil {
		return err
	}
	return ctx.Err()
}
