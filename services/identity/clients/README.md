# Identity client — public transport boundary

The private workspace package `@bthwani/identity` exposes [index.ts](index.ts).
Identity Go/PostgreSQL owns actor, role, session and permission decisions;
the client transports and validates owner replies. DSH owns Store grants,
and WLT owns financial authority. See the [owner guide](../README.md) and
[OpenAPI entrypoint](../contracts/openapi/identity.openapi.yaml).

## Modules and responsibilities

| Module | Responsibility |
| --- | --- |
| `phone-challenge.ts` | Canonical Yemeni mobile input and owner challenge/verification |
| `sessions.ts` | Current verified session read, revocation and shared native observation settlement |
| `persistent-sessions.ts` | Family establishment, rotation, revocation and verified credential handoff |
| `browser-sessions.ts` | Browser family observation, phone/passkey authentication, renewal, revocation, exact owner-operation grants and Operator access/permission commands |
| `native-session.ts` | Native session lifecycle and verified account binding |
| `isolated-session-storage.ts` | Exact primitive-key credential namespace, isolated storage binding and cookie evidence |
| `operator-passkeys.ts` | Canonical Operator ceremony input and receipt validation |
| `role-admission.ts` | Customer-bound Merchant/Captain admission and re-entry |
| `operator-permissions.ts` | Original Operator permission read and versioned command |
| `identity-evidence.ts` | Canonical credential, actor, session receipt and expiry validation |
| `owner-endpoint.ts` | Native and browser origin admission, Identity-bound Android owner connection topology, exact endpoint and browser operation scope |
| `owner-response.ts` | Stable owner errors and operation-specific refusal admission |
| `transport.ts` | One request deadline, dispatch, bounded response stream and settlement |
| `operator-permission-evidence.ts` | Immutable permission identifiers, command and receipt admission; independent of HTTP dispatch |
| `generated/identity-operations.ts` | Contract-derived method/path metadata |

## One bounded owner transport

All public SDK HTTP operations use the same transport. It rejects unsafe
origins and malformed credentials, rejects redirects and requires
`Cache-Control: no-store` for accepted responses. HTTPS is required except
for the explicit native and isolated browser development HTTP origins.
Native and anonymous operations omit browser credentials.

The browser session SDK uses the exact role and Identity origins admitted by
the [owner](../README.md#authentication-admission) and the
[development topology](../../../infra/README.md#direct-browser-owner-topology).
It uses credentialed CORS and the owner CSRF marker on contract-derived
browser session operations; anonymous phone challenge remains a separate
credential-free operation. Phone roles and the original Operator have
distinct cookie admission at Identity. The SDK never transports a native
bearer through this browser boundary.

Observation is read-only. Bind renewal, revocation and protected operations
to the observed actor, role and family where required; two families of the
same actor and role are not interchangeable. The browser's Web Locks API
serializes credential-changing operations through bounded settlement, and a
retired view cannot publish the result. The SDK does not retry unknown
mutations. Identity alone manages cookies and durable families.

For a direct DSH or WLT operation, use the observed browser family and the
exact admitted operation ID with `authorizeOwner`. The grant is valid for
at most 30 seconds and no later than the observed access expiry. It is
scoped to destination, role and operation and invalidated by access rotation
or revocation. Keep it only in memory, never as a native bearer. The receiving
owner still authorizes the operation; Identity admission does not establish
DSH or WLT runtime readiness.

The configured URL must match its serialized origin, optionally followed by
one root slash. Normalized aliases are rejected before dispatch. Operation
paths use literal ASCII segments; query strings, fragments, dot segments,
encoded aliases and empty segments are not admitted.

The entire request (including headers and body) has a 10-second maximum;
current-session read, persistent enrollment and family revocation use five
seconds. Rejected persistent handoff cleanup has two seconds. JSON bodies
also have a five-second read cap and a 16,384-byte limit; a bridge without
a readable stream is not admitted. A late response after cancellation or
deadline is discarded, never read back into another account. An owner
deadline is an outage for reads, not a caller account switch; any interrupted
mutation has an unknown result and is not automatically retried. A caller
cancellation is linked to the request without aborting the caller itself.

JSON receipts require an unambiguous application/json media type with no
charset parameter or an explicit UTF-8 charset. The transport rejects
contradictory length/transfer declarations, unsupported content codings,
invalid UTF-8 and BOM-prefixed documents. An identity-coded stream must
match its declared byte length exactly. Fetch-decoded gzip, deflate, br
and zstd responses are bounded by decoded bytes, not by assuming their
encoded Content-Length is the decoded size. Both the declared encoded size
(when present) and the decoded bytes remain bounded. Empty revocation
receipts admit no transfer or nonidentity content coding and no body bytes.

The native JSON parser owns grammar. The same bounded original document
is checked for duplicate decoded member names and exact mathematical safe
integers before any permission revision can be accepted. Equivalent integer
decimal/exponent forms are admitted; fractional and unsafe numeric values
are rejected without depending on reviver source-context support. The
numeric boundary does not change owner command semantics or prove
Go/PostgreSQL version-domain constraints.

Session, phone, permission, family and refusal evidence is captured from exact
own enumerable JSON data fields. Scalar credential receipts and admitted
permission commands are detached and immutable; public parser callers cannot
change those facts by changing the original object. The original HTTP and
owner authorization requirements remain unchanged.

## Credential and command lifecycle

Role admission and re-entry use the canonical owner endpoints; a rendered
screen cannot create standing or a Store grant. An uncertain versioned
permission command is recovered with the same operation identity and payload.

`readPersistentIdentityRole` checks the current owner role and requires either
a current verified actor or an independently retained actor expectation before
rotation. Identity receives the exact actor and role before any family mutation.
A denied access credential without that expectation cannot authorize renewal.
The SDK verifies the unexpired receipt and principal before storage handoff and
quarantines the previous refresh credential before dispatching rotation. An acknowledged
rotation is reconciled even when the view disappears; it cannot publish
into an abandoned view. After acknowledgement, the same observation
settlement verifies the received bearer at Identity and retains the earliest
access deadline and original refresh lifetime. Failed final observation
cannot compensate an acknowledged family. The storage owner confirms the
exact installed snapshot before presentation. The application owns serialized
secure storage and account switching. A rejected handoff remains rejected, with bounded
best-effort family revocation. Never automatically replay an unknown refresh
result. The owner HTTP budgets do not make a storage callback cancellable.

## Verification and contract maintenance

From the repository root:

```sh
node --test services/identity/clients/identity-client.test.mjs
pnpm --filter @bthwani/identity typecheck
node tools/dev/generate-openapi-operations.mjs --check identity
pnpm check:contracts
```

Regenerate with `node tools/dev/generate-openapi-operations.mjs identity`
only after an authorized contract change. Never hand-edit generated metadata.
Transport tests use synthetic responses and disposable loopback HTTP fixtures;
they do not prove real phone/Passkey login, persisted device state, deployed
owner ACLs, Android transport compatibility or production readiness.
Actual owner HTTP, durable PostgreSQL and affected Web/Android evidence belong
to the existing owner and journey acceptance workflow.
