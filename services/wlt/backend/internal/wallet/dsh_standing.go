package wallet

import (
	"context"
	"errors"
	"github.com/bthwani2-boop/samrim/services/wlt/backend/internal/financialdomain"
	"net/http"
	"strings"
	"unicode"
	"unicode/utf8"
)

// DSH standing is an independent owner read, not an Identity session request.
// Store standing admits an operation-bound owner grant; the isolated Captain
// relationship uses only the native session credential. The shared wire
// transport verifies the exact DSH denial representation.
func readDSHStanding(ctx context.Context, client *http.Client, endpoint, auth string, destination any, limit int64, contract ownerDocumentContract) int {
	switch contract {
	case dshStandingDocument:
		if !validBearer(auth) && !validOwnerGrant(auth) {
			return http.StatusUnauthorized
		}
	case dshCaptainStandingDocument:
		if !validBearer(auth) {
			return http.StatusUnauthorized
		}
	default:
		return http.StatusServiceUnavailable
	}
	status, err := requestOwnerDocument(ctx, client, endpoint, auth, destination, limit, contract)
	if err != nil {
		return http.StatusServiceUnavailable
	}
	return status
}

const merchantStandingPath = "/v1/stores/mine"

// Every admitted WLT owner connection requires the original DSH origin.
func validateDSHOrigin(origin string, containerMode bool) error {
	if containerMode {
		if origin != "http://dsh:8080" {
			return errors.New("WLT requires the isolated DSH service origin")
		}
	} else if !validLoopbackOwnerOrigin(origin) {
		return errors.New("WLT requires the isolated DSH loopback origin")
	}
	return nil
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
		if !financialdomain.ValidStoreID(store.ID) || !utf8.ValidString(store.Name) ||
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

func ownedStoreRelation(ctx context.Context, client *http.Client, origin, auth, actorID, storeID string, containerMode bool) (string, int) {
	if err := validateDSHOrigin(origin, containerMode); err != nil || !financialdomain.ValidStoreID(storeID) || !validActorID(actorID) {
		return "", http.StatusServiceUnavailable
	}
	var standing merchantStanding
	status := readDSHStanding(ctx, client, origin+merchantStandingPath, auth, &standing, maxOwnerReplyLimit, dshStandingDocument)
	if status != http.StatusOK {
		return "", status
	}
	return standing.relationFor(actorID, storeID)
}

type financialStanding struct {
	ActorID      string `json:"actorId"`
	StoreID      string `json:"storeId"`
	Relation     string `json:"relation"`
	OwnerActorID string `json:"ownerActorId"`
}

// Shared DSH authority read for isolated proposal and decision commands.
// An unpublished Store is eligible for review but conveys no checkout rights.
func financeStoreStanding(ctx context.Context, client *http.Client, origin, auth, actorID, storeID string, containerMode bool) (financialStanding, int) {
	var standing financialStanding
	if err := validateDSHOrigin(origin, containerMode); err != nil || !financialdomain.ValidStoreID(storeID) {
		return standing, http.StatusServiceUnavailable
	}
	endpoint := origin + "/v1/operators/stores/" + storeID + "/financial-standing"
	status := readDSHStanding(ctx, client, endpoint, auth, &standing, smallOwnerReplyLimit, dshStandingDocument)
	if status != http.StatusOK {
		return financialStanding{}, status
	}
	if standing.ActorID != actorID || standing.StoreID != storeID || !validActorID(standing.OwnerActorID) ||
		(standing.Relation != "DIRECT" && standing.Relation != "MARKETPLACE") {
		return financialStanding{}, http.StatusServiceUnavailable
	}
	return standing, http.StatusOK
}

// The operational standing is evidence only while the same Captain
// session remains current. Bound the peer read by the earliest observed
// expiry, then verify the Identity session again before admitting the fact.
func observeSandboxCaptainStanding(ctx context.Context, identity identityReader, auth string, before principal, origin string) (principal, int64, error) {
	if before.Role != "captain" || !validActorID(before.ActorID) {
		return principal{}, 0, errSandboxAuthority
	}
	bounded, cancel := sandboxAuthorityContext(ctx, before)
	defer cancel()
	if err := sandboxAuthorityOutcome(bounded, http.StatusOK, before); err != nil {
		return principal{}, 0, err
	}
	version, err := readSandboxCaptainStanding(bounded, auth, before, origin)
	if err != nil {
		return principal{}, 0, err
	}
	current, err := confirmSandboxPrincipal(bounded, identity, auth, before)
	if err != nil {
		return principal{}, 0, err
	}
	return current, version, nil
}

// Read actual DSH standing, not a WLT copy of operational eligibility.
func readSandboxCaptainStanding(ctx context.Context, auth string, actor principal, origin string) (int64, error) {
	if !validLoopbackOwnerOrigin(origin) {
		return 0, errSandboxUnconfirmed
	}
	var result struct {
		ActorID string `json:"actorId"`
		Status  string `json:"status"`
		Version int64  `json:"version"`
	}
	status := readDSHStanding(ctx, isolatedOwnerClient, origin+"/v1/captains/me/standing", auth, &result, smallOwnerReplyLimit, dshCaptainStandingDocument)
	if err := sandboxAuthorityOutcome(ctx, status, actor); err != nil {
		return 0, err
	}
	if result.ActorID != actor.ActorID || result.Status != "APPROVED" || result.Version < 1 || result.Version > 9007199254740989 {
		return 0, errSandboxAuthority
	}
	return result.Version, nil
}

// DSH readiness is an observation of the already admitted original peer.
// It does not establish a Merchant or Captain's current standing.
func (peers ownerPeers) checkDSHHealth(ctx context.Context) error {
	var health struct {
		Service string `json:"service"`
		Status  string `json:"status"`
	}
	status, err := requestOwnerDocument(ctx, isolatedOwnerClient, peers.dshOrigin+"/health", "", &health, smallOwnerReplyLimit, dshHealthDocument)
	if err != nil || status != http.StatusOK || health.Service != "dsh" || health.Status != "ok" {
		return errors.New("DSH development dependency unavailable")
	}
	return nil
}
