package session

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"strings"
	"testing"

	"github.com/fxamacker/cbor/v2"
)

func TestOperatorPasskeyStrictCredentialWire(t *testing.T) {
	enc := base64.RawURLEncoding.EncodeToString
	id := bytes.Repeat([]byte{1}, 32)
	auth := make([]byte, 37)
	auth[32] = 5
	cose, err := cbor.Marshal(map[int]any{1: 2, 3: -7, -1: 1, -2: make([]byte, 32), -3: make([]byte, 32)})
	if err != nil {
		t.Fatal(err)
	}
	attested := make([]byte, 55)
	copy(attested, auth)
	attested[32] = 0x45
	binary.BigEndian.PutUint16(attested[53:], uint16(len(id)))
	attested = append(append(attested, id...), cose...)
	attestation, err := cbor.Marshal(map[string]any{"fmt": "none", "attStmt": map[string]any{}, "authData": attested})
	if err != nil {
		t.Fatal(err)
	}

	for _, registration := range []bool{false, true} {
		name, ceremony := "assertion", "webauthn.get"
		if registration {
			name, ceremony = "registration", "webauthn.create"
		}
		t.Run(name, func(t *testing.T) {
			valid := `{"type":"` + ceremony + `","challenge":"AQ","origin":"https://example.test","future":{"unicode":"\ufffd","Other":true}}`
			type wireCase struct {
				name, client, old, replacement string
				want                           bool
			}
			cases := []wireCase{
				{name: "canonical", client: valid, want: true},
				{name: "padded credential rawId", client: valid, old: `"rawId":"` + enc(id) + `"`, replacement: `"rawId":"` + enc(id) + `="`},
				{name: "credential ID newline alias", client: valid, old: `"id":"` + enc(id) + `"`, replacement: `"id":"` + enc(id) + `\n"`},
				{name: "credential ID pad bit alias", client: valid, old: `"id":"` + enc(id) + `"`, replacement: `"id":"` + enc(id)[:len(enc(id))-1] + `F"`},
				{name: "signed data padding alias", client: valid, old: `"clientDataJSON":"` + enc([]byte(valid)) + `"`, replacement: `"clientDataJSON":"` + enc([]byte(valid)) + `="`},
				{name: "signed data newline alias", client: valid, old: `"clientDataJSON":"` + enc([]byte(valid)) + `"`, replacement: `"clientDataJSON":"` + enc([]byte(valid)) + `\n"`},
				{name: "future credential member", client: valid, old: `"response":{`, replacement: `"future":{"Other":true},"response":{`, want: true},
				{name: "credential case alias", client: valid, old: `"id":`, replacement: `"ID":`},
				{name: "response case alias", client: valid, old: `"clientDataJSON":`, replacement: `"ClientDataJSON":`},
				{name: "escaped response duplicate", client: valid, old: `"clientDataJSON":`, replacement: `"\u0063lientDataJSON":"e30","clientDataJSON":`},
				{name: "signed duplicate", client: strings.Replace(valid, `"challenge":`, `"challenge":"other","challenge":`, 1)},
				{name: "signed escaped duplicate", client: strings.Replace(valid, `"challenge":`, `"\u0063hallenge":"other","challenge":`, 1)},
				{name: "signed case alias", client: strings.Replace(valid, `"origin":`, `"Origin":`, 1)},
				{name: "signed invalid UTF8", client: strings.Replace(valid, "example", "exam"+string([]byte{0xff})+"ple", 1)},
				{name: "signed lone surrogate", client: strings.Replace(valid, "example", `\ud800`, 1)},
				{name: "signed trailing JSON", client: valid + "{}"},
				{name: "signed null", client: "null"},
				{name: "extension case alias", client: valid, old: `"response":{`, replacement: `"clientExtensionResults":{"AppID":true},"response":{`},
				{name: "nested credential properties alias", client: valid, old: `"response":{`, replacement: `"clientExtensionResults":{"credProps":{"RK":true}},"response":{`},
				{name: "nested large blob alias", client: valid, old: `"response":{`, replacement: `"clientExtensionResults":{"largeBlob":{"Written":true}},"response":{`},
				{name: "nested hmac alias", client: valid, old: `"response":{`, replacement: `"clientExtensionResults":{"hmacGetSecret":{"Output1":"AQ"}},"response":{`},
				{name: "nested prf alias", client: valid, old: `"response":{`, replacement: `"clientExtensionResults":{"prf":{"Enabled":true}},"response":{`},
				{name: "nested prf results alias", client: valid, old: `"response":{`, replacement: `"clientExtensionResults":{"prf":{"results":{"First":"AQ"}}},"response":{`},
				{name: "future extension", client: valid, old: `"response":{`, replacement: `"clientExtensionResults":{"future":{"Other":true}},"response":{`, want: true},
				{name: "malformed extension object", client: valid, old: `"response":{`, replacement: `"clientExtensionResults":[],"response":{`},
				{name: "missing signed field", client: valid, old: `"clientDataJSON":`, replacement: `"futureData":`},
				{name: "signed invalid base64", client: valid, old: enc([]byte(valid)), replacement: "!"},
				{name: "signed nested duplicate", client: strings.Replace(valid, `"Other":true`, `"Other":false,"Other":true`, 1)},
				{name: "signed whitespace", client: " \n" + valid + " \t", want: true},
				{name: "nested token binding case alias", client: strings.TrimSuffix(valid, "}") + `,"tokenBinding":{"Status":"supported"}}`},
			}
			if registration {
				cases = append(cases,
					wireCase{name: "attestation padding alias", client: valid, old: enc(attestation), replacement: enc(attestation) + "="},
					wireCase{name: "optional public key alias", client: valid, old: `"response":{`, replacement: `"response":{"publicKey":"AR",`},
					wireCase{name: "optional authenticator data alias", client: valid, old: `"response":{`, replacement: `"response":{"authenticatorData":"AQ=",`},
					wireCase{name: "canonical optional public key", client: valid, old: `"response":{`, replacement: `"response":{"publicKey":"AQ",`, want: true},
				)
			} else {
				cases = append(cases,
					wireCase{name: "signature alias", client: valid, old: `"signature":"AQ"`, replacement: `"signature":"AR"`},
					wireCase{name: "authenticator data padding alias", client: valid, old: enc(auth), replacement: enc(auth) + "="},
					wireCase{name: "optional user handle alias", client: valid, old: `"userHandle":"AQ"`, replacement: `"userHandle":"AQ\n"`},
				)
			}
			for _, tc := range cases {
				t.Run(tc.name, func(t *testing.T) {
					response := map[string]string{"clientDataJSON": enc([]byte(tc.client))}
					if registration {
						response["attestationObject"] = enc(attestation)
					} else {
						response["authenticatorData"] = enc(auth)
						response["signature"] = "AQ"
						response["userHandle"] = "AQ"
					}
					raw, err := json.Marshal(map[string]any{"id": enc(id), "rawId": enc(id), "type": "public-key", "response": response})
					if err != nil {
						t.Fatal(err)
					}
					if tc.old != "" {
						next := strings.Replace(string(raw), tc.old, tc.replacement, 1)
						if next == string(raw) {
							t.Fatal("fixture mutation did not apply")
						}
						raw = []byte(next)
					}
					var actual []byte
					if registration {
						var p, e = parseOperatorPasskeyRegistration(raw)
						err = e
						if p != nil {
							actual = p.Raw.AttestationResponse.ClientDataJSON
						}
					} else {
						var p, e = parseOperatorPasskeyAssertion(raw)
						err = e
						if p != nil {
							actual = p.Raw.AssertionResponse.ClientDataJSON
						}
					}
					if (err == nil) != tc.want {
						t.Fatalf("parse success=%v; want %v", err == nil, tc.want)
					}
					if tc.want && !bytes.Equal(actual, []byte(tc.client)) {
						t.Fatal("signed client data changed")
					}
				})
			}
		})
	}
}
