package stores

import (
	"strings"
	"testing"
)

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

func TestCustomerStoreProjectionUsesQuotedOwnerRelations(t *testing.T) {
	schema := `dsh"owner`
	const quoted = `"dsh""owner"`
	relations := CustomerStoreRelationsSQL(schema)
	for _, name := range []string{"stores s", "service_cities c", "verticals v"} {
		if !strings.Contains(relations, quoted+"."+name) {
			t.Fatalf("owner relation not quoted: %s", name)
		}
	}
	for _, mode := range []bool{false, true} {
		query := PublicStoresSQL(schema, mode)
		if strings.Count(query, relations) != 1 || strings.Count(query, CustomerStoreVisibleSQL) != 1 {
			t.Fatalf("projection duplicated or bypassed owner source: %t", mode)
		}
		if strings.Contains(query, `dsh"owner.`) {
			t.Fatal("unquoted owner identifier")
		}
	}
}
