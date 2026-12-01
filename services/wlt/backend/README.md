# WLT — isolated Go runtime

WLT is the authoritative read/write financial owner. The
[owner HTTP contract](../contracts/openapi/README.md) defines financial
reads and transactional agreement commands. The existing isolated
read/write handler in [wallet](internal/wallet/agreement_command_http.go)
mounts both; the daily development binary in [cmd/wlt](cmd/wlt/) currently
mounts only reads and development health under its interim reader admission.
This is not the approved final runtime boundary. Follow the
[WLT transition decision](../../../governance/engineering.md#local-development-data-lifecycle)
for the least-privilege read/write runtime and required proof.
Neither the current reader nor the isolated agreement commands activate
agreements, authorize checkout, capture payments, settle balances or
transfer money.

## Runtime configuration and admission

Use the repository Go pin. Both modes require
BTHWANI_ISOLATED_TEST_MODE=true. The database is bthwani_wlt_dev and the
serving principal is bthwani_wlt_runtime with its existing restricted,
read-only grants.
Local development data and funding are synthetic; the disposable test
instances use the same database identity contract, never the persistent
development database. This does not admit production or additional write roles.

| Setting | Local preview | Canonical Compose |
| --- | --- | --- |
| BTHWANI_ISOLATED_CONTAINER_MODE | Unset or false | true |
| WLT_DEV_LISTEN_ADDR | 127.0.0.1 with an explicit nonzero port | 0.0.0.0:8080 |
| WLT_DATABASE_URL | PostgreSQL URL on 127.0.0.1 with explicit port | PostgreSQL URL on postgres:5432 |
| WLT_IDENTITY_ORIGIN | Explicit admitted HTTP loopback origin | http://identity:3302 |
| WLT_DSH_ORIGIN | Admitted HTTP loopback origin for Merchant reads | http://dsh:8080 |

The database URL must use the postgres scheme, the exact runtime role and
database, and the query sslmode=disable. This is an isolated network
contract, not production TLS admission. Credentials remain private.
Absent DSH configuration leaves Merchant agreement reads unavailable.
Invalid peer origins are rejected before database access.

The [environment owner](../../../infra/README.md) owns native Compose,
image provenance and fresh provisioning. Compose publishes WLT only on
Lenovo loopback port 3203. The current definitions do not establish an
accepted retained environment or automatic reconciliation workflow.

The serving startup gate in [main.go](cmd/wlt/main.go) checks the effective
reader principal and owner database/schema, required tables, projections,
functions, journal triggers and reversal constraint. It rejects excessive
database, schema, object and command privileges and role memberships.
It is not a complete fresh-provisioning, schema-content or retained-data
acceptance check. It can admit existing isolated journal rows. Sandbox
functions are optional for serving; required core journal integrity is not.

Development health rechecks the current read-only database admission and, in container mode,
Identity's bounded uncached readiness response. It is not session, grant,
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
| 00_ledger.sql | Immutable Customer funding journal, exact UTC instant domain and reversal integrity |
| 10_projections.sql | Ledger, balance and history projections |
| 20_permissions.sql | Restricted reader access |
| 30_commercial_agreements.sql | Proposal, decision, review and scoped grants |
| 40_order_wallet_reservations.sql | Allocation, release, availability and reservation-aware reversal |

The baseline requires the bthwani_wlt_owner identity on the isolated
bthwani_wlt_dev database. Its grants require pre-existing reader and
command roles. Keep administrative/owner authority separate from runtime
credentials. PostgreSQL roles are cluster-scoped; proof must include their
effective privileges and membership, not merely their names. The command
role receives only the agreement review projection and explicit agreement
proposal/decision functions from the baseline. In a serving environment
the command role must remain dormant (NOLOGIN, NOINHERIT, no database
CONNECT and no role memberships) until separately admitted. The
disposable test deliberately uses synthetic login principals to exercise
commands; it is not a persistent provisioning procedure.

No current guarded retained provisioning or command-role activation
procedure has been accepted. Do not infer one from historical documentation.
Do not replay the fresh baseline over a retained database. Protect applied
history, data, credentials and recovery obligations; reconcile an uncertain
result at the actual owner before retry. Historical experimental migrations
remain provenance in Git, including 6db78a588760e21bab1d895eceab13cb8763590e,
not an active migration path.

## Explicit synthetic commands

Only a separately authorized synthetic exercise may use the optional
[database/sandbox](../database/sandbox/) SQL and [sandbox CLI](cmd/wlt/sandbox.go).
These are not serving write routes. The CLI requires isolated test mode,
WLT_SANDBOX_DATABASE_URL with the dedicated bthwani_wlt_sandbox role on
loopback, and the admitted WLT_IDENTITY_ORIGIN. Supply the synthetic
Customer bearer through standard input, never arguments or logs.

| Command | Scope |
| --- | --- |
| post-sandbox-funding | Reference and positive whole-YER amount; synthetic journal posting |
| verify-sandbox-provider-funding | Same arguments; fixed synthetic provider evidence before posting |
| reverse-sandbox-funding | Original reference; offsetting entry without deleting the original |

Provider verification requires an explicit admitted loopback
WLT_SANDBOX_PROVIDER_ORIGIN and the synthetic provider funding endpoint.
Unknown, pending, failed, mismatched, redirected, malformed, oversized
or unreachable evidence is rejected. This is not real-provider admission.

Funding reports POSTED or REPLAYED; reversal reports REVERSED or REPLAYED.
After uncertainty, reconcile with the original owner and preserve the same
authorized operation identity, actor and amount (original reference and
actor for reversal). A changed actor or amount is denied. Session validity
is rechecked before commit. Verify the durable balance and linked history
through owner reads.

The disposable agreement fixture mounts the explicit Finance proposal,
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
This proves synthetic provider integration, not a live payment rail.
Restoration compares all required owner relations,
checks source preservation and re-proves financial and permission
invariants. Native schema-specific archive restoration does not itself
establish cluster-role or retained-production recovery.

Check the exact source/image/effective configuration against the candidate.
A passing test, health endpoint, isolated restore or HTTP denial alone
does not establish durable environment provisioning, full application
journeys, hosted CI acceptance or production readiness. Record evidence
and remaining WLT work in the existing private owner issue #20.
