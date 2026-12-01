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
	if status := identity.readBoundedOwner(ctx, auth, endpoint, &standing, maxOwnerReplyLimit, dshStandingDocument); status != http.StatusOK {
		return "", status
	}
	return standing.relationFor(actorID, storeID)
}

// Each authority observation brackets the DSH call with Identity reads.
// A delayed successful standing response cannot revive a revoked or replaced
// session. The outer read boundary compares the two observations around WLT.
type merchantAgreementAuthority struct {
	identity identityReader
	endpoint string
	storeID  string
	relation string
}

func (a *merchantAgreementAuthority) verify(ctx context.Context, auth string) (principal, int) {
	actor, status := a.identity.readRole(ctx, auth, "merchant")
	if status != http.StatusOK {
		return principal{}, status
	}
	relation, status := ownedStoreRelation(ctx, a.identity, a.endpoint, auth, actor.ActorID, a.storeID)
	if status != http.StatusOK {
		return principal{}, status
	}
	current, status := a.identity.readRole(ctx, auth, "merchant")
	if status != http.StatusOK {
		return principal{}, status
	}
	verified, status := reconcilePrincipal(ctx, actor, current)
	if status != http.StatusOK {
		return principal{}, status
	}
	if a.relation != "" && a.relation != relation {
		return principal{}, http.StatusForbidden
	}
	a.relation = relation
	return verified, http.StatusOK
}

func (a *merchantAgreementAuthority) read(ctx context.Context, agreement agreementReader) (any, error) {
	if agreement == nil || a.relation == "" {
		return nil, errors.New("agreement read unavailable")
	}
	result, err := readAdmittedAgreement(ctx, agreement, a.storeID)
	if err != nil {
		return nil, err
	}
	if result.Proposal != nil && result.Proposal.Relation != a.relation {
		return nil, errors.New("agreement owner relation mismatch")
	}
	return result, nil
}

func merchantAgreementHandler(identity identityReader, endpoint string, agreement agreementReader) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		storeID := r.PathValue("storeID")
		if !storeIDRule.MatchString(storeID) {
			failure(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		// One request-local observation, never retained across actors or Stores.
		authority := merchantAgreementAuthority{identity: identity, endpoint: endpoint, storeID: storeID}
		serveAuthorizedRead(w, r, authority.verify, func(ctx context.Context, _ string) (any, error) {
			return authority.read(ctx, agreement)
		}, false)
	}
}
