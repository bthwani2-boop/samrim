package ownerschema

import (
	"strings"
	"testing"
)

func TestNamespaceDomain(t *testing.T) {
	for _, tc := range []struct {
		name            string
		isolated, valid bool
	}{
		{"dsh", false, true},
		{"dsh_test_a", true, true},
		{"dsh_test_0_", true, true},
		{"dsh_test_" + strings.Repeat("a", 50), true, true},
		{"dsh_test_" + strings.Repeat("a", 51), true, true},
		{"dsh_test_" + strings.Repeat("a", 54), true, true},
		{"dsh_test_" + strings.Repeat("a", 55), false, false},
		{"", false, false},
		{"dsh_test_", false, false},
		{"public", false, false},
		{"pg_temp", false, false},
		{"identity_test_a", false, false},
		{"wlt_test_a", false, false},
		{"dsh_test_A", false, false},
		{"dsh_test_ع", false, false},
		{"dsh_test_a.b", false, false},
		{"dsh_test_a ", false, false},
		{"dsh_test_a\n", false, false},
		{"dsh_test_a\x00", false, false},
		{"dsh_test_a\"b", false, false},
		{"dsh_test_a;b", false, false},
	} {
		if Isolated(tc.name) != tc.isolated || Valid(tc.name) != tc.valid {
			t.Errorf("schema %q: isolated=%v valid=%v", tc.name, Isolated(tc.name), Valid(tc.name))
		}
	}
}
