package session

import (
	"encoding/json/jsontext"
	jsonv2 "encoding/json/v2"
	"strings"

	"github.com/go-webauthn/webauthn/protocol"
)

// go-webauthn v0.18 uses JSON v1, which normalizes malformed Unicode and
// binds case-insensitive aliases, including in the decoded signed client data.
// Admit only unambiguous wire objects before invoking the original parser.
// Unknown future members remain permitted; signed bytes are never re-encoded.
func passkeyWireObject(raw jsontext.Value, names ...string) (map[string]jsontext.Value, error) {
	var fields map[string]jsontext.Value
	if raw.Kind() != '{' || jsonv2.Unmarshal(raw, &fields) != nil {
		return nil, ErrUnauthorized
	}
	for key := range fields {
		for _, name := range names {
			if key != name && strings.EqualFold(key, name) {
				return nil, ErrUnauthorized
			}
		}
	}
	return fields, nil
}

func optionalPasskeyWireObject(raw jsontext.Value, names ...string) (map[string]jsontext.Value, error) {
	if len(raw) == 0 || raw.Kind() == 'n' {
		return nil, nil
	}
	return passkeyWireObject(raw, names...)
}

func validatePasskeyExtensionWire(raw jsontext.Value) error {
	fields, err := optionalPasskeyWireObject(raw,
		protocol.ExtensionAppID, protocol.ExtensionAppIDExclude, protocol.ExtensionCredProps,
		protocol.ExtensionPRF, protocol.ExtensionLargeBlob, protocol.ExtensionRemoteClientDataJSON,
		protocol.ExtensionHMACCreateSecret, protocol.ExtensionHMACGetSecret)
	if err != nil {
		return err
	}
	if _, err = optionalPasskeyWireObject(fields[protocol.ExtensionCredProps], "rk"); err != nil {
		return err
	}
	if _, err = optionalPasskeyWireObject(fields[protocol.ExtensionLargeBlob], "supported", "blob", "written"); err != nil {
		return err
	}
	if _, err = optionalPasskeyWireObject(fields[protocol.ExtensionHMACGetSecret], "output1", "output2"); err != nil {
		return err
	}
	prf, err := optionalPasskeyWireObject(fields[protocol.ExtensionPRF], "enabled", "results")
	if err != nil {
		return err
	}
	_, err = optionalPasskeyWireObject(prf["results"], "first", "second")
	return err
}

// WebAuthn JSON byte fields must use the same canonical native decoder.
// The library still owns binary parsing, credential consistency, signature
// verification and ceremony semantics. Unknown future members remain intact.
func passkeyWireBytes(raw jsontext.Value, required bool) ([]byte, error) {
	if !required && (len(raw) == 0 || raw.Kind() == 'n') {
		return nil, nil
	}
	var encoded string
	if raw.Kind() != '"' || jsonv2.Unmarshal(raw, &encoded) != nil {
		return nil, ErrUnauthorized
	}
	decoded, err := decodeCanonicalBase64URL(encoded)
	if err != nil || (required && len(decoded) == 0) {
		return nil, ErrUnauthorized
	}
	return decoded, nil
}

func validateOperatorPasskeyWire(raw []byte, registration bool) error {
	fields, err := passkeyWireObject(raw, "id", "rawId", "type", "response", "authenticatorAttachment", "clientExtensionResults")
	if err != nil {
		return err
	}
	for _, name := range []string{"id", "rawId"} {
		if _, err = passkeyWireBytes(fields[name], true); err != nil {
			return err
		}
	}
	if err = validatePasskeyExtensionWire(fields["clientExtensionResults"]); err != nil {
		return err
	}
	responseNames := []string{"clientDataJSON", "authenticatorData"}
	if registration {
		responseNames = append(responseNames, "attestationObject", "transports", "publicKey", "publicKeyAlgorithm")
	} else {
		responseNames = append(responseNames, "signature", "userHandle")
	}
	response, err := passkeyWireObject(fields["response"], responseNames...)
	if err != nil {
		return err
	}
	signed, err := passkeyWireBytes(response["clientDataJSON"], true)
	if err != nil {
		return err
	}
	required, optional := []string{"authenticatorData", "signature"}, []string{"userHandle"}
	if registration {
		required, optional = []string{"attestationObject"}, []string{"authenticatorData", "publicKey"}
	}
	for _, name := range required {
		if _, err = passkeyWireBytes(response[name], true); err != nil {
			return err
		}
	}
	for _, name := range optional {
		if _, err = passkeyWireBytes(response[name], false); err != nil {
			return err
		}
	}
	client, err := passkeyWireObject(jsontext.Value(signed), "type", "challenge", "origin", "crossOrigin", "topOrigin", "tokenBinding", "new_keys_may_be_added_here")
	if err != nil {
		return err
	}
	_, err = optionalPasskeyWireObject(client["tokenBinding"], "status", "id")
	return err
}

func parseOperatorPasskeyAssertion(raw []byte) (*protocol.ParsedCredentialAssertionData, error) {
	if err := validateOperatorPasskeyWire(raw, false); err != nil {
		return nil, err
	}
	return protocol.ParseCredentialRequestResponseBytes(raw)
}

func parseOperatorPasskeyRegistration(raw []byte) (*protocol.ParsedCredentialCreationData, error) {
	if err := validateOperatorPasskeyWire(raw, true); err != nil {
		return nil, err
	}
	return protocol.ParseCredentialCreationResponseBytes(raw)
}
