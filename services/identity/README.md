# Identity — owner implementation and development boundary

Identity alone owns actors, verification, roles, sessions, Operator permissions
and credentials. DSH owns Store grants and Captain operational standing; WLT owns
financial authority. See [Identity policy](../../governance/identity.md),
[engineering policy](../../governance/engineering.md) and
[journey acceptance](../../governance/journeys.md). This guide describes the
implementation and its admission boundaries, not current runtime or production
acceptance.

## Implementation and transport

The [Go entrypoint](backend/cmd/identity/main.go) composes the
[session domain](backend/internal/session/). The
[OpenAPI entrypoint](contracts/openapi/identity.openapi.yaml) defines the
operations, and the [public client](clients/README.md) owns consumer transport.

Native credential operations reject browser Origin, Cookie, applicable Fetch
Metadata and CORS request headers before owner access. Anonymous phone challenge
and explicitly admitted browser sessions use separate wire admission to the same
Identity authority. CORS is transport admission, never actor or permission
authorization.

| Native owner operation | Responsibility |
| --- | --- |
| GET and DELETE /v1/sessions/current | Resolve or revoke current opaque access against actor/role standing, versions, expiry and revocation. |
| POST /v1/sessions/persistent; POST and DELETE /v1/sessions/refresh | Establish, rotate or revoke persistent families. Independent 256-bit access and refresh secrets are persisted only as digests. Recent racing duplicates are rejected; later confirmed replay revokes the family. Idle and absolute expiry are owner-enforced. |
| POST /v1/customer-auth/phone-challenges and /v1/customer-auth/phone-verification | Bounded single-use synthetic phone proof and Customer session issuance. The challenge alone has its own anonymous browser admission. |
| POST /v1/actors/me/merchant-role and /v1/actors/me/merchant-session | Admit a never-provisioned Merchant role or rotate an active role session for the verified Customer actor. No Store grant or automatic reactivation follows. |
| POST /v1/actors/me/captain-role and /v1/actors/me/captain-session | Require approved DSH standing; revalidate the source credential after the DSH request. |
| Operator permission reads and commands | Read current explicit grants and apply separately admitted original-Operator administration with finite scope, revision, reason, command identity, audit and affected-session invalidation. |
| Operator passkey authentication, initial bootstrap and existing-actor recovery | Separate guarded ceremonies; bootstrap and recovery register credentials, and authentication separately issues the session. |

The [browser session contract](contracts/openapi/paths/browser-sessions.yaml)
exposes direct phone verification, original Operator passkey authentication,
family observation, renewal and revocation, Operator access and permission
administration. [Operation-scoped owner grants](contracts/openapi/paths/browser-owner-grants.yaml)
share the same persistent
family writer, not another session engine. Phone roles receive host-only Secure
HttpOnly SameSite Strict cookies; the exact original Operator origin uses
host-only Secure HttpOnly SameSite None Partitioned cookies. The browser does not
receive native bearer or refresh secrets in JSON. Credential-bearing requests
must satisfy the exact host, role origin, Fetch Metadata, CSRF marker and
operation-specific admission. The owner verifies current session family and
authority; browser transport never falls back to native credentials.

A short-lived owner grant is bound to the currently observed family, destination,
role and admitted operation. Identity resolves it against current authority;
rotation or revocation invalidates it. DSH and WLT retain their own operation
authorization and durable effects. See the exact operation selectors in the
contract rather than maintaining a duplicate list here.

## Database and serving boundary

Apply the fresh [database baseline](database/schema/) in order:
00_identity.sql, 10_verification.sql, 20_sessions.sql,
30_operator_permissions.sql and 40_operator_passkeys.sql. The database owner
then applies the [serving ACL](database/access/00_runtime.sql) in one transaction.
Follow the [infrastructure procedure](../../infra/README.md) for isolated
provisioning. The runtime role has no bootstrap or DDL authority. Never replay
the baseline into retained data.

