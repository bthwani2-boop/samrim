package wallet

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"unicode"
	"unicode/utf8"
)

// Admit DSH's canonical origin for the selected isolated execution mode.
// Read-only consumers may omit it; agreement commands require it.
const merchantStandingPath = "/v1/stores/mine"

func admitDSHOrigin(containerMode bool, origins []string) (string, error) {
	if len(origins) == 0 || (len(origins) == 1 && origins[0] == "") {
		return "", nil
	}
	if len(origins) != 1 {
		return "", errors.New("ambiguous DSH origin")
	}
	origin := origins[0]
	if containerMode {
		if origin != "http://dsh:8080" {
			return "", errors.New("WLT requires the isolated DSH service origin")
		}
	} else if !validLoopbackOwnerOrigin(origin) {
		return "", errors.New("WLT requires the isolated DSH loopback origin")
	}
	return origin, nil
}

type merchantStoreStanding struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Relation  string `json:"relation"`
	Published *bool  `json:"published"`
}

type merchantStanding struct {
	ActorID string                  `json:"actorId"`
	Stores  []merchantStoreStanding `json:"stores"`
}

// DSH owns the complete Store directory, including unpublished Stores.
// Validate the whole projection before accepting any selected relation.
func (standing merchantStanding) relationFor(actorID, storeID string) (string, int) {
	if !validActorID(actorID) || standing.ActorID != actorID || standing.Stores == nil || len(standing.Stores) > 100 {
		return "", http.StatusServiceUnavailable
	}
	seen := make(map[string]struct{}, len(standing.Stores))
	relation := ""
	for _, store := range standing.Stores {
		if !storeIDRule.MatchString(store.ID) || !utf8.ValidString(store.Name) ||
			strings.TrimSpace(store.Name) == "" || utf8.RuneCountInString(store.Name) > 120 ||
			strings.ContainsFunc(store.Name, unicode.IsControl) ||
			(store.Relation != "DIRECT" && store.Relation != "MARKETPLACE") || store.Published == nil {
			return "", http.StatusServiceUnavailable
		}
		if _, duplicate := seen[store.ID]; duplicate {
			return "", http.StatusServiceUnavailable
		}
		seen[store.ID] = struct{}{}
		if store.ID == storeID {
			relation = store.Relation
		}
	}
	if relation == "" {
		return "", http.StatusForbidden
	}
	return relation, http.StatusOK
}

func ownedStoreRelation(ctx context.Context, identity identityReader, endpoint, auth, actorID, storeID string) (string, int) {
	if endpoint == "" || !storeIDRule.MatchString(storeID) || !validActorID(actorID) {
		return "", http.StatusServiceUnavailable
	}
	var standing merchantStanding
	var status int
	if validOwnerGrant(auth) {
		if !strings.HasSuffix(endpoint, merchantStandingPath) {
			return "", http.StatusServiceUnavailable
		}
		var err error
		status, err = requestOwnerDocument(ctx, identity.client, endpoint, auth, &standing, maxOwnerReplyLimit, dshStandingDocument)
		if err != nil {
			return "", http.StatusServiceUnavailable
		}
	} else {
		status = identity.readBoundedOwner(ctx, auth, endpoint, &standing, maxOwnerReplyLimit, dshStandingDocument)
	}
	if status != http.StatusOK {
		return "", status
	}
	return standing.relationFor(actorID, storeID)
}
