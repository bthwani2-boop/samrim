package customeraddress

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestCustomerAddressEscapedRepresentation(t *testing.T) {
	escaped := strings.Repeat(`\ud83d\ude00`, 80)
	details := strings.Repeat(`\ud83d\ude00`, 300)
	body := []byte(`{"cityId":"sanaa","label":"` + escaped + `","details":"` + details + `","latitude":15.3,"longitude":44.2,"expectedVersion":0}`)
	for _, tc := range []struct {
		name string
		body []byte
		want bool
	}{
		{"full escaped text", body, true},
		{"exact wire ceiling", append(append([]byte{}, body...), bytes.Repeat([]byte(" "), 8192-len(body))...), true},
		{"over wire ceiling", append(append([]byte{}, body...), bytes.Repeat([]byte(" "), 8193-len(body))...), false},
		{"over decoded label", bytes.Replace(body, []byte(escaped), []byte(escaped+`\ud83d\ude00`), 1), false},
		{"invalid Unicode", bytes.Replace(body, []byte(`\ud83d\ude00`), []byte(`\ud800`), 1), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := httptest.NewRequest(http.MethodPut, "/v1/addresses/addr-00000000000000000000000000000001", bytes.NewReader(tc.body))
			r.Header.Set("Content-Type", "application/json")
			got, ok := decodeAddressChange(httptest.NewRecorder(), r)
			if ok != tc.want || ok && (got.Label != strings.Repeat("\U0001f600", 80) || got.Details != strings.Repeat("\U0001f600", 300)) {
				t.Fatalf("escaped address bytes=%d admitted=%v want=%v", len(tc.body), ok, tc.want)
			}
		})
	}
}
