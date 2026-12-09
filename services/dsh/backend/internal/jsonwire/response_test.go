package jsonwire

import (
	"errors"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"testing"
)

type failedResponseValue struct{}

func (failedResponseValue) MarshalJSON() ([]byte, error) {
	return []byte("{\"private\":\"must not escape\"}"), errors.New("private encoding detail")
}

type responseWireValue string

func (value responseWireValue) MarshalJSON() ([]byte, error) {
	return []byte(value), nil
}

func TestWriteJSONPreservesWireAndRejectsEncodingFailure(t *testing.T) {
	for _, profile := range []struct {
		name                    string
		profiles                []ResponseProfile
		media, fallback, ending string
	}{
		{"default store", nil, "application/json; charset=utf-8", "{\"code\":\"STORE_OWNER_UNAVAILABLE\"}", "\n"},
		{"explicit store", []ResponseProfile{StoreResponse}, "application/json; charset=utf-8", "{\"code\":\"STORE_OWNER_UNAVAILABLE\"}", "\n"},
		{"error envelope", []ResponseProfile{ErrorResponse}, "application/json; charset=utf-8", "{\"error\":\"OWNER_UNAVAILABLE\"}", "\n"},
		{"plain error", []ResponseProfile{PlainErrorResponse}, "application/json", "{\"error\":\"OWNER_UNAVAILABLE\"}", "\n"},
		{"employee", []ResponseProfile{EmployeeResponse}, "application/json", "{\"code\":\"EMPLOYEE_OWNER_UNAVAILABLE\"}", ""},
	} {
		t.Run(profile.name, func(t *testing.T) {
			for _, tc := range []struct {
				name         string
				status, want int
				value        any
				body         string
			}{
				{"success", 200, 200, map[string]string{"id": "a"}, "{\"id\":\"a\"}"},
				{"created", 201, 201, map[string]string{"id": "a"}, "{\"id\":\"a\"}"},
				{"unauthorized", 401, 401, map[string]string{"id": "a"}, "{\"id\":\"a\"}"},
				{"channel", 200, 503, make(chan int), profile.fallback},
				{"nonfinite", 200, 503, math.Inf(1), profile.fallback},
				{"marshal error", 201, 503, failedResponseValue{}, profile.fallback},
				{"denial serialization error", 401, 503, make(chan int), profile.fallback},
				{"invalid UTF-8 value", 200, 503, map[string]string{"id": string([]byte{0xff})}, profile.fallback},
				{"invalid UTF-8 name", 201, 503, map[string]string{string([]byte{0xff}): "value"}, profile.fallback},
				{"nested duplicate decoded names", 200, 503, responseWireValue("{\"data\":{\"id\":1,\"\\u0069d\":2}}"), profile.fallback},
				{"unpaired surrogate value", 200, 503, responseWireValue("{\"id\":\"\\ud800\"}"), profile.fallback},
				{"unpaired surrogate name", 401, 503, responseWireValue("{\"\\udc00\":\"id\"}"), profile.fallback},
				{"valid unicode pair", 200, 200, map[string]string{"id": "\U0001f680"}, "{\"id\":\"\U0001f680\"}"},
			} {
				t.Run(tc.name, func(t *testing.T) {
					w := httptest.NewRecorder()
					if tc.status == 401 {
						w.Header().Set("WWW-Authenticate", "Bearer realm=\"dsh\"")
					}
					WriteJSON(w, tc.status, tc.value, profile.profiles...)
					r := w.Result()
					challenge := ""
					if tc.want == 401 {
						challenge = "Bearer realm=\"dsh\""
					}
					if r.StatusCode != tc.want || w.Body.String() != tc.body+profile.ending ||
						r.Header.Get("Content-Type") != profile.media ||
						r.Header.Get("Cache-Control") != "no-store" ||
						r.Header.Get("X-Content-Type-Options") != "nosniff" ||
						r.Header.Get("WWW-Authenticate") != challenge {
						t.Fatalf("status=%d headers=%v body=%q", r.StatusCode, r.Header, w.Body.String())
					}
				})
			}
		})
	}
}

