package customercart

import (
	"context"
	"net/http"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
)

type browserCartOperation string

const (
	directoryGrant    browserCartOperation = "listCurrentCustomerCarts"
	detailGrant       browserCartOperation = "getCurrentCustomerCart"
	estimateGrant     browserCartOperation = "estimateCurrentCustomerCartMerchandise"
	replaceGrant      browserCartOperation = "replaceCurrentCustomerCart"
	listIntentsGrant  browserCartOperation = "listCurrentCustomerCheckoutIntents"
	readIntentGrant   browserCartOperation = "readCurrentCustomerCheckoutIntent"
	recordIntentGrant browserCartOperation = "recordCurrentCustomerCheckoutIntent"
)

type browserCartContext struct{}
type browserCartCredential struct {
	operation browserCartOperation
	token     string
}
type browserCartResolver interface {
	ResolveBrowserOwnerGrant(context.Context, string, string) (identityaccess.VerifiedActor, error)
}

func browserCartRequest(method string, operation browserCartOperation, handler http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if token, ok := identityaccess.BrowserOwnerGrant(r.Header); ok && r.Method == method {
			// Only the matched owner route chooses the authenticated purpose.
			ctx := context.WithValue(r.Context(), browserCartContext{}, browserCartCredential{operation, token})
			r = r.WithContext(ctx)
		}
		handler(w, r)
	}
}

func cartCredential(r *http.Request) string {
	if grant, ok := r.Context().Value(browserCartContext{}).(browserCartCredential); ok {
		return grant.token
	}
	token, _ := identityaccess.Bearer(r.Header)
	return token
}
