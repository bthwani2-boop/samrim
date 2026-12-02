# Native development infrastructure

This is the operator runbook for the BThwani development environment, not a
second architecture, policy, migration engine or acceptance registry.
[Engineering](../governance/engineering.md), [safety](../governance/safety.md)
and the individual service owners govern changes and protected effects.
[Compose](compose.yaml) is the sole executable environment definition;
[.env.example](.env.example) is its non-secret configuration shape.
Actual acceptance and remaining work belong to private issue #9.

## Runtime model

| Responsibility | Canonical owner |
| --- | --- |
| Source, Git, native application runtimes | Surface, `D:\samrim`; Customer, Merchant, Captain and Control Panel |
| Backend containers and persistent storage | Lenovo Linux Docker Engine through `bthwani-lenovo` |
| Runtime composition | One fresh Compose project, `bthwani-dev`; retained `bthwani` data stays separate |
| Database server | One upstream PostGIS 3.7 / PostgreSQL 18 candidate, pinned by digest in Compose; persistent runtime admission remains open |
| Identity / DSH / WLT | Three Go services, separate images and databases |
| Optional synthetic phone delivery | Mailpit, explicit `phone` profile |
| Optional payment-provider verification | WireMock through Payment Mock, explicit `payment-test` profile, isolated network |

There are four default serving containers. The two optional services are
not required for default startup. The database network is internal and has
no published host port. PostgreSQL data and the three trust volumes use
the current project name and have an explicit provisioning lifecycle.
Compose refuses a missing required volume and leaves these volumes in place
when removing containers. The retained `bthwani` volumes are
`bthwani_postgres-data`, `bthwani_identity-trust`, `bthwani_dsh-trust`, and
`bthwani_mailpit-trust`; preserve them. The fresh project uses separate
`bthwani-dev_postgres-data`, `bthwani-dev_identity-trust`,
`bthwani-dev_dsh-trust`, and `bthwani-dev_mailpit-trust` volumes.
Owner containers run non-root, read-only, without Linux capabilities, with no-new-privileges.
All six services use Docker's native `restart: unless-stopped` policy.
On Lenovo, Docker Desktop starts at Windows sign-in. Existing containers
resume when the engine returns unless intentionally stopped; optional profiles
remain opt-in for initial creation. Compose health and dependency conditions
order explicit Compose startup, not daemon-managed restoration. Health and
owner readback establish actual recovery; neither policy nor sign-in alone
proves pre-login startup or complete business readiness.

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

| Path | Current Compose model |
| --- | --- |
| Owner databases | Internal `postgres:5432`, distinct database and role per owner |
| Identity public development HTTP | Lenovo loopback `3201` to container `3302` |
| DSH public development HTTP | Lenovo loopback `3202` to container `8080` |
| WLT development HTTP | Lenovo loopback `3203` to container `8080` |
| DSH to Identity verifier | `https://identity:3343`, trusted certificate and hostname |
| WLT to peers | Current isolated HTTP origin contract: `http://identity:3302` and `http://dsh:8080` |

From Surface, use the existing `bthwani-docker` OpenSSH host to forward the
three loopback API ports in one session. Docker administration continues
through the `bthwani-lenovo` context.

```powershell
ssh -NT -o BatchMode=yes -o StrictHostKeyChecking=yes -o ExitOnForwardFailure=yes `
    -o ServerAliveInterval=20 -o ServerAliveCountMax=3 `
    -L 127.0.0.1:3201:127.0.0.1:3201 `
    -L 127.0.0.1:3202:127.0.0.1:3202 `
    -L 127.0.0.1:3203:127.0.0.1:3203 bthwani-docker
```

Keep the terminal session open while using the APIs. Check `/health` from
Surface on each forwarded port and verify the affected browser origin and
authenticated owner requests. A listening SSH socket only establishes the
local binding. The owner service must also be running on Lenovo. Keep
PostgreSQL and the private verifier on their existing networks. Test
Android access and reconnection from the actual Android runtime.

## Configuration and image admission

