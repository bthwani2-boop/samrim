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
