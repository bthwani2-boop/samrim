package session

import (
	"bufio"
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// Only disposable test keys are created. No runtime trust material is reused.
func phoneTestTrust(t testing.TB, host string) ([]byte, tls.Certificate) {
	t.Helper()
	rootKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	leafKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	root := &x509.Certificate{
		SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "disposable SMTP CA"},
		NotBefore: now.Add(-time.Minute), NotAfter: now.Add(time.Hour),
		IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign,
	}
	rootDER, err := x509.CreateCertificate(rand.Reader, root, root, &rootKey.PublicKey, rootKey)
	if err != nil {
		t.Fatal(err)
	}
	leaf := &x509.Certificate{
		SerialNumber: big.NewInt(2), Subject: pkix.Name{CommonName: host},
		NotBefore: root.NotBefore, NotAfter: root.NotAfter,
		KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	if ip := net.ParseIP(host); ip != nil {
		leaf.IPAddresses = []net.IP{ip}
	} else {
		leaf.DNSNames = []string{host}
	}
	leafDER, err := x509.CreateCertificate(rand.Reader, leaf, root, &leafKey.PublicKey, rootKey)
	if err != nil {
		t.Fatal(err)
	}
	return pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: rootDER}), tls.Certificate{
		Certificate: [][]byte{leafDER, rootDER}, PrivateKey: leafKey,
	}
}

func TestCustomerPhoneHandlerRestrictsSyntheticSMTPDestination(t *testing.T) {
	ca, _ := phoneTestTrust(t, "127.0.0.1")
	cases := []struct {
		name, address          string
		containerMode, allowed bool
	}{
		{"loopback", "127.0.0.1:1025", false, true},
		{"container mailpit", "mailpit:1025", true, true},
		{"mailpit outside container", "mailpit:1025", false, false},
		{"mailpit wrong port", "mailpit:25", true, false},
		{"external host", "smtp.example.test:25", true, false},
		{"external address", "192.0.2.1:25", false, false},
		{"nonliteral loopback", "localhost:1025", false, false},
		{"mailpit lookalike", "mailpit.example.test:1025", true, false},
		{"missing port", "127.0.0.1", false, false},
		{"invalid port", "127.0.0.1:smtp", false, false},
		{"zero port", "127.0.0.1:0", false, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h, err := NewCustomerPhoneHandler(&PostgresReader{}, strings.Repeat("01", 32), tc.address, tc.containerMode, "+967770000003", ca, "")
			if tc.allowed != (err == nil && h != nil) {
				t.Fatalf("destination admission mismatch: %v", err)
			}
		})
	}
}

func TestCustomerPhoneHandlerRequiresDedicatedCATrust(t *testing.T) {
	ca, leaf := phoneTestTrust(t, "127.0.0.1")
	for _, tc := range []struct {
		name   string
		bundle []byte
	}{
		{"missing", nil},
		{"garbage", []byte("not a certificate")},
		{"mixed", append(bytes.Clone(ca), []byte("invalid trailing content")...)},
		{"leaf only", pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: leaf.Certificate[0]})},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h, err := NewCustomerPhoneHandler(&PostgresReader{}, strings.Repeat("01", 32), "127.0.0.1:1025", false, "+967770000003", tc.bundle, "")
			if err == nil || h != nil {
				t.Fatal("invalid trust material admitted")
			}
		})
	}
}

func TestCustomerPhoneHandlerRejectsInvalidAllowlist(t *testing.T) {
	ca, _ := phoneTestTrust(t, "127.0.0.1")
	for _, phones := range []string{"", "+12025559999", "+967770000003\r\nBcc: attacker@example.test"} {
		h, err := NewCustomerPhoneHandler(&PostgresReader{}, strings.Repeat("01", 32), "127.0.0.1:1025", false, phones, ca, "")
		if err == nil || h != nil {
			t.Fatal("invalid synthetic allowlist admitted")
		}
	}
}