Use PowerShell 7 on Surface and the approved Docker context. Verify the
actual checkout, owner source, local engine and existing consumers before
changing anything. `infra/.env` is private local state: create a fresh
`bthwani-dev` configuration from the blank `.env.example`, generate new
credentials, and preserve its restricted ACL. Never copy credentials from a
prior environment or commit the private file. The retained `bthwani` data
volume stays separate. The example contains blank credentials on purpose.
The administrator secret is sourced from
`POSTGRES_ADMIN_PASSWORD` and mounted by native Compose, not passed as a
container environment value. Go owners currently consume restricted database
credentials through their environment contracts; a secret-file transition
requires owner contract and test changes. Do not expose resolved secret
values through config output or inspect/log dumps.

Before admitting a new image, verify the actual platform, immutable
manifest/config, build inputs, source revision, base image and native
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

All local development data is synthetic. The persistent development databases
use the canonical owner names above. Automated tests exercise the same
database identity contracts in separate disposable PostgreSQL instances;
they must never target the persistent development cluster.

The three databases share one PostgreSQL server and no shared business
tables. Native PostgreSQL roles are cluster-wide: grant only the required
database connection, schema usage and owner-specific object privileges,
with separate non-serving ownership. Revoke inappropriate PUBLIC access;
prove no cross-owner access, object ownership, DDL, elevated role membership
or unauthorized writes by a serving role. Do not grant broad privileges
to pass a startup check. WLT runtime remains restricted to owner-approved
read-only grants; command and sandbox principals are separate and dormant
in the default runtime.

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
   WLT grants belong to its schema and exact reader admission. For the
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
5. Admit DSH's image and grants. The existing explicit `bootstrap` mode
   installs its packaged SQL only into an admitted fresh isolated schema;
   choose this native owner path or its canonical SQL application, never both
   against the same namespace. `verify-development-db` checks the dedicated
   role; verify complete baseline and owner behavior separately. Start DSH
   after Identity readiness and prove authorized and rejected calls through
   the actual verifier. `isolated-seed` is an explicit synthetic operation,
   not an implicit startup side effect. See the [DSH guide](../services/dsh/README.md).
6. Admit WLT's image and exact reader role/projections. Start after the
   required peers and verify allowed reads, rejection of unauthorized
   commands and current session/Store authorization. Do not activate
   financial writes or sandbox funding simply to make a journey appear green.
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

## Native commands

