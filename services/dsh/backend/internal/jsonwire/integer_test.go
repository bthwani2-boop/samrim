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
