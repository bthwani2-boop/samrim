package storeaccess

// ValidRelation admits the two DSH Store commercial relationships.
func ValidRelation(relation string) bool { return relation == "MARKETPLACE" || relation == "DIRECT" }