func TestCustomerPhoneHandlerRejectsUnapprovedPhoneBeforeStorage(t *testing.T) {
	ca, _ := phoneTestTrust(t, "127.0.0.1")
	h, err := NewCustomerPhoneHandler(&PostgresReader{}, strings.Repeat("01", 32), "127.0.0.1:1", false, "+967770000003", ca, "")
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodPost, PhoneChallengePath, strings.NewReader(`{"phone":"+967770000004"}`))
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	if w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), "INVALID_REQUEST") ||
		w.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("unapproved phone was not rejected safely: status=%d", w.Code)
	}
}

func phoneDeliveryFixture(t *testing.T, address string, ca []byte) *phoneSMTP {
	t.Helper()
	s, err := newPhoneSMTP(address, false, ca)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func TestDeliverPhoneCodeRejectsUnsafePayloadBeforeDial(t *testing.T) {
	ca, _ := phoneTestTrust(t, "127.0.0.1")
	s := phoneDeliveryFixture(t, "127.0.0.1:1", ca)
	for _, tc := range []struct{ phone, code string }{
		{"+967770000032\r\nBcc: attacker@example.test", "123456"},
		{"+967770000032", "123456\r\nBcc: attacker@example.test"},
		{"+12025559999", "123456"},
		{"+967770000032", "12345"},
	} {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		err := s.deliver(ctx, tc.phone, tc.code)
		cancel()
		if err == nil || !strings.Contains(err.Error(), "invalid synthetic phone verification payload") {
			t.Fatalf("unsafe payload reached SMTP transport: %v", err)
		}
	}
}

type phoneSMTPResult struct {
	body string
	err  error
}

func phoneSMTPListener(t *testing.T) net.Listener {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	return listener
}

// The fixture implements the actual SMTP command boundary, with a real TLS
// server and actual wire bytes. It accepts DATA only after MAIL and RCPT.
func capturePhoneSMTP(listener net.Listener, cert tls.Certificate) <-chan phoneSMTPResult {
	finished := make(chan phoneSMTPResult, 1)
	go func() {
		conn, err := listener.Accept()
		if err != nil {
			finished <- phoneSMTPResult{err: err}
			return
		}
		defer conn.Close()
		_ = conn.SetDeadline(time.Now().Add(3 * time.Second))
		secured := tls.Server(conn, &tls.Config{Certificates: []tls.Certificate{cert}, MinVersion: tls.VersionTLS12})
		if err := secured.Handshake(); err != nil {
			finished <- phoneSMTPResult{err: err}
			return
		}
		body, err := readPhoneSMTP(secured)
		finished <- phoneSMTPResult{body: body, err: err}
	}()
	return finished
}

func readPhoneSMTP(conn net.Conn) (string, error) {
	reader := bufio.NewReader(conn)
	send := func(reply string) error {
		_, err := fmt.Fprint(conn, reply)
		return err
	}
	if err := send("220 synthetic-smtp ESMTP\r\n"); err != nil {
		return "", err
	}
	var senderSeen, recipientSeen bool
	for {
		line, err := reader.ReadString('\n')
		if err != nil {
			return "", err
		}
		switch {
		case strings.HasPrefix(line, "EHLO "), strings.HasPrefix(line, "HELO "):
			err = send("250 synthetic-smtp\r\n")
		case line == "MAIL FROM:<identity@identity.test>\r\n" && !senderSeen:
			senderSeen = true
			err = send("250 accepted\r\n")
		case line == "RCPT TO:<verification@identity.test>\r\n" && senderSeen && !recipientSeen:
			recipientSeen = true
			err = send("250 accepted\r\n")
		case line == "DATA\r\n" && senderSeen && recipientSeen:
			if err = send("354 continue\r\n"); err != nil {
				return "", err
			}
			var email strings.Builder
			for {
				part, err := reader.ReadString('\n')
				if err != nil {
					return "", err
				}
				if part == ".\r\n" {
					return email.String(), send("250 accepted\r\n")
				}
				email.WriteString(part)
			}
		default:
			return "", errors.New("unexpected SMTP command")
		}
		if err != nil {
			return "", err
		}
	}
}

func TestDeliverPhoneCodePreservesCanonicalSyntheticEmail(t *testing.T) {
	ca, cert := phoneTestTrust(t, "127.0.0.1")
	listener := phoneSMTPListener(t)
	finished := capturePhoneSMTP(listener, cert)
	s := phoneDeliveryFixture(t, listener.Addr().String(), ca)
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if err := s.deliver(ctx, "+967770000003", "000123"); err != nil {
		t.Fatal(err)
	}
	select {
	case captured := <-finished:
		if captured.err != nil {
			t.Fatal(captured.err)
		}
		if !strings.Contains(captured.body, "From: identity@identity.test\r\nTo: verification@identity.test\r\n") ||
			!strings.Contains(captured.body, "\r\nPhone: +967770000003\r\nCode: 000123\r\n") {
			t.Fatal("canonical synthetic message was altered")
		}
	case <-ctx.Done():
		t.Fatal("synthetic SMTP transport did not finish")
	}
}

func TestDeliverPhoneCodeRejectsPlaintextSMTP(t *testing.T) {
	ca, _ := phoneTestTrust(t, "127.0.0.1")
	listener := phoneSMTPListener(t)
	finished := make(chan phoneSMTPResult, 1)
	go func() {
		conn, err := listener.Accept()
		if err != nil {
			finished <- phoneSMTPResult{err: err}
			return
		}
		defer conn.Close()
		_ = conn.SetDeadline(time.Now().Add(3 * time.Second))
		_, _ = fmt.Fprint(conn, "220 plaintext ESMTP\r\n")
		raw, err := io.ReadAll(conn)
		finished <- phoneSMTPResult{body: string(raw), err: err}
	}()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if err := phoneDeliveryFixture(t, listener.Addr().String(), ca).deliver(ctx, "+967770000003", "000123"); err == nil {
		t.Fatal("plaintext SMTP delivery unexpectedly succeeded")
	}
	select {
	case captured := <-finished:
		if strings.Contains(captured.body, "MAIL FROM:") || strings.Contains(captured.body, "Phone:") || strings.Contains(captured.body, "Code:") {
			t.Fatal("SMTP payload crossed the unauthenticated connection")
		}
	case <-ctx.Done():
		t.Fatal("plaintext rejection did not close the transport")
	}
}

func TestDeliverPhoneCodeRejectsUntrustedPeers(t *testing.T) {
	for _, tc := range []struct {
		name, host string
		wrongRoot  bool
	}{
		{"wrong peer name", "mailpit", false},
		{"unknown root", "127.0.0.1", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ca, cert := phoneTestTrust(t, tc.host)
			if tc.wrongRoot {
				ca, _ = phoneTestTrust(t, "127.0.0.1")
			}
			listener := phoneSMTPListener(t)
			finished := capturePhoneSMTP(listener, cert)
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			if err := phoneDeliveryFixture(t, listener.Addr().String(), ca).deliver(ctx, "+967770000003", "000123"); err == nil {
				t.Fatal("untrusted SMTP peer accepted")
			}
			select {
			case captured := <-finished:
				if captured.err == nil || captured.body != "" {
					t.Fatal("untrusted peer reached SMTP data")
				}
			case <-ctx.Done():
				t.Fatal("rejected peer did not close")
			}
		})
	}
}