func TestWriteJSONKeepsProfileRepresentation(t *testing.T) {
	type document struct {
		HTML string   `json:"html"`
		List []string `json:"list"`
		Zero int      `json:"zero,omitempty"`
	}
	value := document{HTML: "<&>"}
	for _, profile := range []ResponseProfile{StoreResponse, ErrorResponse, PlainErrorResponse, EmployeeResponse} {
		w := httptest.NewRecorder()
		WriteJSON(w, http.StatusOK, value, profile)
		want := "{\"html\":\"\\u003c\\u0026\\u003e\",\"list\":null}\n"
		if profile == EmployeeResponse {
			want = "{\"html\":\"<&>\",\"list\":[],\"zero\":0}"
		}
		if w.Code != http.StatusOK || w.Body.String() != want {
			t.Fatalf("profile=%d status=%d body=%q want=%q", profile, w.Code, w.Body.String(), want)
		}
	}
}

func TestWriteJSONRejectsInvalidProfile(t *testing.T) {
	for _, profiles := range [][]ResponseProfile{{ResponseProfile(255)}, {StoreResponse, ErrorResponse}} {
		w := httptest.NewRecorder()
		WriteJSON(w, http.StatusOK, map[string]string{"private": "no"}, profiles...)
		if w.Code != 503 || w.Body.String() != "{\"code\":\"STORE_OWNER_UNAVAILABLE\"}\n" {
			t.Fatalf("invalid profile admitted: %d %q", w.Code, w.Body.String())
		}
	}
}

func TestWriteJSONRejectsAmbiguousReceiptOnNativeHTTP(t *testing.T) {
	for _, h2 := range []bool{false, true} {
		server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			value := any(map[string]string{"id": "actor-a"})
			if r.URL.Path == "/invalid" {
				value = responseWireValue("{\"id\":1,\"\\u0069d\":2}")
			}
			WriteJSON(w, http.StatusOK, value, ErrorResponse)
		}))
		if h2 {
			server.EnableHTTP2 = true
			server.StartTLS()
		} else {
			server.Start()
		}
		for _, tc := range []struct {
			path, body string
			status     int
		}{
			{"/invalid", "{\"error\":\"OWNER_UNAVAILABLE\"}\n", 503},
			{"/valid", "{\"id\":\"actor-a\"}\n", 200},
		} {
			res, err := server.Client().Get(server.URL + tc.path)
			if err != nil {
				server.Close()
				t.Fatal(err)
			}
			body, err := io.ReadAll(res.Body)
			res.Body.Close()
			if err != nil || res.StatusCode != tc.status || string(body) != tc.body ||
				(res.ProtoMajor == 2) != h2 || res.Header.Get("Cache-Control") != "no-store" {
				server.Close()
				t.Fatalf("HTTP/2=%v status=%d body=%q error=%v", h2, res.StatusCode, body, err)
			}
		}
		server.Close()
	}
}

type ownerStateError string

func (e ownerStateError) Error() string    { return "private database error" }
func (e ownerStateError) SQLState() string { return string(e) }

func TestOwnerCommandFailureWire(t *testing.T) {
	for _, tc := range []struct {
		err    error
		status int
		code   string
	}{
		{ownerStateError("42501"), 403, "FORBIDDEN"},
		{ownerStateError("23505"), 409, "DISPATCH_CONFLICT"},
		{ownerStateError("23514"), 409, "DISPATCH_CONFLICT"},
		{ownerStateError("08006"), 503, "OWNER_UNAVAILABLE"},
		{errors.New("private database detail"), 503, "OWNER_UNAVAILABLE"},
		{errors.Join(errors.New("private"), ownerStateError("23514")), 409, "DISPATCH_CONFLICT"},
	} {
		w := httptest.NewRecorder()
		WriteOwnerCommandFailure(w, tc.err, "DISPATCH_CONFLICT")
		if w.Code != tc.status || w.Body.String() != "{\"error\":\""+tc.code+"\"}\n" ||
			w.Header().Get("Cache-Control") != "no-store" || w.Header().Get("WWW-Authenticate") != "" {
			t.Fatalf("status=%d headers=%v body=%q", w.Code, w.Header(), w.Body.String())
		}
	}
	for _, tc := range []struct {
		input, status   int
		code, challenge string
	}{
		{401, 401, "UNAUTHORIZED", `Bearer realm="dsh"`},
		{403, 403, "FORBIDDEN", ""},
		{200, 503, "OWNER_UNAVAILABLE", ""},
		{500, 503, "OWNER_UNAVAILABLE", ""},
	} {
		w := httptest.NewRecorder()
		WriteOwnerAuthStatus(w, tc.input)
		if w.Code != tc.status || w.Body.String() != "{\"error\":\""+tc.code+"\"}\n" ||
			w.Header().Get("WWW-Authenticate") != tc.challenge {
			t.Fatalf("status=%d headers=%v body=%q", w.Code, w.Header(), w.Body.String())
		}
	}
}