Use the approved private **fresh-project** file as `$runtimeEnvFile` (not
the blank example or the retained project's configuration). Supply verified
owner-specific image source SHAs through that file or the effective shell
environment. Compose interpolates the whole model before selecting services,
including the disabled payment profile.

The commands below target the canonical fresh `bthwani-dev` project only.
The explicit project-name flag takes precedence over the file's top-level
`name` and `COMPOSE_PROJECT_NAME`; never substitute `bthwani`, which resolves
to the retained data and trust volumes. See [Compose project naming](https://docs.docker.com/compose/how-tos/project-name/).
Before any change, resolve the model with all profiles for inspection only
(including optional trust volumes), and verify the project and volume names.
Do not print the resolved configuration or credentials. Do not enable the
optional profiles for normal startup.

```powershell
$compose = @('--context', 'bthwani-lenovo', 'compose', '--project-name', 'bthwani-dev',
             '--env-file', $runtimeEnvFile, '-f', 'infra/compose.yaml')
$model = docker @compose --profile '*' config --format json | ConvertFrom-Json
if ($LASTEXITCODE -ne 0) { throw 'Compose configuration failed' }
$expected = @('bthwani-dev_dsh-trust', 'bthwani-dev_identity-trust',
              'bthwani-dev_mailpit-trust', 'bthwani-dev_postgres-data')
$actual = @($model.volumes.PSObject.Properties.Value.name | Sort-Object)
if ($model.name -cne 'bthwani-dev' -or ($actual -join ',') -cne ($expected -join ',')) {
    throw 'Unexpected project or volume identity; stop before mutation'
}
docker @compose config --quiet
docker @compose config --hash '*'
docker @compose ps --all
```

For an already admitted development project, start existing containers directly
from Surface using the private `infra/.env`; no launcher or source mirror is needed.

```powershell
docker --context bthwani-lenovo compose -f infra/compose.yaml --env-file infra/.env start --wait
```

Start applications independently with `pnpm dev` from the repository root.
For updates, reconcile only the affected owner using the native `up` command
below. Existing optional profiles can be started explicitly with
`--profile phone --profile payment-test` before `start`; keep initial creation opt-in.


For the explicitly authorized, verified fresh PostgreSQL startup, after
image admission, project/volume identity verification and configuration
preparation:

```powershell
docker @compose --dry-run up -d --no-build --no-deps --pull never postgres
docker @compose up -d --no-build --no-deps --pull never --wait postgres
```

These commands do not provision three owner databases, privileges or TLS.
Fresh clusters use PostgreSQL peer authentication on the local socket and
SCRAM-SHA-256 on TCP. For authorized local administration, use the matching
operating-system user with `docker @compose exec -T --user postgres postgres psql -X -U postgres`.
Initialization flags apply only to a fresh cluster. The retained cluster's
authentication rules require their own authorized transition and readback.
Complete the lifecycle above before starting owners. For each ready owner,
use the same scoped preview and `up` form with the individual service name,
in order Identity, DSH, WLT. Check dependency readiness independently when
using `--no-deps`; it deliberately prevents implicit peer updates. A missing
local image must be admitted and made available first. A failed or unknown
operation requires actual readback before retry, not a broader restart.

## Selective updates

Do not synchronize backend source on every edit, use a custom watcher,
or make a new commit SHA trigger a full stack rebuild. Docker Compose
reconciles configuration/image changes when invoked; BuildKit reuses
unchanged build layers. Neither rewrites a running Go binary on source edit.

| Change | Native action |
| --- | --- |
| Effective Identity/DSH/WLT build inputs | Build and reconcile only affected owner images |
| Effective container configuration only | Reuse verified image; reconcile affected service with `--no-build` |
| App UI, SDK, tests or documentation outside image inputs | No Docker change; run affected native checks |
| SQL or grants | Owner-specific verified SQL-01 transition; build only if image consumes changed SQL |
| Shared dependency/base image/platform | Determine actual consumers, rebuild only affected images |
| PostgreSQL image | Separate database compatibility, security, restore and scoped replacement |

Compare each image's actual verified source commit to the desired committed
candidate using `git diff --name-status <image-source> <candidate> -- <service-context>`.
Check the Dockerfile, effective ignore rules, resolved build settings,
platform, build arguments and pinned external inputs. Go images consume
Dockerfile, ignore rules, Go manifests and non-test Go sources; DSH also
packages its baseline SQL. Payment Mock consumes its Dockerfile, ignore
rules and admitted mappings. Verify owner contracts and SQL independently.
A source label or ancestor SHA alone is not proof of build equivalence.
Build from the reviewed committed inputs or isolated native Git archive;
do not include concurrent unreviewed edits.

Leave `BTHWANI_BUILD_SHA` empty for routine updates; set each of the four
`BTHWANI_*_BUILD_SHA` references to the actual verified image source. Keep
the old SHA for an equivalent reusable image. Use the common default only
for an explicitly scoped full-candidate check/build when needed.

For a DSH-only change, after the affected owner checks and exact inputs
are established, update only its image reference. Preview the build target
with `docker @compose build --print dsh` if needed. Run:

```powershell
docker @compose build --check dsh
docker @compose build dsh
```

For a security refresh of the official Alpine runtime packages, use the
same pinned base and the native package upgrade in each owner Dockerfile.
Refresh the affected owner builds with `docker @compose build --no-cache`
and the affected service names; ordinary source builds retain BuildKit caching.
The upstream package repositories can advance without changing a base digest.
Verify the installed package versions and scan each resulting image before
admission. Do not pin a vulnerable patch version or treat an old cached
upgrade layer as a fresh security update.

Skip both build commands for configuration-only changes. Verify new image
ID, source label, actual binary Go version and image security admission.
Record previous admitted image/configuration, dependency readiness and
rollback boundary; confirm scoped restart authority. Then:

```powershell
docker @compose --dry-run up -d --no-build --no-deps --pull never dsh
docker @compose up -d --no-build --no-deps --pull never --wait dsh
```

Read back the exact image, effective configuration (without secrets),
health, owner behavior and durable data. Compare unaffected container IDs
and start times, including PostgreSQL. Preserve prior admitted image and
configuration until rollback/retention obligations are resolved. Repeat only
for another genuinely affected service, in dependency order. An authorized
Go preview uses its separately bounded uncommitted-source procedure under
engineering policy, never committed-candidate acceptance.

## Retained data, interruption and recovery

Use [SQL-01 and local lifecycle](../governance/engineering.md#sql-01--safe-one-baseline-per-owner-fresh-bootstrap-protected-upgrades)
and [safety](../governance/safety.md). Fresh baseline changes are tested
against a separate empty owner namespace. Existing retained data requires
a separately authorized, reviewed ordered migration/restore transition,
verified restricted restorable backup, owner readback and rollback proof.
Never replay the baseline into an existing owner schema, run a general
reset, prune resources, use `down -v`, or replace credentials or volumes
merely to recover startup. No blind retries, automatic source-triggered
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
WLT owns all ledger entries and balances. The current provider probe verifies
the HTTP contract, including delayed confirmation and recovery. Proving a
financial operation needs an authorized synthetic Customer and an isolated
WLT ledger. For end-to-end recovery, verify that looking up the same payment
after a lost response and replaying its confirmation produce one funding
operation and one balance increase. Keep concurrent payment scenarios
isolated by reference. Use the provider's official sandbox before activation
under the [financial rail requirements](../governance/engineering.md#external-financial-rails-by-environment).

Reuse WireMock when a new external HTTP contract needs local simulation. Keep
each provider's mappings and test state separate. Add provider scenarios as
their contracts become available.

Use the existing Payment Mock probe from Surface with the exact admitted
image reference already on Lenovo:

```powershell
node tests/infra/payment-mock/smoke.mjs --image bthwani/payment-mock:<verified-source-sha>
```

The probe uses native curl and Docker exec in a disposable network-none
container. It checks nine synthetic cases, rejection, connected timeout
and recovery without building images, publishing ports, installing a host
runtime on Lenovo or touching the shared Compose service. The provider
fixture checks and local image admission remain separate. Hosted owner
integration reuses the same upstream image pin and tracked mappings
through the existing disposable PostgreSQL test stage; it does not build
the local Payment Mock image or admit it for development.

## Local Docker verification and CI

Use the existing native checks, not duplicate validators. Run the
development Compose proof on Surface in Git Bash with Windows OpenSSH:

```bash
PATH="/c/Windows/System32/OpenSSH:$PATH" DOCKER_CONTEXT=bthwani-lenovo \
  bash tests/infra/test-owner-postgres-output.sh --development-compose
```

This verifies the resolved model, automatic container recovery, refusal of missing storage, authentication,
no host DB port, data survival across recreation, volume retention after
Compose teardown and cleanup by the disposable volume's owner.
For isolated fresh baselines, DSH restore and restricted fixture roles:

```powershell
pwsh -NoProfile -File tests/infra/verify-isolated-postgres.ps1 -DockerContext bthwani-lenovo
```

The local proofs establish only their own synthetic model, database,
isolation and restore scope, not acceptance of the persistent serving
project. They are separate from hosted CI evidence.

The current [GitHub CI workflow](../.github/workflows/ci.yml) runs on pushes
to `main` and pull requests targeting `main`. In addition to source,
contract, security and quality checks, its Go job executes the existing
isolated PostgreSQL owner tests and WLT restore proof through
[`verify-owner-postgres-ci.sh`](../tests/infra/verify-owner-postgres-ci.sh)
using the pinned PostGIS image. Its exact-candidate Go coverage artifact
includes owner integration profiles for Sonar; the quick Go check alone
still reports `database_integration=NOT_RUN`. Do not remove that coverage
producer without an evidenced equivalent replacement. See [GitHub Actions
workflow syntax](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax).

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
| Image matches source | Verified immutable build inputs, platform, actual image ID and source provenance |
| Container matches image/configuration | Native inspect/readback, effective settings, unchanged unaffected owners |
| Fresh database ready | Exact owner schema/grants, restricted operations and denials, restore proof |
| Serving owner ready | Actual startup, current health and owner-backed behavior |
| Application integration | Real Web/Android API paths, authorization, durable effects and recovery |
| Environment baseline accepted | All applicable environment obligations on the exact candidate |
| Journey or production accepted | Separate capability/operational gates in governance |

Do not infer any claim from a document, scan, build, passing source CI,
healthy container or isolated fixture alone. Record actual acceptance,
remaining work, and evidence in private issue #9, not this guide or a second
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