func TestDeliverPhoneCodeCancelsConnectedTransport(t *testing.T) {
	ca, cert := phoneTestTrust(t, "127.0.0.1")
	for _, handshake := range []bool{false, true} {
		t.Run(fmt.Sprintf("handshake=%t", handshake), func(t *testing.T) {
			listener := phoneSMTPListener(t)
			ready := make(chan net.Conn, 1)
			serverErr := make(chan error, 1)
			go func() {
				conn, err := listener.Accept()
				if err != nil {
					serverErr <- err
					return
				}
				if handshake {
					secured := tls.Server(conn, &tls.Config{Certificates: []tls.Certificate{cert}, MinVersion: tls.VersionTLS12})
					_ = secured.SetDeadline(time.Now().Add(3 * time.Second))
					if err := secured.Handshake(); err != nil {
						_ = conn.Close()
						serverErr <- err
						return
					}
					conn = secured
				}
				ready <- conn
			}()
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			s := phoneDeliveryFixture(t, listener.Addr().String(), ca)
			done := make(chan error, 1)
			go func() { done <- s.deliver(ctx, "+967770000003", "000123") }()
			var conn net.Conn
			select {
			case conn = <-ready:
			case err := <-serverErr:
				t.Fatal(err)
			case <-time.After(3 * time.Second):
				t.Fatal("transport did not connect")
			}
			defer conn.Close()
			cancel()
			select {
			case err := <-done:
				if err == nil {
					t.Fatal("cancelled transport reported success")
				}
			case <-time.After(time.Second):
				t.Fatal("connected transport ignored cancellation")
			}
			_ = conn.SetReadDeadline(time.Now().Add(time.Second))
			_, err := io.ReadAll(conn)
			var timeout net.Error
			if errors.As(err, &timeout) && timeout.Timeout() {
				t.Fatal("cancelled socket remained open")
			}
		})
	}
}

