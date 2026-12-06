package stores

import (
	"strings"
	"testing"
	"time"
)

func TestCustomerScheduleEvidence(t *testing.T) {
	now := time.Date(2026, 11, 24, 9, 0, 0, 0, time.UTC)
	for _, tc := range []struct {
		name, raw, want string
		version         int64
	}{
		{"missing", "", "UNAVAILABLE", 0},
		{"missing version", `{"timezone":"UTC","weekly":[]}`, "UNAVAILABLE", 0},
		{"closed", `{"version":3,"timezone":"UTC","weekly":[]}`, "CLOSED_BY_SCHEDULE", 3},
		{"open", `{"version":3,"timezone":"UTC","weekly":[{"weekday":2,"opens":540,"closes":600}]}`, "OPEN_BY_SCHEDULE", 3},
		{"paused", `{"version":4,"pausedUntil":"2026-11-24T13:00:00.000001+03:00","timezone":"UTC","weekly":[{"weekday":2,"opens":540,"closes":660}]}`, "PAUSED", 4},
		{"paused exact zero padding", `{"version":4,"pausedUntil":"2026-11-24T10:00:00.000001000Z"}`, "PAUSED", 4},
		{"impossible stored nanosecond", `{"version":4,"pausedUntil":"2026-11-24T10:00:00.000000001Z"}`, "UNAVAILABLE", 0},
		{"precision lost by Go parser", `{"version":4,"pausedUntil":"2026-11-24T10:00:00.1234560001Z"}`, "UNAVAILABLE", 0},
		{"pause ends now", `{"version":4,"pausedUntil":"2026-11-24T09:00:00Z"}`, "UNAVAILABLE", 0},
		{"invalid pause", `{"version":4,"pausedUntil":"infinity"}`, "UNAVAILABLE", 0},
		{"wrong timezone", `{"version":1,"timezone":"Local","weekly":[]}`, "UNAVAILABLE", 0},
		{"missing schedule", `{"version":2,"timezone":"UTC"}`, "UNAVAILABLE", 0},
		{"unsafe version", `{"version":9007199254740992,"pausedUntil":"2026-11-24T10:00:00Z"}`, "UNAVAILABLE", 0},
		{"overlapping", `{"version":2,"timezone":"UTC","weekly":[{"weekday":2,"opens":0,"closes":600},{"weekday":2,"opens":300,"closes":720}]}`, "UNAVAILABLE", 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			result := EvaluateCustomerSchedule(now, []byte(tc.raw))
			if result.Status != tc.want || result.Version != tc.version {
				t.Fatalf("got %+v, want %s/%d", result, tc.want, tc.version)
			}
			if tc.want == "PAUSED" {
				if result.PausedUntil == nil || result.PausedUntil.Format(time.RFC3339Nano) != "2026-11-24T10:00:00.000001Z" {
					t.Fatalf("expected exact UTC expiry, got %v", result.PausedUntil)
				}
			} else if result.PausedUntil != nil {
				t.Fatalf("non-paused evidence returned expiry %v", result.PausedUntil)
			}
		})
	}
}

func TestCustomerScheduleEvidenceExactVersionAndHalfOpenWindows(t *testing.T) {
	now := time.Date(2026, 11, 24, 9, 0, 0, 0, time.UTC)
	for _, tc := range []struct {
		name, raw, status string
		version           int64
	}{
		{"negative version", `{"version":-1,"timezone":"UTC","weekly":[]}`, "UNAVAILABLE", 0},
		{"null schedule", `{"version":1,"timezone":"UTC","weekly":null}`, "UNAVAILABLE", 0},
		{"malformed JSON", `{"version":`, "UNAVAILABLE", 0},
		{"max exact version", `{"version":9007199254740991,"timezone":"UTC","weekly":[]}`, "CLOSED_BY_SCHEDULE", 9007199254740991},
		{"exact closing boundary", `{"version":1,"timezone":"UTC","weekly":[{"weekday":2,"opens":480,"closes":540}]}`, "CLOSED_BY_SCHEDULE", 1},
		{"overnight local schedule", `{"version":2,"timezone":"Asia/Aden","weekly":[{"weekday":1,"opens":1380,"closes":780}]}`, "OPEN_BY_SCHEDULE", 2},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := EvaluateCustomerSchedule(now, []byte(tc.raw))
			if got.Status != tc.status || got.Version != tc.version || got.PausedUntil != nil {
				t.Fatalf("got %+v, want %s/%d without pause", got, tc.status, tc.version)
			}
		})
	}
}

func TestPublicStoreProjectionSharesVisibilityAcrossScheduleModes(t *testing.T) {
	plain, scheduled := PublicStoresSQL("dsh_test_owner", false), PublicStoresSQL("dsh_test_owner", true)
	const tail = `transaction_timestamp()
 FROM "dsh_test_owner".stores s`
	_, plainTail, plainOK := strings.Cut(plain, tail)
	_, scheduledTail, scheduledOK := strings.Cut(scheduled, tail)
	if !plainOK || !scheduledOK || plainTail != scheduledTail {
		t.Fatal("public Store visibility or selectors diverge by schedule capability")
	}
	for _, relation := range []string{"store_operational_availability", "store_operational_weekly_hours"} {
		if strings.Contains(plain, relation) || !strings.Contains(scheduled, relation) {
			t.Fatalf("optional relation %q not confined to schedule evidence", relation)
		}
	}
	if !strings.Contains(plain, "NULL::jsonb") || !strings.Contains(plainTail, "s.published AND c.active AND v.active") ||
		!strings.Contains(plainTail, "s.relation='MARKETPLACE'") {
		t.Fatal("public Store projection lost existing admission semantics")
	}
}
