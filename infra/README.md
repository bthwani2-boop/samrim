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
| Database server | One upstream PostGIS 3.7 / PostgreSQL 18 candidate, pinned by digest in Compose; persistent runtime admission remains open |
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
the [scoped owner admission procedure](#schema-aware-native-owner-update) for
each stopped owner. Compose dependency conditions order explicit Compose
startup. Verify recovery with the running image, health and owner readback.
The Lenovo Windows sign-in lifecycle must bring Docker Desktop up before any
container recovery can occur.

### Unified database and geographic capability

Human decision 2026-11-29: adopt a single PostgreSQL 18 server with PostGIS
for DSH geographic operations, not separate PostgreSQL and PostGIS servers.
The selected upstream image is
`postgis/postgis:18-3.7-alpine@sha256:326600919729c6f894cd5ca224f6db1f82ed239a34f4c6b8849b5dadfc15347a`.
The official Alpine variant passed an isolated PostgreSQL 18.7 / PostGIS
3.7.0 bootstrap, `template0` extension-installation, locale and geographic
distance smoke check. The exact scan and package reachability disposition
are recorded at issue #9. Compose and the native owner-test image pins use
this same candidate; this is not a claim of deployed PostGIS.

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

The archived branch is read-only provenance. It provided role provisioning,
three migration jobs, first-operator bootstrap, persistent storage and
application reachability. Preserve necessary responsibilities, not the
retired shared-database model, five old one-shot definitions, launchers,
remote source mirror, legacy Port Proxy or scheduled synchronizer. Do not
restore the old stack, introduce a second engine, copy schema histories, or
create a custom lifecycle coordinator to compensate for missing admission.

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

The daily `pnpm dev` entrypoint uses [one local connection integration](../tools/dev/live-development.ps1) to observe native application and Chrome listeners and restore lost SSH and ADB connectivity while running. It does not start application servers, open browser pages, foreground Android activities or replay application launch requests on reconnect. Native workspace commands and platform tools own on-demand execution and Fast Refresh. It observes existing containers and admits one native Tilt scheduler for saved local changes and initial reconciliation of existing configuration-matching services. It does not start unchanged refused images, create missing containers or modify data. A confirmed transport loss of its own scheduler requires native readback before re-admission; a known authorization denial stops recovery. Owner admission and scoped transitions follow the native procedure below; coordinate actual writers before maintenance.

For independent native SSH diagnosis, the same three owner API ports are forwarded in one session:

```powershell
ssh -NT -o BatchMode=yes -o StrictHostKeyChecking=yes -o ExitOnForwardFailure=yes `
    -o ServerAliveInterval=20 -o ServerAliveCountMax=3 `
    -L 127.0.0.1:3211:127.0.0.1:3211 `
    -L 127.0.0.1:3212:127.0.0.1:3212 `
    -L 127.0.0.1:3213:127.0.0.1:3213 bthwani-docker
```

The daily entrypoint reuses a matching verified SSH process, starts one when absent, and retries transient network failures with a delay. Native host-key/authentication or unclassified failures stop automatic SSH retries; resolve the actual cause and start a new development session. KeepAlive detects failures; it does not itself reconnect. A conflicting listener is never stopped or replaced. Docker administration uses `bthwani-lenovo`. Check each forwarded `/health`, actual browser origin and authenticated owner requests. Keep the development command running in the native Windows user session for active recovery. While the machine is suspended, no recovery runs; after resume the running command reconciles connectivity. Closing the command ends active recovery; the next invocation reconciles existing processes. Docker remains independently governed by the native serving lifecycle.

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

The daily command selects one authorized connected device (or the explicit `ANDROID_SERIAL`), retains that selection during reconnect, and reconciles only missing same-port mappings using ADB's `--no-rebind`. Open only the requested installed development client, using the actual app identity and the native Expo Android action ([CLI open endpoint](https://docs.expo.dev/more/expo-cli/#open-endpoint)) or device UI. Inspect the exact selected device and app before interaction; do not replay an uncertain launch or infer a foreground need from a missing Inspector. All Web surfaces use the single Windows user-logon task `BThwani-Chrome-Development`, which runs native Chrome with `--remote-debugging-port=9222`, `--user-data-dir="<LOCALAPPDATA>\BThwani\Chrome-Development"`, `--no-first-run`, `--no-default-browser-check` and the Operator URL from the app manifest. Provision this task once explicitly in Windows Task Scheduler: run interactively as the current Windows user with limited privileges, no execution time limit and `IgnoreNew`. The daily integration observes the exact task and local Chrome listener ownership. If Chrome is required and absent, invoke the existing admitted task with native Task Scheduler. Open only required owned pages in the context admitted by the browser procedure below; do not auto-open every application. The task’s existing initial Operator URL is not evidence that Operator is running. A native Metro status or HTTP 200 without HTML is not Web readiness. Use the exact [direct browser origins](#direct-browser-owner-topology) when exercising direct owner operations; the underlying application listeners remain 8081, 8082, 8083 and 13000. Use one Metro per Expo application for Web and Android; if its running configuration lacks Web support, reconcile the actual owner without interrupting peer work. Use `http://127.0.0.1:9222` for Playwright CLI and Chrome DevTools MCP; never expose CDP on the LAN or use it for personal/production profiles. Preserve the designated development profile and valid authentication state; no account or credentials enter Git. For parallel execution, follow the [owned browser attachment and context procedure](#browser-attachment-exploration-and-evidence); CDP itself is not an authorization boundary. Use distinct synthetic actor/resource ownership for conflicting writes. Keep the USB phone available; do not concurrently control its single foreground. Web and native tool selection and affected-platform acceptance follow the engineering owner. Missing, conflicting or unverified task/endpoint is reported without opening another browser. Transport recovery never foregrounds or reloads applications. Missing or conflicting mappings are not treated as readiness. Authentication sessions remain with Identity and the installed clients; do not clear app data, extend authorization or treat transport health as authenticated journey acceptance. Verify actual device access to Metro `/status` and owner `/health`, routes, reconnect and Fast Refresh. Native Windows reconnect checks belong to the existing Windows test suite.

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

Use PowerShell 7 on Surface and the approved Docker context. Verify the
actual checkout, owner source, local engine and existing consumers before
changing anything. `infra/.env.live` is the sole daily private runtime
configuration. Preserve the existing restricted ACL and credentials.
For explicitly authorized fresh provisioning only, use the blank
`.env.example` shape and generate distinct synthetic credentials. Never
copy credentials from retained environments or commit private files.
Retained data stays separate. The example is deliberately blank.
The administrator secret is sourced from
`POSTGRES_ADMIN_PASSWORD` and mounted by native Compose, not passed as a
container environment value. Go owners currently consume restricted database
credentials through their environment contracts; a secret-file transition
requires owner contract and test changes. Do not expose resolved secret
values through config output or inspect/log dumps.

Before admitting a new image, verify the actual platform, immutable
manifest/config, effective local build inputs, base image and native
HIGH/CRITICAL vulnerability scan using current advisory data. An official
image is not automatically safe; a scan finding is not proof of exploitability.
Evaluate affected packages, vendor fixes, reachability and risk within the
actual isolated runtime. Prefer a compatible maintained official digest;
compare any alternative on the same platform and scan scope. Resolve
material findings under the safety owner; do not silently waive them,
switch database engines, add a customized base image without demonstrated
necessity, or repeatedly replace images on raw counts alone. A scan that
fails to produce a report is NOT_RUN or FAIL, not acceptance.

The pinned PostGIS candidate and any retained previous PostgreSQL image remain
subject to this admission. The live findings, report identity and decisions
are recorded at issue #9 rather than repeated as a stale CVE list here.
Update all active consumers of a changed digest together: Compose, the native
owner integration pin, isolated fixture image-reference admission, and
negative model tests.
Prove owner baselines, extension scope, PostgreSQL authentication, DSH
spatial behavior, native restore and cross-owner denial on the exact image.
Do not loosen the image-reference checks to accept arbitrary tags or claim
an old plain-PostgreSQL proof establishes PostGIS compatibility. Keep any
temporary test/runtime difference explicit and justified until cutover.
For an authorized replacement, prove data compatibility, native isolated
bootstrap and restore before changing the persistent owner. Remove the
superseded image only after verifying rollback/retention needs and absence of
all consumers; preserve named volumes. No global prune or force removal.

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
   Preview and start only PostgreSQL using the native Compose commands below.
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

The official PostgreSQL image supports first-initialization SQL under
`/docker-entrypoint-initdb.d/` only when its data directory is empty.
That mechanism is not a retained-data migration engine. The current
Compose model does not install owner SQL through it. In a remote engine,
bind sources are on the daemon host, not Surface; do not assume a local
repository bind mount works through SSH or restore a source mirror to make
it work. Use the native owner commands/SQL without a parallel schema source.
A bounded one-shot using an existing image and native Compose completion
condition is valid only if its responsibility is necessary and not already
covered, and its authority, failure and cleanup behavior are proven.
No five permanent bootstrap containers or new custom launcher is required.
The complete persistent provisioning and grant transition remains open
until the actual owner procedure and serving proof succeed.

## Daily operation

From Surface, use PowerShell 7 and the one canonical Compose definition:

```powershell
$live = @('--context','bthwani-lenovo','compose','--project-name','bthwani-live',
    '--env-file','infra/.env.live','-f','infra/compose.yaml')
docker @live ps
docker @live logs --tail 100 dsh
```

The daily `pnpm dev` entrypoint maintains connections, observes containers
and admits one native Tilt scheduler. Saving an effective backend or provisioned
Payment Mock build input rebuilds the affected service automatically; application
Fast Refresh remains native. PostgreSQL and Mailpit recover through their existing
native restart policies. Provision missing resources only through the owner
procedure. Optional profiles (`phone`, `payment-test`) remain opt-in. No Git, AI,
graph or CI prerequisite for ordinary local development.

For verified empty, authorized initial provisioning only, resolve all
profiles in memory without printing credentials, verify the live project
and external volume identities, explicitly provision storage, and preview
and start PostgreSQL alone:

```powershell
docker @live --dry-run up -d --no-build --no-deps --pull never postgres
docker @live up -d --no-build --no-deps --pull never --wait postgres
```

These commands do not provision owner databases or TLS. Follow the fresh
owner lifecycle above. Use peer-authenticated PostgreSQL administration as
OS user postgres; SCRAM-SHA-256 protects TCP. Never change storage or replay
a baseline to recover an existing service.

### Schema-aware native owner update

For ordinary saved source changes in the authorized synthetic live project,
use the existing Surface entrypoint:

    pnpm dev

Install the official Windows x86_64 Tilt release admitted by [Tiltfile](Tiltfile)
in the user tool path and verify its official release checksum before running.
The entrypoint owns exactly one Tilt process; never start a separate Tilt
or Compose Watch on this project. The native Tiltfile derives source-built
resources and file dependencies from the canonical Compose build contexts
and their Docker ignore rules. Tilt schedules the existing scoped owner
command serially, with initial reconciliation and source-triggered updates.
It does not run a second Compose lifecycle, load private environment values
into its configuration, prune images, provision Kubernetes or publish ports.
An invalid build or owner admission failure leaves the previous serving
container untouched; independent admitted resources continue.
Owner API healthchecks use native one-second startup probes within the
five-second startup period, retaining the ten-second normal interval and
requiring a successful original health probe. An identical
healthy platform manifest does not cause a replacement. A refused unchanged
image is not restarted. A confirmed transient loss of the owned scheduler
requires fresh native readback; a known denial stops recovery.

Only existing configuration-matching resources are selected at session
admission. The owner command rechecks exact configuration, actual resource
identity and healthy dependencies at the mutation boundaries. Missing or
configuration-diverged resources require explicit owner reconciliation, not
implicit creation. Pause the owned session and coordinate the actual writer
before deliberate schema, storage or configuration transitions. A source
save never authorizes database mutation. Follow SQL-01 and the scoped
procedure below, preserving unaffected resources.

One executor holds the affected owner image/configuration/database transition
and coordinates conflicting writers. Verify the approved context, effective
private configuration (without printing secrets), storage identities, required
healthy dependencies and actual existing container/image. Rebuild only when
effective image inputs changed, and preserve the previous image identity for
authorized recovery. Use the existing original owner admission commands in
temporary one-shot containers, with the same configuration and restricted
serving credentials, no published ports, no dependencies started and automatic
one-shot cleanup. These checks do not perform bootstrap or business writes.

For a source-only reconciliation with the existing configuration unchanged,
use the single scoped source-update command after coordinating and pausing
the shared live-development writer:

    pwsh -NoProfile -File tools/dev/update-owner.ps1 -Service wlt

The command supports identity, dsh, wlt and the already provisioned
payment-mock. Add -Inspect to read existing container, dependency and
platform-manifest admission without mutation. For an update, the command
uses native Compose BuildKit, skips replacement when the current platform
manifest is identical, admits a changed candidate through the existing owner
database verification or isolated Payment Mock smoke, and checks the exact
candidate and existing resource identity before scoped replacement. It
refuses absent resources, configuration drift, conflicting writers and
unhealthy dependencies. It does not automate protected transitions or run a
second watcher.

For a deliberate, separately authorized configuration or storage transition,
apply the owner-specific native procedure to the exact authorized candidate
instead of the source-only command. For WLT, for example, after confirming
authority and the above preconditions:

```powershell
docker @live build wlt
if ($LASTEXITCODE -ne 0) { throw 'WLT build failed; existing container retained' }
$candidate = docker --context bthwani-lenovo image inspect bthwani/wlt:live --format '{{.Id}}'
if ($LASTEXITCODE -ne 0 -or $candidate -cnotmatch '^sha256:[a-f0-9]{64}$') { throw 'Unverified WLT image' }
docker @live run --rm --no-deps --pull never -T wlt verify-development-db
if ($LASTEXITCODE -ne 0) { throw 'WLT database admission failed; no replacement' }
# Confirm the same image/configuration and owner handoff before replacement.
$admitted = docker --context bthwani-lenovo image inspect bthwani/wlt:live --format '{{.Id}}'
if ($LASTEXITCODE -ne 0 -or $admitted -cne $candidate) { throw 'WLT candidate changed' }
docker @live up -d --no-build --no-deps --pull never --wait wlt
if ($LASTEXITCODE -ne 0) { throw 'WLT serving failed; diagnose without retries' }
```

Use `identity verify-development-db` or `dsh -mode verify-development-db` as
the service and arguments in the corresponding native one-shot command; apply
the same image/configuration and writer checks to those owners. When image
inputs did not change, omit the build; use the admitted existing image. A
database admission check is necessary, not complete acceptance of every route:
prove affected schema, grants, contracts and business operations as required
by SQL-01 before replacing an owner. Incompatible storage remains a separate
authorized transition; preserve the existing service until compatibility and
safe recovery are proven. Do not replay a baseline or start an older image
against changed storage without verification. Once the scoped service starts,
verify the actual running image ID, health, owner readback and affected
consumer behavior. If it fails, keep the failure visible and use the original
native recovery procedure; no blind restart. Existing owner containers created
with an earlier restart policy require explicit scoped configuration
reconciliation; do not recreate unrelated healthy services just to change it.

To initialize synthetic Sanaa registration references once in a verified
empty DSH registry, use the existing owner command, only when authorized:

```powershell
docker @live exec -e DSH_BOOTSTRAP_SYNTHETIC_REGISTRATION=true dsh /usr/local/bin/dsh -mode isolated-seed -seed-profile development-registration
```

It refuses existing registration records and advances the public read
revision in the same transaction.

## Selective updates

| Change | Native action |
| --- | --- |
| Effective service or provisioned Payment Mock build inputs | Native Tilt scheduling and guarded Compose/BuildKit update; explicit owner procedure for configuration or protected transitions |
| Container settings only | Reuse the image; verify candidate configuration and owner admission before scoped replacement |
| UI, SDK, tests or docs outside image inputs | No Docker build or restart |
| SQL or grants | Separate owner SQL-01 transition |
| Base image or shared inputs | Rebuild only actual consumers |
| PostgreSQL image | Separate compatibility, security, restore and replacement proof |

Live Development is the only image-build path in the current phase. Use
native Tilt scheduling for ordinary saved local build inputs or the scoped admission above for deliberate transitions; verify actual build inputs and image ID, then the authorized running
container's image/configuration and behavior. A tag mismatch alone neither
proves outdated code nor requires a build. Do not create separate SHA-tagged
images for development or acceptance. Git delivery and CI remain exact-candidate
source checks. Production release construction is a separate future decision.

## Retained data, interruption and recovery

Use [SQL-01 and local lifecycle](../governance/engineering.md#sql-01--safe-one-baseline-per-owner-fresh-bootstrap-protected-upgrades)
and [safety](../governance/safety.md). Fresh baseline changes are tested
against a separate empty owner namespace. For an explicitly authorized,
verified synthetic owner refoundation, stop only the affected incompatible
writers, establish actual owner/data and dependency inventory, preserve or
transfer required retained records, and rehearse native recovery under SQL-01.
For verified replaceable synthetic data use clean bootstrap and regenerate
current suitable owner seed scenarios; do not export or restore old examples
merely to retain them. Recreate only the
affected owner database from pristine template0, with its verified locale,
owner and restricted CONNECT grants; apply its canonical baseline in order
as the non-serving owner in a transaction and apply any dedicated access SQL
required by that owner. Retire obsolete privileges/roles only after proving
absence of consumers and cluster-wide dependencies. Verify complete owner
admission and unaffected database/container identities before resuming the
service. No migration files for disposable synthetic data. Protected
continuity obligations follow the separately authorized SQL-01 transition,
with verified restorable backup and rollback proof. Never replay a baseline
over an existing schema, run a general reset, prune resources, use `down -v`,
or replace credentials or volumes merely to recover startup. No blind retries, shared source-triggered
restart or hidden fallback environment. Use the same canonical owner for
recovery; verify health, grants, persisted data and affected journeys after
interruption. Do not confuse a VHDX or a backup file with a tested restore.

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

Payment Mock has its own native Compose build and Watch rule. When already
provisioned, its effective mapping/Dockerfile changes are ordinary synthetic
source updates; no port, real rail, or owner database is added. Run the existing
disposable provider probe against the resulting exact local fixture before
claiming fixture or financial journey acceptance. For intentional initial
configuration reconciliation or explicit scoped maintenance, preserve the
previous image and use the same native owner procedure:

```powershell
docker @live build payment-mock
node tests/infra/payment-mock/smoke.mjs
# After candidate and configuration verification, scoped replacement only:
docker @live up -d --no-build --no-deps --pull never --wait payment-mock
```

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
in Git Bash with Windows OpenSSH:

```bash
PATH="/c/Windows/System32/OpenSSH:$PATH" DOCKER_CONTEXT=bthwani-lenovo \
  bash tests/infra/test-owner-postgres-output.sh --development-model
```

For the disposable PostgreSQL lifecycle proof, use the full development
Compose mode:

```bash
PATH="/c/Windows/System32/OpenSSH:$PATH" DOCKER_CONTEXT=bthwani-lenovo \
  bash tests/infra/test-owner-postgres-output.sh --development-compose
```

This verifies the resolved model and its isolated PostgreSQL-only projection,
automatic container recovery, refusal of missing storage, authentication,
no host DB port, data survival across recreation, volume retention after
Compose teardown and cleanup by the disposable volume's owner.
For isolated fresh baselines, DSH restore and restricted fixture roles:

```powershell
pwsh -NoProfile -File tests/infra/verify-isolated-postgres.ps1 -DockerContext bthwani-lenovo
```

The disposable Compose proof derives only PostgreSQL from the canonical
model, with unique test network and external volume names; project-name
override alone is not safe. The proofs establish only their own synthetic model, database, isolation
and restore scope, not acceptance of the persistent serving project.
The fresh baseline, restricted ACL, restore and connection matrix use the
same PowerShell proof in both local development and hosted CI. The local
proof also runs the native Cart test; hosted CI executes it once in the
measured owner integration runner. The fresh PostgreSQL fixture has a native
30-minute lifetime (the hosted proof job's execution envelope) and Docker
auto-removal, even if the initiating process is forcibly terminated. Normal
cleanup verifies the exact nonce, identity and isolation and confirms absence;
it never deletes by a shared name prefix or touches retained storage.

Follow the [repository CI operating guide](../README.md) for current
automatic and manual check scopes. A development push validates source
only; it does not run PostgreSQL integration. Use the existing
[CI workflow](../.github/workflows/ci.yml) with manual `backend` or
`full` on the admitted ref to exercise the hosted database proof without
opening a pull request. Full integration also runs on main pushes and
integration pull requests, under the applicable acceptance rules.

The hosted Go job executes the existing fresh baseline, restricted ACL,
restore and connection matrix through
[`verify-isolated-postgres.ps1`](../tests/infra/verify-isolated-postgres.ps1)
and the measured PostgreSQL owner tests and WLT restore through
[`verify-owner-postgres-ci.sh`](../tests/infra/verify-owner-postgres-ci.sh),
using the same pinned PostGIS image. Its exact-candidate coverage artifact
includes owner integration profiles for applicable Sonar analysis; the quick
Go check alone still reports `database_integration=NOT_RUN`. Preserve this
coverage producer unless an evidenced equivalent replaces it. See
[GitHub Actions workflow syntax](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax).

Keep deployment and development image builds, image/source provenance,
HIGH/CRITICAL image vulnerability scans, the standalone WireMock provider
probe and persistent-runtime admission in the authorized local environment,
under [engineering policy](../governance/engineering.md). Do not add those
image-admission jobs, duplicate owner tests or Graphify to CI. Hosted
isolated database integration does not certify local images, authenticated
application journeys or financial-rail activation. Reuse verified unaffected
evidence, run changed and mandatory direct checks, and keep blocked evidence
scoped.

## Acceptance boundary

| Claim | Required actual evidence |
| --- | --- |
| Image matches source | Verified effective local build inputs, platform, actual image ID and source correspondence |
| Container matches image/configuration | Native inspect/readback, effective settings, unchanged unaffected owners |
| Fresh database ready | Exact owner schema/grants, restricted operations and denials, restore proof |
| Serving owner ready | Actual startup, current health and owner-backed behavior |
| Application integration | Real Web/Android API paths, authorization, durable effects and recovery |
| Environment baseline accepted | All applicable environment obligations on the exact candidate |
| Journey or production accepted | Separate capability/operational gates in governance |

Do not infer any claim from a document, scan, build, passing source CI,
healthy container or isolated fixture alone. Record actual acceptance,
remaining work, and evidence in the environment/runtime work owner in the [authorized tracker](../governance/engineering.md#autonomous-lean-work-management), not this guide or a second
tracker. A missing necessary implementation is an open defect, not a reason
to reinstate obsolete components. The goal is a continuously usable
development environment, with service-scoped updates and no unnecessary
intermediaries, not a promise that all product capabilities are complete.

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