func TestPhoneJSONRejectsAmbiguousFieldsBeforeOwner(t *testing.T) {
	h := &customerPhoneHandler{owner: &PostgresReader{}, phones: map[string]struct{}{"+967770000003": {}}}
	for _, body := range []string{`{"phone":"+967770000004","phone":"+967770000003"}`, `{"Phone":"+967770000003"}`, `{"phone":"+967770000003","\u0070hone":"+967770000003"}`, `{"phone":null}`, `{"phone":"+967770000003"} {}`} {
		req := httptest.NewRequest(http.MethodPost, PhoneChallengePath, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		rr := httptest.NewRecorder()
		h.ServeHTTP(rr, req)
		if rr.Code != http.StatusBadRequest {
			t.Errorf("ambiguous phone JSON reached owner: %d", rr.Code)
		}
	}
}

func TestPhoneVerificationJSONRejectsAmbiguousFieldsBeforeOwner(t *testing.T) {
	h := &customerPhoneHandler{owner: &PostgresReader{}, key: make([]byte, 32)}
	ticket := strings.Repeat("a", 48)
	for _, body := range []string{
		`{"ticket":"` + ticket + `","code":"123456","code":"654321"}`,
		`{"TICKET":"` + ticket + `","CODE":"123456"}`,
		`{"ticket":"` + ticket + `","code":null}`,
		`{"ticket":"` + ticket + `","code":"123456"} {}`,
	} {
		req := httptest.NewRequest(http.MethodPost, PhoneVerifyPath, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		rr := httptest.NewRecorder()
		h.ServeHTTP(rr, req)
		if rr.Code != http.StatusBadRequest {
			t.Errorf("ambiguous verification JSON reached owner: %d", rr.Code)
		}
	}
}

func TestPhoneChallengeBrowserOriginsFailClosedByDefault(t *testing.T) {
	ca, _ := phoneTestTrust(t, "127.0.0.1")
	h, err := NewCustomerPhoneHandler(&PostgresReader{}, strings.Repeat("01", 32), "127.0.0.1:1", false, "+967770000003", ca, "")
	if err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{PhoneChallengePath, PhoneVerifyPath} {
		for _, origin := range []string{"http://localhost:8081", "http://foreign.invalid", "null", ""} {
			req := httptest.NewRequest(http.MethodPost, path, strings.NewReader("{}"))
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("Origin", origin)
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			if rec.Code != http.StatusForbidden || rec.Header().Get("Access-Control-Allow-Origin") != "" {
				t.Errorf("origin %q on %s: status %d, origin %q", origin, path, rec.Code, rec.Header().Get("Access-Control-Allow-Origin"))
			}
		}
	}
}

func TestPhoneChallengeBrowserOriginConfiguration(t *testing.T) {
	for _, raw := range []string{
		"*", "null", "https://localhost:8081", "http://localhost", "http://localhost:80",
		"http://localhost:08081", "http://localhost:0", "http://localhost:65536",
		"http://localhost:8081/", "http://localhost:8081?x=y", "http://localhost:8081#x",
		"http://localhost.evil:8081", "http://LOCALHOST:8081", "http://127.0.0.2:8081",
		"http://user@localhost:8081", "http://localhost:8081,",
		"http://localhost:8081,http://localhost:8081", " http://localhost:8081",
	} {
		if _, err := phoneChallengeBrowserOrigins(raw); err == nil {
			t.Errorf("invalid origin configuration admitted: %q", raw)
		}
	}
	for _, raw := range []string{"", "http://localhost:8081,http://127.0.0.1:8082"} {
		if _, err := phoneChallengeBrowserOrigins(raw); err != nil {
			t.Errorf("valid configuration rejected: %q: %v", raw, err)
		}
	}
}

func TestPhoneChallengeDirectBrowserHTTP(t *testing.T) {
	const origin = "http://localhost:8081"
	ca, _ := phoneTestTrust(t, "127.0.0.1")
	h, err := NewCustomerPhoneHandler(&PostgresReader{}, strings.Repeat("01", 32), "127.0.0.1:1", false, "+967770000003", ca, origin+",http://127.0.0.1:8082")
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(h)
	defer server.Close()
	client := server.Client()
	type scenario struct {
		name, method, path, origin, body string
		headers                          map[string][]string
		status                           int
		grant                            bool
	}
	cases := []scenario{
		{"preflight", "OPTIONS", PhoneChallengePath, origin, "", map[string][]string{"Access-Control-Request-Method": {"POST"}, "Access-Control-Request-Headers": {"cache-control,content-type"}}, 204, true},
		{"native invalid input", "POST", PhoneChallengePath, "", "{}", map[string][]string{"Content-Type": {"application/json"}}, 400, false},
		{"originless cookie challenge", "POST", PhoneChallengePath, "", "{}", map[string][]string{"Content-Type": {"application/json"}, "Cookie": {"synthetic=value"}}, 403, false},
		{"originless bearer verification", "POST", PhoneVerifyPath, "", "{}", map[string][]string{"Content-Type": {"application/json"}, "Authorization": {"Bearer synthetic"}}, 403, false},
		{"originless browser metadata", "POST", PhoneVerifyPath, "", "{}", map[string][]string{"Content-Type": {"application/json"}, "Sec-Fetch-Mode": {"cors"}, "Sec-Fetch-Site": {"same-origin"}}, 403, false},
		{"originless preflight fields", "POST", PhoneChallengePath, "", "{}", map[string][]string{"Content-Type": {"application/json"}, "Access-Control-Request-Method": {"POST"}}, 403, false},
		{"originless private network", "POST", PhoneVerifyPath, "", "{}", map[string][]string{"Content-Type": {"application/json"}, "Access-Control-Request-Private-Network": {"true"}}, 403, false},
		{"originless encoded verification", "POST", "/v1/customer-auth/phone-%76erification", "", "{}", map[string][]string{"Content-Type": {"application/json"}}, 403, false},
		{"originless preflight", "OPTIONS", PhoneChallengePath, "", "", map[string][]string{"Access-Control-Request-Method": {"POST"}, "Access-Control-Request-Headers": {"content-type"}}, 403, false},
		{"native verification invalid input", "POST", PhoneVerifyPath, "", "{}", map[string][]string{"Content-Type": {"application/json"}}, 400, false},
		{"server fetch metadata", "POST", PhoneVerifyPath, "", "{}", map[string][]string{"Content-Type": {"application/json"}, "Sec-Fetch-Mode": {"cors"}}, 400, false},
		{"direct invalid input", "POST", PhoneChallengePath, origin, "{}", map[string][]string{"Content-Type": {"application/json"}, "Cache-Control": {"no-store"}}, 400, true},
		{"other admitted origin", "POST", PhoneChallengePath, "http://127.0.0.1:8082", "{}", map[string][]string{"Content-Type": {"application/json"}}, 400, true},
		{"foreign", "POST", PhoneChallengePath, "http://localhost:8083", "{}", map[string][]string{"Content-Type": {"application/json"}}, 403, false},
		{"opaque", "POST", PhoneChallengePath, "null", "{}", nil, 403, false},
		{"verify never exposed", "POST", PhoneVerifyPath, origin, "{}", map[string][]string{"Content-Type": {"application/json"}}, 403, false},
		{"verification preflight denied", "OPTIONS", PhoneVerifyPath, origin, "", map[string][]string{"Access-Control-Request-Method": {"POST"}, "Access-Control-Request-Headers": {"content-type"}}, 403, false},
		{"cookie denied", "POST", PhoneChallengePath, origin, "{}", map[string][]string{"Cookie": {"synthetic=value"}}, 403, false},
		{"bearer denied", "POST", PhoneChallengePath, origin, "{}", map[string][]string{"Authorization": {"Bearer synthetic"}}, 403, false},
		{"duplicate origin", "POST", PhoneChallengePath, "", "{}", map[string][]string{"Origin": {origin, origin}}, 403, false},
		{"wrong method", "GET", PhoneChallengePath, origin, "", nil, 403, false},
		{"wrong preflight method", "OPTIONS", PhoneChallengePath, origin, "", map[string][]string{"Access-Control-Request-Method": {"DELETE"}, "Access-Control-Request-Headers": {"content-type"}}, 403, false},
		{"credential preflight", "OPTIONS", PhoneChallengePath, origin, "", map[string][]string{"Access-Control-Request-Method": {"POST"}, "Access-Control-Request-Headers": {"authorization,content-type"}}, 403, false},
		{"duplicate requested header", "OPTIONS", PhoneChallengePath, origin, "", map[string][]string{"Access-Control-Request-Method": {"POST"}, "Access-Control-Request-Headers": {"content-type,Content-Type"}}, 403, false},
		{"missing content type", "OPTIONS", PhoneChallengePath, origin, "", map[string][]string{"Access-Control-Request-Method": {"POST"}, "Access-Control-Request-Headers": {"cache-control"}}, 403, false},
		{"duplicate method", "OPTIONS", PhoneChallengePath, origin, "", map[string][]string{"Access-Control-Request-Method": {"POST", "POST"}, "Access-Control-Request-Headers": {"content-type"}}, 403, false},
		{"preflight body", "OPTIONS", PhoneChallengePath, origin, "{}", map[string][]string{"Access-Control-Request-Method": {"POST"}, "Access-Control-Request-Headers": {"content-type"}}, 403, false},
		{"preflight query", "OPTIONS", PhoneChallengePath + "?x=1", origin, "", map[string][]string{"Access-Control-Request-Method": {"POST"}, "Access-Control-Request-Headers": {"content-type"}}, 403, false},
		{"private network grant denied", "OPTIONS", PhoneChallengePath, origin, "", map[string][]string{"Access-Control-Request-Method": {"POST"}, "Access-Control-Request-Headers": {"content-type"}, "Access-Control-Request-Private-Network": {"true"}}, 403, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req, err := http.NewRequest(tc.method, server.URL+tc.path, strings.NewReader(tc.body))
			if err != nil {
				t.Fatal(err)
			}
			if tc.origin != "" {
				req.Header.Set("Origin", tc.origin)
			}
			for name, values := range tc.headers {
				for _, value := range values {
					req.Header.Add(name, value)
				}
			}
			res, err := client.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			defer res.Body.Close()
			body, err := io.ReadAll(res.Body)
			if err != nil {
				t.Fatal(err)
			}
			wantOrigin := ""
			if tc.grant {
				wantOrigin = tc.origin
			}
			if res.StatusCode != tc.status || res.Header.Get("Access-Control-Allow-Origin") != wantOrigin ||
				res.Header.Get("Access-Control-Allow-Credentials") != "" || res.Header.Get("Set-Cookie") != "" ||
				res.Header.Get("Cache-Control") != "no-store" || !strings.Contains(res.Header.Get("Vary"), "Origin") {
				t.Fatalf("unexpected response: %d %v %s", res.StatusCode, res.Header, body)
			}
			if tc.status == 204 && (len(body) != 0 || res.Header.Get("Access-Control-Allow-Methods") != "POST" ||
				res.Header.Get("Access-Control-Allow-Headers") != "Cache-Control, Content-Type") {
				t.Fatal("invalid preflight grant")
			}
			if tc.grant && tc.method == "POST" && res.Header.Get("Access-Control-Expose-Headers") != "Retry-After" {
				t.Fatal("direct owner retry metadata not exposed")
			}
		})
	}
}