The retired ten experimental migrations remain in
[historical Git source](https://github.com/bthwani2-boop/samrim/tree/e6eaa44691fe98e6aa4e876d3d8a4e2be5a6aedb/services/identity/database/migrations).
They are evidence, not installation commands. The
[previous owner guide](https://github.com/bthwani2-boop/samrim/blob/9ffef425c7bfbd374f515ca2ffc68fb6ce176b64/services/identity/README.md)
preserves dated compatibility, ACL and backup evidence; do not infer current
data counts, grants or image state from it. Retained-data upgrades and protected
recovery require separate owner authorization and evidence.

The Go process requires BTHWANI_ISOLATED_TEST_MODE=true, an admitted
identity_test_* schema and IDENTITY_TEST_DATABASE_URL. It binds loopback by
default; container binding requires explicit isolated container mode. Startup
and health verify the initialized isolated baseline, required table access and
enabled owner triggers. Container mode additionally verifies the dedicated
database and limited serving principal. The verify-development-db command
performs dedicated verification without serving. The configured private TLS
listener admits current-session, effective-permission and enabled browser
owner-grant resolution reads; preserve its trust boundary and do not publish it.

## Authentication admission

| Capability | Source gate |
| --- | --- |
| Synthetic phone | IDENTITY_SYNTHETIC_PHONE_AUTH; separate HMAC key, approved synthetic Yemen phone allowlist and isolated Mailpit SMTP. IDENTITY_PHONE_CHALLENGE_BROWSER_ORIGINS is an explicit default-empty list of exact origins for anonymous browser challenges; the phone handler also supplies this list to the opt-in browser session owner, which derives the exact isolated phone-role origins from it. |
| Browser session | IDENTITY_BROWSER_SESSION_ORIGIN (default empty) must be the isolated Identity alias. Each enabled Customer, Merchant and Captain scope requires its exact role origin in the phone handler's origin list; at most one isolated origin per role. Captain also requires its admission owner. Generic localhost challenge origins do not become credentialed session scopes. The original Operator scope comes from the separately enabled original passkey owner, not the phone list. |
| Captain | IDENTITY_ENABLE_ISOLATED_CAPTAIN_ADMISSION; verified DSH standing endpoint and container TLS trust. |
| Operator permissions | IDENTITY_ENABLE_ISOLATED_OPERATOR_PERMISSION_ADMIN; current original-Operator authority for administrative changes. |
| Operator Passkey | IDENTITY_ENABLE_ISOLATED_OPERATOR_PASSKEY_AUTH; matching RP ID and permitted origins. |
| Initial Operator | IDENTITY_ENABLE_ISOLATED_OPERATOR_BOOTSTRAP; exact verified development owner and separately authorized local-first-Owner mode. |
| Existing Operator recovery | IDENTITY_ENABLE_ISOLATED_OPERATOR_PASSKEY_RECOVERY; exact verified development owner and approved origin. |

Use the [canonical direct browser topology and verification procedure](../../infra/README.md#direct-browser-owner-topology)
for actual development origins and owner connections. Admitting a phone challenge
origin does not by itself enable protected browser sessions; the session owner
must also be configured and the applicable role and operation checks must pass.
An enabled Identity scope does not establish DSH/WLT admission or authenticated
journey acceptance. Configuration changes are protected by the existing owner
transition and writer-coordination rules.

These are source gates, not instructions to enable them or proof of activation.
Synthetic phone proof is not real provider or legal identity proof. Never expose
credentials in URLs, logs, Git, screenshots or chat.

### Original Operator and recovery

The offline issue-local-dev-root-ticket command requires isolated container
mode, explicit bootstrap opt-in, verified owner database privileges, the
approved localhost RP and origin, and direct human supervision. In bthwani-live,
the live Compose model binds enrollment to its isolated identity_test_dev
namespace and requires that no Operator exists. The existing development owner
still admits only its known synthetic fixtures in the absence of an original
Owner. Ticket issuance is separate from startup, CI and app launch.
Cryptographic and SQL tests use their own network-isolated disposable fixture.

Existing-actor recovery consumes independently authorized short-lived
actor-bound proof. The HTTP API cannot issue it, select an arbitrary actor or
create a second Owner. Recovery registers a replacement credential, revokes old
credentials/sessions and preserves the actor, grants, original-Owner marker and
audit. The source does not establish a production proof-issuance procedure.
A human must complete genuine user-verified WebAuthn and authenticate separately.

## Verification

Use the pinned Go toolchain for go test -count=1 ./... and go vet ./... from
backend/. Use the existing isolated PostgreSQL CI verifier and session
integration tests for fresh baseline, revocation, replay, concurrency, signed
WebAuthn, ACL and restore proof. Never point fixtures at retained development or
production data.

From the repository root, use pnpm check:contracts and the owner client tests
for affected contracts and clients. Verify source/runtime provenance, current
owner readback and actual Chrome/Android journeys as applicable. For browser
admission, distinguish valid preflight and guest observation from authenticated
family issuance, authorized owner grants and durable downstream outcomes.
A green unit test, enabled route or health response is not proof of an
authenticated actor, real provider, original-Owner continuity or complete
cross-owner journey. Production activation remains a separate gate.
