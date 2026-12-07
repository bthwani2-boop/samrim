package stores

import (
	"strings"
	"testing"
)

func TestPublicStoreProjectionSharesVisibilityAcrossScheduleModes(t *testing.T) {
	plain, scheduled := PublicStoresWithoutScheduleSQL, PublicStoresWithScheduleSQL
	const tail = `transaction_timestamp()
 FROM stores s`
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

func TestCustomerStoreProjectionUsesBoundOwnerRelations(t *testing.T) {
	for _, name := range []string{"stores s", "service_cities c", "verticals v"} {
		if !strings.Contains(CustomerStoreRelationsSQL, name) {
			t.Fatalf("owner relation lost: %s", name)
		}
	}
	for _, query := range []string{PublicStoresWithoutScheduleSQL, PublicStoresWithScheduleSQL} {
		if strings.Count(query, CustomerStoreRelationsSQL) != 1 || strings.Count(query, CustomerStoreVisibleSQL) != 1 {
			t.Fatal("projection duplicated or bypassed owner source")
		}
		if strings.Contains(query, "dsh_test_") || strings.Contains(query, "__SCHEMA__") {
			t.Fatal("runtime namespace interpolated into constant owner statement")
		}
	}
}
