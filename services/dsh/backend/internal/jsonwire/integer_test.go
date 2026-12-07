package jsonwire

import (
	"math"
	"testing"
)

func TestExactIntegerDomain(t *testing.T) {
	if MaxExactInteger != 9007199254740991 {
		t.Fatal("unsafe interoperable ceiling")
	}
	for _, tc := range []struct {
		value                                      int64
		counter, version, nextCounter, nextVersion bool
	}{
		{math.MinInt64, false, false, false, false},
		{-1, false, false, false, false},
		{0, true, false, true, false},
		{1, true, true, true, true},
		{9007199254740990, true, true, true, true},
		{9007199254740991, true, true, false, false},
		{9007199254740992, false, false, false, false},
		{math.MaxInt64, false, false, false, false},
	} {
		if ValidCounter(tc.value) != tc.counter || ValidVersion(tc.value) != tc.version || ValidExpectedCounter(tc.value) != tc.nextCounter || ValidExpectedVersion(tc.value) != tc.nextVersion {
			t.Fatalf("domain mismatch at %d", tc.value)
		}
	}
}

func TestCanonicalNonnegativeInt64(t *testing.T) {
	for _, tc := range []struct {
		raw   string
		value int64
		ok    bool
	}{
		{"0", 0, true}, {"1", 1, true}, {"50", 50, true},
		{"2147483647", math.MaxInt32, true},
		{"9007199254740991", MaxExactInteger, true},
		{"9007199254740992", MaxExactInteger + 1, true},
		{"9223372036854775807", math.MaxInt64, true},
		{"", 0, false}, {"+1", 0, false}, {"-0", 0, false}, {"-1", 0, false},
		{"00", 0, false}, {"01", 0, false}, {"09223372036854775807", 0, false},
		{"9223372036854775808", 0, false}, {"18446744073709551615", 0, false},
		{" 1", 0, false}, {"1 ", 0, false}, {"1\n", 0, false}, {"1.0", 0, false},
		{"1e0", 0, false}, {"1_0", 0, false}, {"0x1", 0, false}, {"\u0661", 0, false},
	} {
		value, ok := ParseCanonicalNonnegativeInt64(tc.raw)
		if ok != tc.ok || value != tc.value {
			t.Errorf("parse %q = %d, %v; want %d, %v", tc.raw, value, ok, tc.value, tc.ok)
		}
	}
}
