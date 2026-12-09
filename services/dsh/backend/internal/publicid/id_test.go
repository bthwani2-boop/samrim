package publicid

import (
	"strings"
	"testing"
)

func TestPublicIDContract(t *testing.T) {
	for _, value := range []string{"a", "0", "-", "market-sanaa", strings.Repeat("z", 64)} {
		if !Valid(value) {
			t.Errorf("rejected contracted PublicId %q", value)
		}
	}
	for _, value := range []string{"", strings.Repeat("a", 65), "A", "a_b", "a.b", "a/b", "a\\b", "a\n", "a\x00", "a\r", "a ", " a", "\uFEFFa", "\u0633", "\U0001F600", "\xff"} {
		if Valid(value) {
			t.Errorf("admitted non-PublicId %q", value)
		}
	}
	for n := 0; n < 256; n++ {
		b := byte(n)
		want := b >= 'a' && b <= 'z' || b >= '0' && b <= '9' || b == '-'
		if got := Valid("x" + string([]byte{b}) + "y"); got != want {
			t.Errorf("ASCII/invalid UTF-8 byte %02x: got %v want %v", b, got, want)
		}
	}
}

func TestOperationIDContract(t *testing.T) {
	for _, value := range []string{"a1234567", "A0._-xyz", strings.Repeat("x", 128)} {
		if !ValidOperation(value) {
			t.Errorf("rejected valid operation %q", value)
		}
	}
	for _, value := range []string{"", "1234567", strings.Repeat("x", 129), "operation\n", "operation\r", "operation/", "operation\x00", "operationش", "operation\xff"} {
		if ValidOperation(value) {
			t.Errorf("admitted invalid operation %q", value)
		}
	}
	for n := 0; n < 256; n++ {
		b := byte(n)
		want := b >= 'a' && b <= 'z' || b >= 'A' && b <= 'Z' || b >= '0' && b <= '9' || b == '.' || b == '_' || b == '-'
		if got := ValidOperation("operatio" + string([]byte{b})); got != want {
			t.Errorf("byte %02x: got %v want %v", b, got, want)
		}
	}
}

func TestFulfillmentReferenceContracts(t *testing.T) {
	for _, raw := range []string{"offer-01", "assign-0001", "inv-00001", strings.Repeat("a", 128)} {
		if !ValidFulfillmentReference(raw) {
			t.Errorf("rejected reference %q", raw)
		}
	}
	for _, raw := range []string{"short", "offer/01", "offer-01\n", string([]byte{0xff}), strings.Repeat("a", 129)} {
		if ValidFulfillmentReference(raw) {
			t.Errorf("admitted malformed reference %q", raw)
		}
	}
	for _, raw := range []string{"order-1", "order-A._-0", "order-" + strings.Repeat("a", 122)} {
		if !ValidFulfillmentOrder(raw) {
			t.Errorf("rejected order reference %q", raw)
		}
	}
	for _, raw := range []string{"order-", "order-X/Y", "Order-1", "order-" + strings.Repeat("a", 123), "order-\xff"} {
		if ValidFulfillmentOrder(raw) {
			t.Errorf("admitted malformed order reference %q", raw)
		}
	}
}
