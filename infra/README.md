# Native development infrastructure

This is the operator runbook for the BThwani development environment, not a
second architecture, policy, migration engine or acceptance registry.
[Engineering](../governance/engineering.md), [safety](../governance/safety.md)
and the individual service owners govern changes and protected effects.
[Compose](compose.yaml) is the sole executable environment definition;
[.env.example](.env.example) is its non-secret configuration shape.
Actual acceptance and remaining work belong to the environment/runtime work owner in the [authorized tracker](../governance/engineering.md#autonomous-lean-work-management).

## Runtime model

| Responsibility | Canonical owner |
| --- | --- |
| Source, Git, native application runtimes | Surface, `D:\samrim`; Customer, Merchant, Captain and Control Panel |
| Backend containers and persistent storage | Lenovo Linux Docker Engine through `bthwani-lenovo` |
| Runtime composition | One Compose definition, one daily local-source project `bthwani-live`; disposable tests and retained data stay separate |
| Database server | One upstream PostgreSQL/PostGIS image, pinned by digest in [Compose](compose.yaml) |
| Identity / DSH / WLT | Three Go services, separate images and databases |
| Optional synthetic phone delivery | Mailpit, explicit `phone` profile |
| Optional payment-provider verification | WireMock through Payment Mock, explicit `payment-test` profile, isolated network |

There are four default serving containers. The two optional services are
not required for default startup. The database network is internal and has
no published host port. PostgreSQL data and the three trust volumes use
fixed live resource identities and have an explicit provisioning lifecycle.
Compose refuses a missing required volume and leaves these volumes in place
when removing containers. The retained `bthwani` volumes are
`bthwani_postgres-data`, `bthwani_identity-trust`, `bthwani_dsh-trust`, and
`bthwani_mailpit-trust`; preserve them. The live project uses separate
`bthwani-live_postgres-data`, `bthwani-live_identity-trust`,
`bthwani-live_dsh-trust`, and `bthwani-live_mailpit-trust` volumes.
Owner containers run non-root, read-only, without Linux capabilities, with no-new-privileges.
PostgreSQL, Mailpit and Payment Mock use `restart: unless-stopped`. Docker can
resume their existing containers when its engine returns. Mailpit and Payment
Mock remain opt-in for initial creation. Identity, DSH and WLT use
`restart: "no"` to keep rejected database admission visible and avoid retry
loops. After the engine returns, confirm the dependencies are healthy and use
the [explicit transition procedure](#explicit-schema-configuration-and-protected-transitions) for
each stopped owner. Compose dependency conditions order explicit Compose
startup. Verify recovery with the running image, health and owner readback.
The Lenovo Windows sign-in lifecycle must bring Docker Desktop up before any
container recovery can occur.

### Unified database and geographic capability

Use the single PostgreSQL/PostGIS server defined by [Compose](compose.yaml).
The same image is used for isolated owner-database verification. Image
admission and its actual evidence belong to the engineering/safety owners
and the existing image-security issue #9.

All three owner databases use that same server and persistent database
volume. Install the required `postgis` extension in DSH under an authorized
non-serving administrative owner; do not enable spatial extensions in
Identity or WLT business databases. Create nonspatial owner databases from
pristine `template0` and verify actual extensions in `pg_extension`. The
upstream image normally initializes PostGIS and topology in its default
`POSTGRES_DB` and `template_postgis`; distinguish these administrative/template
objects from the three business databases, keep them inaccessible to serving
roles, and do not clone the spatial template into Identity or WLT. Do not
modify upstream entrypoints or blindly drop extension objects.

DSH owns geographic eligibility, service areas, nearby Store/Captain
queries and geographic indexing; prefer native PostGIS `geography` (SRID
4326), `ST_DWithin` with metre distances and appropriate GiST indexes for
verified spatial queries. DSH stores canonical coordinates in ordinary columns. Pairwise delivery
serviceability and checkout share one [owner SQL query](../services/dsh/backend/internal/customercart/serviceability.go)
using qualified PostGIS `ST_DistanceSphere` with the existing mean-earth
radius of 6371008.8 metres; its unrounded distance governs eligibility and
fee evidence. The primary-key pairwise read does not require a spatial index.
For future spatial searches, prove the necessary index use, coordinate order,
distance units, boundary semantics, authorization and compatibility.
The native isolated proof and hosted regression fixture execute the same
Customer Cart owner integration test.
Do not change pricing, eligibility thresholds or straight-line versus road
routing semantics implicitly. PostGIS is not a road-routing/ETA service.
No extra spatial database, GIS API, custom image or duplicate calculator.

PostGIS extends the official PostgreSQL base and adds dependencies; it is
not a remedy for base-image vulnerabilities. The image admission procedure
below still applies. Similarly, do not restore SeaweedFS or another storage
service without a verified media consumer, retention and access contract.
Preserve historical media/data.

Provisioning, storage, owner database admission and application reachability
use the native procedures below. Preserve retained data, credentials and
protected history under the safety owner.

## Connection boundaries

| Path | Live development |
| --- | --- |
| Identity HTTP (container 3302) | Lenovo loopback 3211 |
| DSH HTTP (container 8080) | Lenovo loopback 3212 |
| WLT HTTP (container 8080) | Lenovo loopback 3213 |
| Mailpit UI (optional) | Lenovo loopback 3236 |

### Direct browser owner topology

The native HTTP forwards above are shared by all local surfaces, but browser
authority is origin-specific. Use the following exact development origins for
the direct owner SDKs; do not substitute generic localhost or a native bearer.
The same Metro process serves its Expo Web and Android consumers.

| Surface / owner | Direct browser origin |
| --- | --- |
| Customer | `http://customer.bthwani.localhost:8081` |
| Merchant | `http://merchant.bthwani.localhost:8082` |
| Captain | `http://captain.bthwani.localhost:8083` |
| Operator (original Passkey relying party) | `http://localhost:13000` |
| Identity | `http://identity.bthwani.localhost:3211` |
| DSH | `http://dsh.bthwani.localhost:3212` |
| WLT | `http://wlt.bthwani.localhost:3213` |

In an explicitly admitted isolated serving configuration, Identity uses
`IDENTITY_BROWSER_SESSION_ORIGIN` for the Identity owner above and derives
its Customer, Merchant and Captain browser session scopes from their exact
origins in `IDENTITY_PHONE_CHALLENGE_BROWSER_ORIGINS`. Operator admission
retains its separately configured original Passkey relying party and origin.
DSH uses its existing `DSH_PUBLIC_CORS_ORIGINS` configuration for admitted
public and private owner routes; WLT uses `WLT_BROWSER_ORIGINS` for its own
exact role- and operation-specific admission. Admit only the necessary
origins for the authorized scope; an origin is not a user, permission or
financial authorization. Retain still-required transitional localhost
consumers only until their owner cutover is proven; never treat those
origins as equivalent to the direct owner origins. Do not add wildcards.

Each owner uses its distinct database and role on internal `postgres:5432`.
DSH verifies Identity at `https://identity:3343` with trusted TLS; WLT retains
the existing isolated native HTTP contracts `http://identity:3302` and
`http://dsh:8080`. WLT browser owner grants are verified only through the
private Identity TLS listener at `https://identity:3343`. Configure the
approved public Identity verifier CA (or explicit certificate trust anchor)
in `WLT_IDENTITY_GRANT_CA_PEM` before admitting direct browser origins (including the original Operator relying-party origin)
through `WLT_BROWSER_ORIGINS`. Never supply a private key or mount another
owner's private trust volume into WLT. Empty trust disables container grant
verification and rejects startup with direct browser origins. Generic Expo
localhost and 127.0.0.1 browser origins are not admitted by WLT; the original
Operator origin above remains the explicit exception. Native and server-side
requests retain their owner contracts; no HTTP fallback is allowed. Do not
publish the database or private verifier.

For authorized configuration changes, verify the exact effective origin sets
and public verifier trust without printing secrets. Read back the running
configuration and test the actual browser preflight, guest/session admission,
role- and operation-bound owner grant, authorized read and write, foreign
origin/role/operation denial and durable owner outcome. A healthy container
or a mounted POST route is not proof of browser admission. Follow the
protected serving transition and writer coordination rules before changing
shared runtime configuration; the blank example remains deny-by-default.

Use Windows OpenSSH on Surface with the existing Windows SSH Agent service
(startup Automatic). The host-specific bthwani-docker entry in the native
user SSH config owns the destination, authorized identity, strict host-key
verification, public-key-only noninteractive authentication, forwarding
failure and keepalive settings. Do not duplicate these options in consumers.
Reuse the existing verified forwarding session. If all three loopback
forwards are absent, start one native session from PowerShell:

```powershell
ssh -NT -L 127.0.0.1:3211:127.0.0.1:3211 -L 127.0.0.1:3212:127.0.0.1:3212 -L 127.0.0.1:3213:127.0.0.1:3213 bthwani-docker
```

OpenSSH detects forwarding failures and lost connections; it does not reconnect
automatically. Resolve the cause before reconnecting. Do not kill or replace
a conflicting listener. Verify forwarded owner health, origins and authorized
requests. Docker administration uses the existing `bthwani-lenovo` context
independently of API forwarding.

### Connected Android development device

For the installed Expo development clients using localhost, check the
[ADB reverse mappings](https://developer.android.com/develop/ui/views/layout/webapps/access-local-server)
on the intended authorized device. Metro runs on Surface: Customer 8081,
Merchant 8082 and Captain 8083. The owner API ports are 3211–3213. Inspect the mappings after device reconnect
and restore only missing required mappings. For example, with one
authorized connected device and verified Merchant Metro on Surface:

```powershell
adb devices
adb reverse --list
adb reverse --no-rebind tcp:8082 tcp:8082
adb reverse --list
```

Select one authorized connected device (or set the explicit `ANDROID_SERIAL`); inspect it after reconnect and restore only missing same-port mappings using ADB's `--no-rebind`. Open only the requested installed development client, using the actual app identity and the native Expo Android action ([CLI open endpoint](https://docs.expo.dev/more/expo-cli/#open-endpoint)) or device UI. Inspect the exact selected device and app before interaction; do not replay an uncertain launch or infer a foreground need from a missing Inspector. All Web surfaces use the single Windows user-logon task `BThwani-Chrome-Development`, which runs native Chrome with `--remote-debugging-port=9222`, `--user-data-dir="<LOCALAPPDATA>\BThwani\Chrome-Development"`, `--no-first-run`, `--no-default-browser-check` and the Operator URL from the app manifest. Provision this task once explicitly in Windows Task Scheduler: run interactively as the current Windows user with limited privileges, no execution time limit and `IgnoreNew`. Verify the exact task and local Chrome listener ownership. If Chrome is required and absent, invoke the existing admitted task with native Task Scheduler. Open only required owned pages in the context admitted by the browser procedure below; do not auto-open every application. The task’s existing initial Operator URL is not evidence that Operator is running. A native Metro status or HTTP 200 without HTML is not Web readiness. Use the exact [direct browser origins](#direct-browser-owner-topology) when exercising direct owner operations; the underlying application listeners remain 8081, 8082, 8083 and 13000. Use one Metro per Expo application for Web and Android; if its running configuration lacks Web support, reconcile the actual owner without interrupting peer work. Use `http://127.0.0.1:9222` for Playwright CLI and Chrome DevTools MCP; never expose CDP on the LAN or use it for personal/production profiles. Preserve the designated development profile and valid authentication state; no account or credentials enter Git. For parallel execution, follow the [owned browser attachment and context procedure](#browser-attachment-exploration-and-evidence); CDP itself is not an authorization boundary. Use distinct synthetic actor/resource ownership for conflicting writes. Keep the USB phone available; do not concurrently control its single foreground. Web and native tool selection and affected-platform acceptance follow the engineering owner. Missing, conflicting or unverified task/endpoint is reported without opening another browser. Transport recovery never foregrounds or reloads applications. Missing or conflicting mappings are not treated as readiness. Authentication sessions remain with Identity and the installed clients; do not clear app data, extend authorization or treat transport health as authenticated journey acceptance. Verify actual device access to Metro `/status` and owner `/health`, routes, reconnect and Fast Refresh. Automatic reconnect and native device behavior require direct affected-platform evidence.

### Browser attachment, exploration and evidence

Use the current admitted development Chrome endpoint and the actual installed
Playwright/Chrome DevTools interfaces, not a presumed endpoint or another
user profile. With Playwright CLI, inspect existing sessions using
`playwright-cli list --all` (or the installed version's native equivalent).
Reuse a valid authorized attachment in the correct profile and owned context;
do not attach, launch or reconnect for each command or executor. An available
browser is not evidence of a usable attachment. Verify the installed CLI
version and its help before using version-specific options. Follow the official
[attachment guide](https://playwright.dev/agent-cli/commands/attach),
[configuration guide](https://playwright.dev/agent-cli/configuration) and
[context isolation](https://playwright.dev/docs/browser-contexts).

When a new attachment is needed, use the verified local CDP endpoint or the
native channel/official extension supported by that version and permitted
by the browser. For direct Playwright CDP attachment to the shared development
browser, verify the installed version supports
[`noDefaults`](https://playwright.dev/docs/api/class-browsertype#browser-type-connect-over-cdp-option-no-defaults)
and use `chromium.connectOverCDP("http://127.0.0.1:9222", { noDefaults: true })`
to avoid Playwright's default overrides of the existing browser context.
Choose the context by purpose:
- **Authenticated live exploration:** verify the existing default context of the
  admitted development profile and open only an owned `context.newPage()`
  within it. This reuses the development session without exporting its storage.
  Never change shared context settings, clear storage, close the default
  context or modify another executor's tabs. If admission or attachment cannot
  be verified, report the live blocker instead of creating a substitute
  context, profile or browser. Keep independent work moving.
- **Isolated automated verification:** use a fresh `browser.newContext()`,
  owned pages and authorized synthetic accounts, data and owner fixtures.
  A separate browser is allowed only for a distinct authorized isolated test.
  Never copy the live session into an isolated context or present isolated
  results as authenticated live acceptance.

Honor Chrome permission prompts; never automate approval, retry a denied
connection or expose CDP externally. Close only your owned pages and disposable
contexts when no longer needed. Keep the shared Chrome process and existing
attachments alive for their consumers; detach only an attachment you own and
only after establishing that no other executor depends on it. Do not use
keepalive, reconnect loops, shared-tab assumptions or a custom browser
allocator to conceal lifecycle defects.

Before a protected interaction, establish the exact application, origin,
context/page, synthetic actor, role and effective authorization without
reading or recording authentication secrets. Public capabilities do not require
authentication. Reuse valid admitted sessions for live exploration, not user
sessions in automated tests. For isolated tests use independent native
contexts and synthetic accounts; native storage-state reuse is permitted only
within the applicable test contract and protected storage outside the checkout.
Identity owns session issuance, renewal, revocation and expiry. Recover through
its native flows rather than a second authentication mechanism. Preserve the
actual role and account/Store isolation and never insert or replay credentials
to bypass authentication. Prove logout, rejection and expiry in owned isolated
contexts when those behaviors are in scope.

For parallel exploration select the owned page explicitly; a different tab
in the same profile does not isolate cookies or backend effects. Foreground
the actual window/tab only when required by the behavior under test. Where
relevant compare the native window state, page visibility, focus, interaction
and owner result. A selected tab or a snapshot is not proof of foreground
interaction. When login, loading, a disabled control or an error blocks a
flow, do not repeat snapshots or clicks without new evidence. Diagnose the
actual context, session, console, network, owner request/response and service
state, then remedy the complete affected foundation at its owner. Continue
available public and independent work while protected capabilities are blocked.
Do not falsify focus or visibility, force an always-on-top browser, weaken
authorization or make applications compensate for browser/OS defects.

Use the native version-supported output configuration to keep disposable
snapshots, traces, screenshots and logs outside authored source where practical.
Retain only necessary attributable evidence in its approved owner location;
redact secrets and private data. Git ignore is not a substitute for authorized
cleanup of proven unnecessary residue, and cleanup must never remove authored
tests, protected evidence, credentials or peer work. See the existing
[engineering acceptance lifecycle](../governance/engineering.md#testability-observability-and-release-proof).

## Configuration and image admission

Use PowerShell 7 on Surface and the approved Docker context. The sole daily
private runtime configuration is infra/.env.live; preserve its restricted
ACL and credentials. The blank infra/.env.example defines the input shape.
For authorized fresh provisioning, generate distinct synthetic credentials.
Compose mounts POSTGRES_ADMIN_PASSWORD as a secret; Go owners use their
restricted environment contracts. Never expose resolved credentials.

Image security, exact source/image proof and protected replacement belong to
[engineering](../governance/engineering.md#exact-candidate-delivery-and-independent-ci)
and [safety](../governance/safety.md). These are not per-save development
gates. The Compose definition alone pins PostgreSQL/PostGIS; the local and
hosted owner proofs resolve that image natively. Image-security findings and
decisions belong to issue #9. Verify PostgreSQL authentication, owner
baselines, extension scope, DSH spatial behavior, restore and cross-owner
denial on a changed image before admission. Preserve rollback resources and
named volumes; no global prune.

## Explicit fresh provisioning

This is the first-install lifecycle, not the routine update procedure.
Start with a specifically authorized isolated empty project. Verify the
actual named volume contents, ownership, existing writers and retained
backups; `Created`, an empty-looking container, or a healthcheck alone does
not prove an empty database. Do not replay a baseline over retained data.

| Owner | Database | Serving principal | Fresh SQL source |
| --- | --- | --- | --- |
| Identity | `bthwani_identity_dev` | `bthwani_identity_runtime` | [Identity baseline](../services/identity/database/schema/) |
| DSH | `bthwani_dsh_dev` | `bthwani_dsh_runtime` | [DSH baseline](../services/dsh/database/schema/) |
| WLT | `bthwani_wlt_dev` | `bthwani_wlt_runtime` | [WLT baseline](../services/wlt/database/schema/) |

Only verified synthetic data is admitted for ordinary local development under the [owner data lifecycle](../governance/engineering.md#local-development-data-lifecycle); resource names do not prove the actual classification of stored records. The persistent development databases
use the canonical owner names above. Automated tests exercise the same
database identity contracts in separate disposable PostgreSQL instances;
they must never target the persistent development cluster.

The three databases share one PostgreSQL server and no shared business
tables. Native PostgreSQL roles are cluster-wide: grant only the required
database connection, schema usage and owner-specific object privileges,
with separate non-serving ownership. Revoke inappropriate PUBLIC access;
prove no cross-owner access, object ownership, DDL, elevated role membership
or unauthorized writes by a serving role. Do not grant broad privileges
to pass a startup check. WLT runtime targets owner-approved read projections and
explicit transactional grants in its native catalog admission. Verify the actual
command contract and durable financial effects before enabling a new capability.
No direct ledger/table
mutation or sandbox execution is admitted. Existing retained grants
must not change without the separately authorized owner transition.

Perform the lifecycle in the following order, with each prerequisite proven
before its consumer starts:

1. Admit the pinned PostgreSQL image, private configuration and selected
   owner image references. For a verified fresh project, explicitly create
   its `<project>_postgres-data` volume with `docker volume create` on the
   approved engine. A retained project uses its verified existing volume.
   From `infra/`, preview and start only PostgreSQL:

   ```powershell
   docker --context bthwani-lenovo compose --env-file .env.live --dry-run up -d --no-build --no-deps --pull never postgres
   docker --context bthwani-lenovo compose --env-file .env.live up -d --no-build --no-deps --pull never --wait postgres
   ```

2. Use the native PostgreSQL owner procedure to create the three databases
   and restricted principals, apply each canonical baseline in its declared
   order under the appropriate non-serving owner, and admit the exact
   grants. Verify schema, constraints, roles, actual allowed operations and
   denials. The test fixture is not the persistent provisioning procedure.
   Identity uses its [dedicated serving ACL](../services/identity/database/access/00_runtime.sql).
   Apply it in one transaction as the database owner after the fresh
   baseline. The isolated proof runs Identity's `verify-development-db`
   command against that ACL. DSH uses its [dedicated serving ACL](../services/dsh/database/access/00_runtime.sql),
   explicitly installed by the owner after the baseline; its native fixture
   proves restore parity before applying those grants to the dedicated target.
   The role remains non-owning, with PostGIS schema USAGE but no CREATE.
   WLT grants belong to its schema and exact scoped read/write admission. For the
   PostGIS cutover, prove the required DSH extension before applying spatial
   baseline objects; prove Identity and WLT have no spatial extension and
   all three serving principals lack extension-installation authority.
3. Explicitly provision the `<project>_identity-trust` and
   `<project>_dsh-trust` volumes for a fresh project. Provision
   `<project>_mailpit-trust` only for the phone profile. Prepare the required
   private trust material for the admitted owner paths. Identity needs
   `server.pem` and `server-key.pem` in its trust volume. DSH needs
   `identity-ca.pem` in its trust volume. Verify the
   private key/certificate pair, CA or explicit trust anchor, DNS identity,
   validity and least-privilege file access. Captain and phone trust files
   are required only for those separately admitted features, at the actual
   paths in Compose and the owning entrypoints. Keep the serving mounts
   read-only. The installed Compose client previously rejected environment
   secret injection into a read-only owner; do not weaken read-only
   protection or bypass a denied operation.
4. Admit Identity's image, role and TLS configuration. Its
   `verify-development-db` mode checks the dedicated database without
   serving. Start Identity and verify health, real session/permission
   behavior and denial using admitted synthetic owner fixtures. Initial
   Operator enrollment belongs to the explicit Identity ceremony and
   human-supervised ticket authorization, not automatic startup or an
   administrator SQL shortcut. See the [Identity guide](../services/identity/README.md).
5. Admit DSH's image and grants. Apply the canonical baseline from the DSH
   owner source as in step 2. The explicit `bootstrap` mode also accepts that
   source for a verified fresh isolated schema when run from the DSH owner
   directory. Use one path per namespace. The daily image excludes the
   baseline from its build context. `verify-development-db` checks the dedicated
   runtime role and the same configured public discovery projections as startup
   and `/health`, without serving or changing storage. A missing projection
   refuses admission even when Customer Cart is disabled. To preflight Customer Cart storage, set
   `DSH_ENABLE_ISOLATED_CUSTOMER_CART=true` for the verification process and
   require `DSH_CUSTOMER_CART_DATABASE_PASS` alongside the general database
   marker. Verify current image provenance and owner behavior separately. Start DSH
   after Identity readiness and prove authorized and rejected calls through
   the actual verifier. `isolated-seed` is an explicit synthetic operation,
   not an implicit startup side effect. See the [DSH guide](../services/dsh/README.md).
6. Admit WLT's image and exact scoped runtime role. Start after the
   required peers and verify allowed reads and admitted agreement commands,
   rejection of unauthorized commands and current session/Store authority.
   Retained permission handoff remains separate; do not activate sandbox
   funding or other financial writes to make a journey appear green.
   See the [WLT guide](../services/wlt/backend/README.md).
7. Prove actual client/API/database readback, authorization, durable state,
   applicable retry, interruption/recovery and Web/Android integration for
   each admitted journey. Record missing features separately; a development
   baseline does not imply feature completeness or production readiness.

Owner SQL is applied explicitly from its canonical baseline. PostgreSQL
entrypoint initialization runs only for an empty data directory, not for
retained-data transitions. Bind sources on a remote Docker Engine are paths
on the engine host. Use native owner commands or an authorized disposable
one-shot with scoped resources and verified cleanup.

## Daily operation

From Surface (`infra/`), use PowerShell 7 and native Docker Compose:

```powershell
# Monitor the three admitted Go services after reconciling their current images:
docker --context bthwani-lenovo compose --env-file .env.live watch --no-up identity dsh wlt

# Status and logs:
docker --context bthwani-lenovo compose --env-file .env.live ps
docker --context bthwani-lenovo compose --env-file .env.live logs -f wlt

# Explicit service rebuild (e.g. after watch interruption):
docker --context bthwani-lenovo compose --env-file .env.live up -d --build --no-deps wlt
```

Run one native watch process for the admitted synthetic backend only. The
`--no-up` option avoids initial construction/startup. Compose prunes dangling images
on rebuild by default. Preserve any specifically required recovery image under
an explicit tag before watching. Verify current source/image correspondence and
rebuild any changed service explicitly after a monitoring interruption before
resuming watch. A successful save can replace the affected container; startup
failure remains visible. Do not assume resuming watch catches missed changes.
OpenSSH, Expo/Metro, Vite, ADB and Chrome have independent lifecycles. Optional
Compose profiles are opt-in. No Git, AI, graph or CI prerequisite for ordinary
local development.

For initial setup, follow [explicit fresh provisioning](#explicit-fresh-provisioning).

### Explicit schema, configuration, and protected transitions

For deliberate schema/configuration transitions, acceptance checks and
protected serving updates, verify the affected owner, authorization, exact
image/configuration, dependencies and storage compatibility before replacement.
Build the affected image explicitly if required. Run the native admission
command first and proceed only after success and confirmation that the same
candidate remains selected. Stop on rejection, preserve protected state and
follow the owner recovery procedure.

```powershell
# WLT (or `identity verify-development-db` / `dsh -mode verify-development-db`):
docker --context bthwani-lenovo compose --env-file .env.live run --rm --no-deps --pull never -T wlt verify-development-db
docker --context bthwani-lenovo compose --env-file .env.live up -d --no-build --no-deps --pull never --wait wlt
```

To initialize synthetic Sanaa registration references once in a verified empty DSH registry, use the existing owner command, only when authorized:

```powershell
docker --context bthwani-lenovo compose --env-file .env.live exec -e DSH_BOOTSTRAP_SYNTHETIC_REGISTRATION=true dsh /usr/local/bin/dsh -mode isolated-seed -seed-profile development-registration
```

It refuses existing registration records and advances the public read revision in the same transaction.

## Selective updates

| Change | Native action |
| --- | --- |
| Go backend source (`services/*/backend`) | Native `docker compose watch` (`action: rebuild`) + BuildKit; explicit `up -d --build --no-deps <service>` after interruption |
| Provisioned Payment Mock build inputs | Explicit scoped Compose/BuildKit update |
| Container settings only | Reuse the image; verify candidate configuration and owner admission before scoped replacement |
| UI, SDK, tests or docs outside image inputs | No Docker build or restart |
| SQL or grants | Separate owner SQL-01 transition |
| Base image or shared inputs | Rebuild only actual consumers |
| PostgreSQL image | Separate compatibility, security, restore and replacement proof |

At acceptance, compare the running platform manifest (`docker inspect`,
`ImageManifestDescriptor.digest`) with the selected image's same-platform
manifest (`docker image inspect --platform linux/amd64`, `Descriptor.digest`
for the current Lenovo platform). Do not equate container image IDs and tag/index
IDs without checking identifier type. Verify actual build inputs, layers,
effective settings and owner behavior separately. Use `docker compose config --hash`
to identify definition drift; inspect effective settings before replacement.
Git delivery, CI and production acceptance remain separate.

## Retained data, interruption and recovery

Follow [SQL-01](../governance/engineering.md#sql-01--safe-one-baseline-per-owner-fresh-bootstrap-protected-upgrades)
and [safety](../governance/safety.md) for data classification, authorization,
retention and recovery. Reuse the explicit fresh owner procedure above only
for a verified disposable owner: pristine template0, canonical schema,
owner-specific grants and synthetic seeds. Retained state requires the
separately authorized transition and tested restore. Stop only affected
incompatible writers; verify unaffected resource identities, owner behavior
and durable readback before resuming. Never replay a baseline over an
existing schema, replace credentials or volumes to fix startup, or run a
global reset or prune.

## Local external provider simulation

WireMock is the shared engine for simulating external HTTP providers in local
development. The first integration is Payment Mock, which already uses the
[official WireMock image](https://wiremock.org/docs/standalone/docker/) pinned
by tag and digest in [its Dockerfile](../tests/infra/payment-mock/Dockerfile).
Payment Mock runs only on the internal `payment-test` network with no published
ports. Identity, DSH, WLT and PostgreSQL run as real services.

Payment Mock models lookup of synthetic Cash-In evidence by reference using
the mappings in [the fixture directory](../tests/infra/payment-mock/mappings).
It also serves synthetic manual transfer/payout and exceptional external
refund evidence at GET /sandbox/v1/evidence/receipts/{reference}, and
independent CSV statement batches at GET /sandbox/v1/evidence/statements/{reference}.
These are test-only artifact delivery routes, not an approved provider API.
Receipt cases cover Merchant and Captain payout, Customer withdrawal/refund,
and pending/failed outcomes. Statement cases cover matching, mismatched and
duplicate entries. No route initiates or authorizes money movement; Finance
approval, manual execution, independent reconciliation and all financial
effects remain with the canonical owners. Real provider formats remain
subject to its approved contract.
WLT owns all ledger entries and balances. The current provider probe verifies
the HTTP contract, including delayed confirmation and recovery. Proving a
financial operation needs an authorized synthetic Customer or eligible Captain
and an isolated WLT ledger. Captain evidence fixtures do not grant posting
authority; the current external-evidence posting path is Customer-only. For end-to-end recovery, verify that looking up the same payment
after a lost response and replaying its confirmation produce one funding
operation and one balance increase. Keep concurrent payment scenarios
isolated by reference. Use the provider's official sandbox before activation
under the [financial rail requirements](../governance/engineering.md#external-financial-rails-by-environment).

Reuse WireMock when a new external HTTP contract needs local simulation. Keep
each provider's mappings and test state separate. Add provider scenarios as
their contracts become available.

Payment Mock uses the same [explicit transition procedure](#explicit-schema-configuration-and-protected-transitions)
as the Go services for an existing configuration-matching container. Build only payment-mock, run its isolated native smoke and admit the exact candidate before replacement.
No port, real rail, or owner database is added.

For separately authorized initial provisioning or configuration changes,
follow the deliberate native transition above, using Payment Mock's original
admission command instead of database verification:

    node tests/infra/payment-mock/smoke.mjs

Require a successful probe and the same exact candidate before replacement. The probe alone does not establish financial journey acceptance.

The probe uses native curl and Docker exec in a disposable network-none
container with native automatic removal and a 600-second lifetime plus a
10-second termination grace, independent of the host process. It checks the
exact image ID and linux/amd64 manifest, ownership and isolation, all local
fixture bytes in one native SHA-256 batch, source stability, 23 synthetic
cases (twelve Cash-In, including separate Captain outcomes and a wrong-purpose
case, eight receipt outcomes and three statement batches), four independent
pending-to-terminal Customer/Captain scenarios, rejection, connected timeout and recovery without building images,
publishing ports, installing a host runtime on Lenovo or touching the
shared Compose service. The provider
fixture checks and local image admission remain separate. Hosted owner
integration reuses the same WireMock release and tracked mappings through
the existing disposable PostgreSQL test stage. The local Dockerfile uses the
official Alpine variant, upgrades its OS packages and installs native curl
for the probe. Hosted integration retains the pinned official Ubuntu
variant of the same release rather than introducing the known-critical
unupdated Alpine image. The runner rejects release drift. Its raw upstream
fixture is isolated test-only, not security-admitted for serving; CI does
not build or admit the local Payment Mock image.

## Local Docker verification and CI

Use the existing native checks, not duplicate validators. To verify just
the resolved live model and rejection cases without creating
runtime resources, use the existing `--development-model` mode on Surface
in Git Bash. The existing local test selects Windows OpenSSH explicitly:

```bash
DOCKER_CONTEXT=bthwani-lenovo \
  bash tests/infra/test-owner-postgres-output.sh --development-model
```

For the disposable PostgreSQL lifecycle proof, use the full development
Compose mode:

```bash
DOCKER_CONTEXT=bthwani-lenovo \
  bash tests/infra/test-owner-postgres-output.sh --development-compose
```

For isolated fresh baselines, DSH restore and restricted fixture roles:

```powershell
pwsh -NoProfile -File tests/infra/verify-isolated-postgres.ps1 -DockerContext bthwani-lenovo
```

The disposable Compose proof uses the canonical PostgreSQL definition with
unique external storage and network identities. It checks refusal without
storage, authentication, automatic recovery, data survival across
recreation, native teardown and owned volume cleanup. The fresh owner proof
checks baselines, ACLs, connection isolation and DSH restore; its native
fixture has a bounded 30-minute lifetime and automatic removal. Neither
touches retained storage.

For the hosted database integration and measured owner coverage, use the
[CI operating guide](../README.md) and the existing workflow's backend or
full scope. The workflow uses the fresh and measured owner runners with the
same Compose-pinned image; a development push does not run that integration.
Keep local image admission and persistent runtime evidence independent.
See [engineering acceptance](../governance/engineering.md#testability-observability-and-release-proof)
for the evidence requirements and record remaining work at the existing
environment issue #32.

See the [engineering reference catalog](../docs/reference/engineering-references.md)
and [repository placement owner](../REPOSITORY-STRUCTURE.md). Applicable
native documentation: [PostgreSQL 18 privileges](https://www.postgresql.org/docs/18/ddl-priv.html),
[official PostgreSQL image](https://github.com/docker-library/docs/blob/master/postgres/README.md),
[upstream PostGIS image](https://github.com/postgis/docker-postgis),
[PostgreSQL 18 extension installation](https://www.postgresql.org/docs/18/sql-createextension.html),
[PostgreSQL 18 template databases](https://www.postgresql.org/docs/18/manage-ag-templatedbs.html),
[PostGIS ST_DWithin](https://postgis.net/docs/ST_DWithin.html),
[Compose startup order](https://docs.docker.com/compose/how-tos/startup-order/),
[Compose up](https://docs.docker.com/reference/cli/docker/compose/up/), and
[remote bind-mount constraints](https://docs.docker.com/engine/storage/bind-mounts/).
