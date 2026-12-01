package testfixture

import (
	"crypto/sha256"
	"encoding/base64"
)

// Bearer returns a deterministic canonical wire credential for synthetic tests.
// It is never an Identity-issued session and confers no authority.
func Bearer(label string) string {
	digest := sha256.Sum256([]byte("dsh-test-fixture:" + label))
	return base64.RawURLEncoding.EncodeToString(digest[:])
}
