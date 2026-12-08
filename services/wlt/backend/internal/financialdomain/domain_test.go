package financialdomain

import (
	"strings"
	"testing"
	"time"
)

func TestFinancialScalarContractBoundaries(t *testing.T) {
	for _, v := range []struct {
		raw   string
		valid bool
	}{
		{"abcdefg", false}, {"aB_-.012", true}, {strings.Repeat("a", 128), true}, {strings.Repeat("a", 129), false},
		{"abc defg", false}, {"abcdefgh\n", false}, {"abcdefgh/", false}, {"abcdefgé", false},
	} {
		if ValidID(v.raw) != v.valid {
			t.Errorf("unexpected ID admission %q", v.raw)
		}
	}
	for _, v := range []struct {
		raw   string
		valid bool
	}{
		{"", false}, {"a", true}, {"store-01", true}, {strings.Repeat("a", 64), true}, {strings.Repeat("a", 65), false},
		{"Store-01", false}, {"store_01", false}, {"store 01", false},
	} {
		if ValidStoreID(v.raw) != v.valid {
			t.Errorf("unexpected StoreID admission %q", v.raw)
		}
	}
	for _, v := range []struct {
		raw                   string
		aggregate, individual bool
	}{
		{"0", true, true}, {"9223372036854775807", true, true}, {"9223372036854775808", true, false},
		{strings.Repeat("9", 38), true, false}, {strings.Repeat("9", 39), false, false},
		{"-1", false, false}, {"+1", false, false}, {"01", false, false}, {"1.0", false, false}, {"1\n", false, false},
	} {
		_, ok := ParseInt64YER(v.raw)
		if ok != v.individual || ValidDecimalYER(v.raw) != v.aggregate {
			t.Errorf("unexpected amount admission %q", v.raw)
		}
	}
	for _, v := range []struct{ raw, utc string }{
		{"2027-01-01T03:00:00.000001000+03:00", "2027-01-01T00:00:00.000001Z"},
		{"0001-01-01T00:00:00.000001Z", "0001-01-01T00:00:00.000001Z"},
		{"9999-12-31T23:59:59.999999Z", "9999-12-31T23:59:59.999999Z"},
		{"2027-01-01T00:00:00.0000001Z", ""}, {"2027-02-30T00:00:00Z", ""},
		{"0001-01-01T01:00:00+01:00", ""}, {"9999-12-31T23:59:59-01:00", ""},
		{"2027-01-01T00:00:00+02:60", ""},
	} {
		at, ok := ParseAgreementInstant(v.raw)
		if ok != (v.utc != "") || (ok && (at.Location() != time.UTC || at.Format(time.RFC3339Nano) != v.utc)) {
			t.Errorf("unexpected instant admission %q: %s %v", v.raw, at, ok)
		}
	}
}
