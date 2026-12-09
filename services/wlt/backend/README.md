# WLT — isolated Go runtime

WLT is the authoritative read/write financial owner. The
[owner HTTP contract](../contracts/openapi/README.md) defines financial
reads and transactional agreement commands. One canonical read/write
handler in [wallet](internal/wallet/serving.go) mounts both in the
development binary in [cmd/wlt](cmd/wlt/). Follow the
[WLT transition decision](../../../governance/engineering.md#local-development-data-lifecycle)
for the least-privilege read/write runtime and required proof.
The current agreement commands do not activate
agreements, authorize checkout, capture payments, settle balances or
transfer money.

## Runtime configuration and admission

Use the repository Go pin. Both modes require
BTHWANI_ISOLATED_TEST_MODE=true. The database is bthwani_wlt_dev and the
serving principal is bthwani_wlt_runtime with restricted read projections
and EXECUTE on the two admitted transactional agreement functions.
Local development data and funding are synthetic; the disposable test
instances use the same database identity contract, never the persistent
development database. This does not admit production or additional write roles.

| Setting | Local preview | Canonical Compose |
| --- | --- | --- |
| BTHWANI_ISOLATED_CONTAINER_MODE | Unset or false | true |
| WLT_DEV_LISTEN_ADDR | 127.0.0.1 with an explicit nonzero port | 0.0.0.0:8080 |
| WLT_DATABASE_URL | PostgreSQL URL on 127.0.0.1 with explicit port | PostgreSQL URL on postgres:5432 |
| WLT_IDENTITY_ORIGIN | Explicit admitted HTTP loopback origin | http://identity:3302 |
| WLT_DSH_ORIGIN | Required admitted HTTP loopback origin | http://dsh:8080 |
| WLT_BROWSER_ORIGINS | Default empty; exact Customer/Merchant/Captain isolated role origins or original Operator http://localhost:13000, comma-separated | Same; explicitly configured only |
| WLT_IDENTITY_GRANT_CA_PEM | Must be empty | Explicit public Identity verifier trust anchor (single PEM certificate); required for direct browser origins including http://localhost:13000 |

The database URL must use the postgres scheme, the exact runtime role and
database, and the query sslmode=disable. This is an isolated network
contract, not production TLS admission. Credentials remain private.
Both Identity and DSH configuration are required. Container browser grants
use only the private HTTPS Identity owner-session route at identity:3343,
with verified DNS identity, explicit trust and TLS 1.2 or newer. The native
loopback fixture retains its HTTP owner route. No ambient proxy, HTTP
fallback or other owner's private credentials are admitted.
When direct browser origins are configured, the existing readiness route also
requires the private grant resolver to return its exact unauthenticated
denial within the same bounded readiness lifetime; no credential is sent.
This proves resolver connectivity and rejection, not user or monetary authority.
Invalid peer or browser origins are rejected before database access. The
browser transport admits only the actual mounted financial route and method.
Preflight carries no credentials; cookie-bearing requests and foreign origins
are rejected. This setting does not issue browser credentials, enable
credentialed CORS, establish a browser session or replace owner authorization. Other localhost and 127.0.0.1 browser origins are rejected; native and server-side owner callers remain originless. Every admitted browser request requires the exact scoped grant; a native bearer is never admitted from a browser origin.

The [environment owner](../../../infra/README.md) owns native Compose,
image provenance and fresh provisioning. Compose publishes WLT only on
Lenovo loopback port 3213. The current definition does not establish an
accepted retained environment or automatic reconciliation workflow.

The serving startup gate in [main.go](cmd/wlt/main.go) and the sandbox
transaction use the single [database admission owner](internal/wallet/runtime_admission.go).
All serving and sandbox transactions open through the same connection
admission boundary. Startup and readiness are read-only; each financial
operation is bound and admitted before any projection, serialization lock
or command is dispatched. Each admission binds the native
`pg_catalog,pg_temp` search path locally before evaluating catalog SQL,
refuses an existing temporary namespace and leaves the pooled session
unchanged. The catalog compares the exact application schema, relation,
routine, column and large-object ACLs, including grantors and recipients,
and checks effective role, database and namespace privileges, memberships,
ownership and owner default grants. Fresh WLT provisioning closes the
default `public` schema to PUBLIC in [00_ledger.sql](../database/schema/00_ledger.sql).
The optional sandbox has its own principal and command inventory.
Read and write transactions check the catalog before dispatch and again
before settlement. Agreement writes also re-admit after the native Store
serialization lock wait using a fresh READ COMMITTED observation. Separate
Identity and DSH authority checks remain
required. This does not establish atomic cross-owner revocation.

Native PostgreSQL 18 definition fingerprints bind required table structures,
constraints and indexes, projections and routine definitions; trigger
identity and effective enforcement, row-security, rewrite and inheritance
paths are checked independently. This is scoped runtime admission, not a
complete provisioning, retained-data migration or financial journey proof.
For an existing database with mismatching permissions, use the
[protected owner transition](../../../infra/README.md#retained-data-interruption-and-recovery)
and SQL-01; do not replay the fresh baseline or weaken the guard to
restore health.

The native `wlt verify-development-db` command uses the identical serving
configuration and runtime catalog admission, exits without binding a listener,
and emits `WLT_DEVELOPMENT_DATABASE_PASS` only on successful verification.
It does not perform financial writes or check live peer connectivity. Use it
with the already admitted runtime principal, never the owner or sandbox role.

Development health rechecks scoped read/write database admission and both
Identity and DSH bounded uncached readiness responses in both modes. It is not session, grant,
ledger or journey readiness. Serving drains active requests on shutdown
within its configured bound. Never restart, replace or migrate a retained
owner outside the authorized lifecycle.

## Database ownership and preparation

Follow [SQL-01](../../../governance/engineering.md#sql-01--safe-one-baseline-per-owner-fresh-bootstrap-protected-upgrades),
the [safety owner](../../../governance/safety.md#sql-finance-and-migration-protection)
and the environment owner's fresh provisioning instructions. The owner
schema source is [database/schema](../database/schema/); the native
disposable integration fixture applies the following baseline in order:

| File | Responsibility |
| --- | --- |
| 00_ledger.sql | Immutable funding intent and journal, exact UTC instant domain and reversal integrity |
| 10_projections.sql | Ledger, balance and history projections |
| 20_permissions.sql | Restricted read projections |
| 30_commercial_agreements.sql | Proposal, decision, review and scoped grants |
| 40_order_wallet_reservations.sql | Allocation, release, availability and reservation-aware reversal |
| 50_captain_cod_coverage.sql | Captain physical COD coverage, atomic hold, pre-collection release, once-only debit and reversal guard |

The baseline requires the bthwani_wlt_owner identity on the isolated
bthwani_wlt_dev database and pre-existing non-owning runtime role.
Keep administrative/owner authority separate from runtime credentials.
PostgreSQL roles are cluster-scoped; proof must include effective privileges
and membership, not merely names. The runtime receives required read
projections and only the explicit proposal/decision functions. No direct
table mutation, reservation/release execution, sandbox execution, role
membership or grant options are admitted. The disposable test uses synthetic
login principals; it is not a persistent provisioning procedure.

For explicitly authorized synthetic refoundation, use the native owner-only
procedure in the [environment runbook](../../../infra/README.md#retained-data-interruption-and-recovery)
and SQL-01. The single ordered baseline above owns fresh initialization;
do not replay it over an existing schema or create migration files merely
because synthetic records exist. Preserve required records, credentials,
applied history where applicable and recovery obligations. Protected
retained upgrades require their separate approved transition; reconcile
uncertain effects at the owner before retry. Historical experimental
migrations remain Git provenance, not an active migration path.

## Explicit synthetic commands

Only a separately authorized synthetic exercise may use the optional
[database/sandbox](../database/sandbox/) SQL and [sandbox CLI](cmd/wlt/sandbox.go).
These are not serving write routes. The CLI requires isolated test mode,
WLT_SANDBOX_DATABASE_URL with the dedicated bthwani_wlt_sandbox role on
loopback, and the admitted WLT_IDENTITY_ORIGIN. Supply the current synthetic
Customer or Captain bearer for the selected command through standard input,
never arguments or logs.

| Command | Scope |
| --- | --- |
| post-sandbox-funding | Reference and positive whole-YER amount; synthetic journal posting |
| verify-sandbox-provider-funding | Same arguments; fixed synthetic provider evidence before posting |
| reverse-sandbox-funding | Original Customer reference; offsetting entry without deleting the original |
| post-sandbox-captain-funding | Reference and positive whole-YER amount; personal Captain funding only |
| reverse-sandbox-captain-funding | Original Captain reference; exact offsetting entry |
| read-sandbox-funding-status | Exact Customer reference, positive whole-YER amount and SYNTHETIC or PROVIDER; historical owner state |
| read-sandbox-captain-funding-status | Same input for the Captain role; no new financial or standing authority |
| record-sandbox-captain-financial-relationship | Actor, expected revision, terms SHA-256, operation ID, decision; authenticated Finance proposal/activation/end or own Captain acceptance/end |
| verify-sandbox-captain-provider-funding | Reference and positive whole-YER amount; requires the original active WLT relationship and unchanged DSH standing |

Provider verification requires explicit admitted loopback
WLT_SANDBOX_PROVIDER_ORIGIN and the synthetic provider funding endpoint.
Successful evidence must match the selected CUSTOMER_BALANCE_FUNDING or
CAPTAIN_BALANCE_FUNDING purpose, exact actor and reference; absent or foreign
purpose is denied even for multi-role actors.

The isolated Captain relationship records immutable PROPOSE, ACCEPT, ACTIVATE,
END_CAPTAIN and END_FINANCE decisions; activation requires a distinct Finance
actor from the proposal, and acceptance requires the exact Captain and current
DSH standing through WLT_DSH_ORIGIN. Funding pins the activation revision before
inquiry. Ending or replacing the relationship, or changing DSH standing, denies
new posting under the old intent; prior journal history remains immutable.
A digest of disposable terms is test evidence, not an approved legal agreement.
No serving activation route, real provider or live financial authority is granted.
Evidence includes exact decimal whole-YER gross and fee amounts;
the fee must be explicit, nonnegative and no greater than the gross in this
isolated model. Unknown, pending, failed, mismatched, redirected, malformed,
oversized or unreachable evidence is rejected. This is not real-provider
admission.

The immutable journal records gross and fee together. Its positive legs
debit net clearing and provider fee expense, and credit the full gross
role-scoped Customer wallet or Captain personal funding liability. Zero-value
legs are omitted. Both roles use one journal and one balance derivation;
Captain personal funding is neither earnings nor admitted cash cover. Direct synthetic funding
explicitly supplies zero fee; a missing provider fee is never treated as zero.
Reversal copies and reverses all original legs without rewriting them.

The sandbox provider inquiry commits the exact immutable intent before querying.
An unconfirmed intent is private and never a balance credit. Direct synthetic
posting claims its own intent atomically and cannot substitute for a provider
intent, even with the same actor/reference/amount. Original journal rows must
match their intent; reversals preserve it.

Funding reports POSTED or REPLAYED; reversal reports REVERSED or REPLAYED.
The status commands use one read-only transaction over the original intent and
journal, without contacting the provider, creating a new intent or posting money.
UNAVAILABLE covers absent or foreign references; UNCONFIRMED means the exact
intent exists without an observed original posting, not provider failure.
POSTED and REVERSED describe durable historical entries, not fresh authority,
spendability or a provider receipt. A changed amount or evidence kind is denied.
An ended Captain relationship does not erase the historical read. No status
permits a new reference to bypass uncertainty. After uncertainty, reconcile
with the original owner and preserve the same
authorized operation identity, actor, beneficiary role, gross and evidenced
fee (original reference, actor and role for reversal). A changed actor,
role, amount or fee is denied. Session validity is rechecked before commit. Verify the durable balance and linked history
through owner reads.

The canonical handler in the disposable fixture mounts the explicit Finance proposal,
Merchant consent/refusal and Finance review commands. WLT compares bounded
Identity and DSH observations around the Store-locked transaction and
rolls back observed scope drift. DSH and WLT commit independently.
A proposal records the observed Store relation; decision commands check
current standing. Approval remains pending activation. The isolated
allocation/release SQL likewise does not establish a confirmed Order,
captured charge or serving financial command.

## Consumer boundary and verification

Consumers use the [public SDK](../clients/README.md), not SQL or an alternate
financial writer. Web and admitted native reads must preserve the current
Identity binding before and after owner readback. Native/physical-device
admission, Web adapter availability and complete application journeys
require separate proof; the presence of SDK operations is insufficient.

Use the existing repository commands from the root:

- node tools/dev/check-go.mjs --quick --module=wlt
- pnpm --dir services/wlt test
- pnpm --dir services/wlt typecheck
- pnpm check:contracts

The native Go quick check does not replace the disposable PostgreSQL owner
stage. [TestWalletOwnerPostgresAndIdentity](cmd/wlt/wallet_integration_test.go)
is the existing real integration entry; the
[standalone owner PostgreSQL integration script](../../../tests/infra/verify-owner-postgres-ci.sh)
owns its fixture lifecycle and restoration assertions. The fixture applies
the baseline, tests core integrity without sandbox, and exercises grants,
Identity/DSH scope, isolated commands, concurrency, replay, conservation
and durable readback. The WLT stage uses the original pinned WireMock
upstream image from the local fixture Dockerfile, copies the admitted
synthetic mappings into its disposable container layer before startup,
and joins the PostgreSQL network-none namespace as UID 1000. CI does not
build the local development provider image. No published ports or host
mounts are admitted. The provider integration test
requires that isolated fixture at `WLT_OWNER_TEST_PROVIDER_ORIGIN=http://127.0.0.1:8080`;
it exercises response deadlines before and after a lost receipt, recovery
of the same reference, and a single balanced credit under concurrent replay.
The isolated provider response must use the same exact uncached JSON profile
as other owner evidence, including a single Cache-Control: no-store header.
A missing, cacheable, duplicated or contradictory policy is unconfirmed
evidence and cannot authorize a funding credit.
The direct owner transport binds headers, body, strict JSON decoding and
success/denial classification to the original HTTP observation budget or
an earlier caller deadline. A late complete document is unconfirmed;
receipt of headers or EOF does not renew authority or the transport budget.
That integration proof is scoped to the tested funding path, not a live payment rail. The same Payment Mock now supplies test-only read-only transfer/payout, exceptional refund receipt outcomes and CSV statement artifacts as described in [infra](../../../infra/README.md#local-external-provider-simulation). These fixture shapes are not a real provider contract; the fixture probe does not establish WLT payout, refund or reconciliation behavior. Prove those operations through the actual owner commands, authority, durable ledger and independent reconciliation in accordance with [finance](../../../governance/finance.md) and [engineering](../../../governance/engineering.md#external-financial-rails-by-environment).
Restoration compares all required owner relations,
checks source preservation and re-proves financial and permission
invariants. Native schema-specific archive restoration does not itself
establish cluster-role or retained-production recovery.

Check the exact source/image/effective configuration against the candidate.
A passing test, health endpoint, isolated restore or HTTP denial alone
does not establish durable environment provisioning, full application
journeys, hosted CI acceptance or production readiness. Route evidence and
remaining work to the applicable financial outcome's existing owner issue
under the [work-management law](../../../governance/engineering.md#autonomous-lean-work-management).
