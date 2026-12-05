package customercart

import (
	"context"
	"net/http"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
)

type browserCustomerOperation string

const (
	directoryGrant    browserCustomerOperation = "listCurrentCustomerCarts"
	detailGrant       browserCustomerOperation = "getCurrentCustomerCart"
	estimateGrant     browserCustomerOperation = "estimateCurrentCustomerCartMerchandise"
	replaceGrant      browserCustomerOperation = "replaceCurrentCustomerCart"
	listIntentsGrant  browserCustomerOperation = "listCurrentCustomerCheckoutIntents"
	readIntentGrant   browserCustomerOperation = "readCurrentCustomerCheckoutIntent"
	recordIntentGrant browserCustomerOperation = "recordCurrentCustomerCheckoutIntent"
)

type browserCustomerContext struct{}
type browserCustomerCredential struct {
	operation browserCustomerOperation
	token     string
}
type browserCustomerResolver interface {
	ResolveBrowserOwnerGrant(context.Context, string, string) (identityaccess.VerifiedActor, error)
}

func browserCustomerRequest(method string, operation browserCustomerOperation, handler http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if token, ok := identityaccess.BrowserOwnerGrant(r.Header); ok && r.Method == method {
			ctx := context.WithValue(r.Context(), browserCustomerContext{}, browserCustomerCredential{operation, token})
			r = r.WithContext(ctx)
		}
		handler(w, r)
	}
}

func customerCredential(r *http.Request) string {
	if grant, ok := r.Context().Value(browserCustomerContext{}).(browserCustomerCredential); ok {
		return grant.token
	}
	token, _ := identityaccess.Bearer(r.Header)
	return token
}
