package catalog

import (
	"errors"
	"net/http"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/storeaccess"
)

var ErrInvalidCatalogChange = errors.New("INVALID_CATALOG_CHANGE")

func writeFailure(w http.ResponseWriter, err error) {
	if errors.Is(err, ErrInvalidCatalogChange) {
		jsonwire.WriteJSON(w, http.StatusBadRequest, struct {
			Code string `json:"code"`
		}{"INVALID_OPERATIONAL_CHANGE"})
		return
	}
	storeaccess.WriteFailure(w, err)
}
