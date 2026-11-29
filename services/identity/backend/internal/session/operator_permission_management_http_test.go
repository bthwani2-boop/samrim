package session

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"unicode/utf8"
)

type operatorPermissionManagerSpy struct {
	called int
	last   OperatorPermissionCommand
	err    error
}

func (s *operatorPermissionManagerSpy) ManageOperatorPermission(_ context.Context, _ string, c OperatorPermissionCommand) (OperatorPermissionResult, error) {
	s.called++
	s.last = c
	if s.err != nil {
		return OperatorPermissionResult{}, s.err
	}
	return OperatorPermissionResult{TargetActorID: c.TargetActorID, Permission: c.Permission, State: c.State, Version: 1}, nil
}
func validOperatorAdminBody() string {
	return `{"state":"ACTIVE","expectedVersion":0,"operationId":"synthetic-operator-grant-001","reason":"Explicit isolated Operator permission grant"}`
}
func canonicalTestBearer(t *testing.T) string {
	t.Helper()
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		t.Fatal(err)
	}
	return "Bearer " + base64.RawURLEncoding.EncodeToString(raw)
}
func operatorAdminTestRequest(t *testing.T, path, body string) *http.Request {
	t.Helper()
	req := httptest.NewRequest(http.MethodPatch, path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", canonicalTestBearer(t))
	return req
}
func TestOperatorPermissionManagementHTTPRejectsUnsafeRequestsBeforeOwnerRead(t *testing.T) {
	path := "/v1/operators/synthetic-operator-b/permissions/operations"
	for _, tc := range []struct {
		name      string
		prepare   func(*http.Request)
		url, body string
		status    int
	}{
		{"no bearer", func(r *http.Request) { r.Header.Del("Authorization") }, path, validOperatorAdminBody(), 401},
		{"malformed bearer", func(r *http.Request) { r.Header.Set("Authorization", "Bearer forged") }, path, validOperatorAdminBody(), 401},
		{"duplicate bearer", func(r *http.Request) { r.Header.Add("Authorization", "Bearer another") }, path, validOperatorAdminBody(), 401},
		{"forged actor query", nil, path + "?actorId=original-operator", validOperatorAdminBody(), 400},
		{"unknown permission", nil, "/v1/operators/synthetic-operator-b/permissions/root", validOperatorAdminBody(), 404},
		{"path traversal", nil, "/v1/operators/../permissions/operations", validOperatorAdminBody(), 404},
		{"missing required expected version", nil, path, `{"state":"ACTIVE","operationId":"synthetic-op-001","reason":"Sample explicit grant reason"}`, 400},
		{"unknown extra field", nil, path, `{"state":"ACTIVE","expectedVersion":0,"operationId":"synthetic-op-001","reason":"Sample explicit grant reason","actorId":"forged"}`, 400},
		{"duplicate field", nil, path, `{"state":"REVOKED","state":"ACTIVE","expectedVersion":0,"operationId":"synthetic-op-001","reason":"Sample explicit grant reason"}`, 400},
		{"two JSON objects", nil, path, validOperatorAdminBody() + " {}", 400},
		{"escaped duplicate field", nil, path, "{\"state\":\"ACTIVE\",\"st\\u0061te\":\"ACTIVE\",\"expectedVersion\":0,\"operationId\":\"synthetic-op-001\",\"reason\":\"Sample explicit grant reason\"}", 400},
		{"case alias", nil, path, strings.Replace(validOperatorAdminBody(), "\"state\"", "\"State\"", 1), 400},
		{"null reason", nil, path, strings.Replace(validOperatorAdminBody(), "\"Explicit isolated Operator permission grant\"", "null", 1), 400},
		{"null version", nil, path, strings.Replace(validOperatorAdminBody(), "\"expectedVersion\":0", "\"expectedVersion\":null", 1), 400},
		{"null document", nil, path, "null", 400},
		{"array document", nil, path, "[" + validOperatorAdminBody() + "]", 400},
		{"unknown-length body exceeds 8192", func(r *http.Request) { r.ContentLength = -1; r.TransferEncoding = []string{"chunked"} }, path, validOperatorAdminBody() + strings.Repeat(" ", 8192), 400},
		{"insufficient reason", nil, path, `{"state":"ACTIVE","expectedVersion":0,"operationId":"synthetic-op-001","reason":"ok"}`, 400},
		{"missing JSON content-type", func(r *http.Request) { r.Header.Del("Content-Type") }, path, validOperatorAdminBody(), 400},
		{"body exceeds 8192", nil, path, validOperatorAdminBody() + strings.Repeat(" ", 9000), 400},
	} {
		t.Run(tc.name, func(t *testing.T) {
			spy := &operatorPermissionManagerSpy{}
			request := operatorAdminTestRequest(t, tc.url, tc.body)
			if tc.prepare != nil {
				tc.prepare(request)
			}
			recorder := httptest.NewRecorder()
			NewOperatorPermissionManagementHandler(spy).ServeHTTP(recorder, request)
			if recorder.Code != tc.status {
				t.Fatalf("status=%d want=%d", recorder.Code, tc.status)
			}
			if spy.called != 0 {
				t.Fatal("unsafe mutation reached Identity writer")
			}
			if recorder.Header().Get("Cache-Control") != "no-store" {
				t.Fatal("missing private no-store")
			}
			if authorization := request.Header.Get("Authorization"); authorization != "" && strings.Contains(recorder.Body.String(), authorization) {
				t.Fatal("credential echoed in response")
			}
		})
	}
}

func TestOperatorPermissionManagementHTTPOwnershipTransport(t *testing.T) {
	spy := &operatorPermissionManagerSpy{}
	req := operatorAdminTestRequest(t, "/v1/operators/synthetic-operator-b/permissions/operations", validOperatorAdminBody())
	req.Header.Set("X-Actor-ID", "forged-original-root")
	req.Header.Set("X-Role", "operator")
	rr := httptest.NewRecorder()
	NewOperatorPermissionManagementHandler(spy).ServeHTTP(rr, req)
	if rr.Code != 200 || spy.called != 1 {
		t.Fatalf("expected one verified transport call: status=%d count=%d", rr.Code, spy.called)
	}
	if spy.last.TargetActorID != "synthetic-operator-b" || spy.last.Permission != "operations" || spy.last.ExpectedVersion != 0 || spy.last.State != "ACTIVE" {
		t.Fatalf("command unexpectedly sourced from forged headers: %+v", spy.last)
	}
	if rr.Header().Get("Cache-Control") != "no-store" {
		t.Fatal("missing no-store")
	}
}
func TestOperatorPermissionManagementHTTPMapsOwnerFailuresWithoutLeaks(t *testing.T) {
	path := "/v1/operators/synthetic-operator-b/permissions/operations"
	for _, tc := range []struct {
		err      error
		code     int
		expected string
	}{
		{ErrUnauthorized, 401, "UNAUTHORIZED"},
		{ErrOperatorAdminForbidden, 403, "FORBIDDEN"},
		{ErrOperatorAdminTargetNotFound, 404, "NOT_FOUND"},
		{ErrOperatorAdminConflict, 409, "CONFLICT"},
		{errors.New("sensitive SQL diagnosis secret"), 503, "OWNER_UNAVAILABLE"},
	} {
		spy := &operatorPermissionManagerSpy{err: tc.err}
		rr := httptest.NewRecorder()
		NewOperatorPermissionManagementHandler(spy).ServeHTTP(rr, operatorAdminTestRequest(t, path, validOperatorAdminBody()))
		if rr.Code != tc.code || !strings.Contains(rr.Body.String(), tc.expected) || strings.Contains(rr.Body.String(), "sensitive SQL diagnosis") {
			t.Fatalf("owner failure leaked or mapped incorrectly: status=%d body=%s", rr.Code, rr.Body.String())
		}
	}
}

func TestOperatorPermissionManagementHTTPAcceptsBoundedChunkedBody(t *testing.T) {
	spy := &operatorPermissionManagerSpy{}
	req := operatorAdminTestRequest(t,
		"/v1/operators/synthetic-operator-b/permissions/operations", validOperatorAdminBody())
	req.ContentLength = -1
	req.TransferEncoding = []string{"chunked"}
	rr := httptest.NewRecorder()
	NewOperatorPermissionManagementHandler(spy).ServeHTTP(rr, req)
	if rr.Code != 200 || spy.called != 1 {
		t.Fatalf("bounded HTTP chunked JSON rejected: status=%d count=%d", rr.Code, spy.called)
	}
}

func TestOperatorPermissionManagementHTTPRejectsWrongMethodsAndUnavailableOwner(t *testing.T) {
	path := "/v1/operators/synthetic-operator-b/permissions/operations"
	for _, method := range []string{http.MethodGet, http.MethodPost, http.MethodPut, http.MethodDelete} {
		t.Run(method, func(t *testing.T) {
			spy := &operatorPermissionManagerSpy{}
			req := operatorAdminTestRequest(t, path, validOperatorAdminBody())
			req.Method = method
			rr := httptest.NewRecorder()
			NewOperatorPermissionManagementHandler(spy).ServeHTTP(rr, req)
			if rr.Code != 405 || spy.called != 0 || rr.Header().Get("Allow") != "PATCH" {
				t.Fatalf("incorrect method guard for %s: %d calls=%d", method, rr.Code, spy.called)
			}
		})
	}
	req := operatorAdminTestRequest(t, path, validOperatorAdminBody())
	rr := httptest.NewRecorder()
	NewOperatorPermissionManagementHandler(nil).ServeHTTP(rr, req)
	if rr.Code != 503 || !strings.Contains(rr.Body.String(), "OWNER_UNAVAILABLE") {
		t.Fatalf("missing Identity owner must fail closed, got %d", rr.Code)
	}
}

func TestOperatorPermissionManagementHTTPAcceptsEscapedUnicodeReasonAtMaximum(t *testing.T) {
	spy := &operatorPermissionManagerSpy{}
	// JSON may encode a valid 500-code-point reason with 6,000 bytes of
	// surrogate-pair escapes; transport limits must measure encoded bytes
	// without rejecting valid decoded business input.
	reason := strings.Repeat(`\ud83d\ude00`, 500)
	body := fmt.Sprintf(`{"state":"ACTIVE","expectedVersion":0,"operationId":"escaped-unicode-operator-001","reason":"%s"}`, reason)
	rr := httptest.NewRecorder()
	request := operatorAdminTestRequest(t, "/v1/operators/synthetic-operator-b/permissions/operations", body)
	NewOperatorPermissionManagementHandler(spy).ServeHTTP(rr, request)
	if rr.Code != http.StatusOK || spy.called != 1 || utf8.RuneCountInString(spy.last.Reason) != 500 {
		t.Fatalf("valid escaped Unicode reason rejected: status=%d calls=%d runes=%d", rr.Code, spy.called, utf8.RuneCountInString(spy.last.Reason))
	}
}

func TestOperatorPermissionStrictUnicodeWire(t *testing.T) {
	path := "/v1/operators/synthetic-operator-b/permissions/operations"
	for _, tc := range []struct {
		name, reason string
		status       int
	}{
		{"invalid UTF-8", "Valid synthetic reason " + string([]byte{0xff}), 400},
		{"unpaired high surrogate", `Valid synthetic reason \ud800`, 400},
		{"unpaired low surrogate", `Valid synthetic reason \udc00`, 400},
		{"literal replacement character", "Valid synthetic reason " + string(rune(0xFFFD)), 200},
		{"escaped replacement character", `Valid synthetic reason \ufffd`, 200},
		{"valid surrogate pair", `Valid synthetic reason \ud83d\ude00`, 200},
		{"literal supplementary scalar", "Valid synthetic reason " + string(rune(0x1F600)), 200},
		{"Arabic reason", "سبب اصطناعي صالح للتدقيق", 200},
	} {
		t.Run(tc.name, func(t *testing.T) {
			spy := &operatorPermissionManagerSpy{}
			body := strings.Replace(validOperatorAdminBody(), "Explicit isolated Operator permission grant", tc.reason, 1)
			rr := httptest.NewRecorder()
			NewOperatorPermissionManagementHandler(spy).ServeHTTP(rr, operatorAdminTestRequest(t, path, body))
			if rr.Code != tc.status || (tc.status == 400 && spy.called != 0) || (tc.status == 200 && spy.called != 1) {
				t.Errorf("strict wire status=%d expected=%d calls=%d", rr.Code, tc.status, spy.called)
			}
		})
	}
}

func TestOperatorPermissionVersionDomainBeforeOwner(t *testing.T) {
	for _, tc := range []struct {
		version string
		want    int
	}{
		{"0", 200}, {"9007199254740989", 200}, {"9007199254740990", 400}, {"9007199254740991", 400},
		{"9007199254740992", 400}, {"9223372036854775807", 400},
		{"-1", 400}, {"1.5", 400}, {"1.00000000000000001", 400}, {"9223372036854775808", 400},
	} {
		t.Run(tc.version, func(t *testing.T) {
			spy := &operatorPermissionManagerSpy{}
			body := strings.Replace(validOperatorAdminBody(), `"expectedVersion":0`, `"expectedVersion":`+tc.version, 1)
			rr := httptest.NewRecorder()
			NewOperatorPermissionManagementHandler(spy).ServeHTTP(rr, operatorAdminTestRequest(t, "/v1/operators/synthetic-operator-b/permissions/operations", body))
			if rr.Code != tc.want || (tc.want == 400 && spy.called != 0) || (tc.want == 200 && spy.called != 1) {
				t.Errorf("status=%d want=%d owner calls=%d", rr.Code, tc.want, spy.called)
			}
		})
	}
}

func TestOperatorPermissionTerminalRevisionReservedForRevoke(t *testing.T) {
	for _, tc := range []struct {
		state   string
		version string
		want    int
	}{
		{"ACTIVE", "9007199254740989", 200},
		{"ACTIVE", "9007199254740990", 400},
		{"REVOKED", "9007199254740990", 200},
		{"REVOKED", "9007199254740991", 400},
	} {
		t.Run(tc.state+"/"+tc.version, func(t *testing.T) {
			spy := &operatorPermissionManagerSpy{}
			body := strings.Replace(validOperatorAdminBody(), "\"state\":\"ACTIVE\"", "\"state\":\""+tc.state+"\"", 1)
			body = strings.Replace(body, "\"expectedVersion\":0", "\"expectedVersion\":"+tc.version, 1)
			rr := httptest.NewRecorder()
			NewOperatorPermissionManagementHandler(spy).ServeHTTP(rr, operatorAdminTestRequest(t, "/v1/operators/synthetic-operator-b/permissions/operations", body))
			if rr.Code != tc.want || (tc.want == 400 && spy.called != 0) || (tc.want == 200 && spy.called != 1) {
				t.Fatalf("status=%d want=%d calls=%d", rr.Code, tc.want, spy.called)
			}
		})
	}
}
