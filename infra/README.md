# Native development infrastructure

The development checkout and application runtimes live on Surface. Lenovo owns
the Linux Docker Engine. Use the verified native Docker context
`bthwani-lenovo`; no second engine, source mirror, custom launcher or
automatic source-triggered restart is required.

## Runtime model

`compose.yaml` is the sole environment definition. Its default services are
PostgreSQL 18, Identity, DSH and WLT. All six declared services belong to the single bthwani Compose project; optional profiles remain opt-in. The database network is internal; the
database has no published host port. The owner HTTP endpoints are bound only
to Lenovo loopback (3201, 3202 and 3203). Cross-host application access still
requires an admitted transport and TLS/firewall proof; an SSH Docker context
is not an application API transport.

Mailpit is an explicit `phone` profile for synthetic phone authentication.
Payment Mock is an explicit `payment-test` profile with its own internal
network, no database access and no published port; the disposable provider
test is separate. No PostGIS, media container or bootstrap service is admitted
without a distinct verified consumer. PostgreSQL and trust volumes are native
project-owned volumes, not historical external volume prerequisites.

## Configuration and build

`.env.example` is the non-secret configuration shape. Blank credentials
are intentional; the previous local `.env` is protected and is not a valid
new-model configuration until a separately verified credential/retention
transition. Never overwrite or print it merely to make Compose start.

The PostgreSQL administrator password uses the native Compose secret sourced
from `POSTGRES_ADMIN_PASSWORD`; it is not passed as a container environment
variable. Identity/DSH/WLT currently consume limited database credentials
through their existing Go environment contracts. Their secret-file migration
requires a complete owner contract and test transition.

## Selective updates

| Change | Native Compose action |
| --- | --- |
| Identity, DSH or WLT build inputs | Build the affected owner image, then reconcile that service. |
| Effective container configuration only | Reuse the verified image and reconcile the affected service with `--no-build`. |
| App UI, SDK, tests or documentation outside effective image and container inputs | Skip Docker updates. Run affected source and contract checks independently. |
| Shared dependency or base image | Check the effective inputs of each consumer and build only the affected images. Verify compatibility with services that reuse their images. |

Compare each image's verified source commit with the desired committed
candidate using `git diff --name-status <image-source> <candidate> -- <service-context>`.
Check the Dockerfile, effective ignore rules, resolved Compose build settings,
platform, build arguments and pinned external inputs at both revisions.
The Go images consume their Dockerfile, ignore rules, Go manifests and
non-test Go sources. DSH also packages its schema SQL. Payment Mock consumes
its Dockerfile, ignore rules and admitted mappings. Verify affected owner
contracts and SQL outside the image separately. Image equivalence does not
establish schema, grant or API compatibility.

For routine changes, leave `BTHWANI_BUILD_SHA` empty. Supply the four
service-specific `BTHWANI_*_BUILD_SHA` values in the effective Compose
environment. Compose interpolates the project before selecting services,
including the disabled Payment Mock profile. Set the changed image's SHA
to the verified committed source used to build it and keep each reusable
image's original SHA. Use the common default only for an explicitly scoped
full-candidate check or build whose full scope is required. A label or
ancestor SHA alone does not establish image inputs. If equivalence or
provenance cannot be proved, build the affected service from the reviewed
candidate. Use its committed checkout or an isolated native Git archive.

For example, for a DSH-only change, use the approved private environment
file for the admitted Lenovo project as `$runtimeEnvFile`. Set the DSH SHA
for the intended image while preserving the other service SHAs. Inspect
the resolved hashes and the existing service state:

```powershell
$compose = @('--context', 'bthwani-lenovo', 'compose', '--project-name', 'bthwani',
             '--env-file', $runtimeEnvFile, '-f', 'infra/compose.yaml')
docker @compose config --hash '*'
docker @compose ps --all postgres identity dsh
```

For changed build inputs, check and build only DSH. `build --print dsh`
can preview the selected Bake targets under `group.default.targets`.
Build only after the native check succeeds.

```powershell
docker @compose build --check dsh
docker @compose build dsh
```

For a container-only change, skip both build commands and keep the current
verified DSH image. Before applying either kind of change, record the
previous admitted image ID and configuration, confirm that PostgreSQL and
Identity are running and healthy, verify the required owner tests and trust,
and confirm specific restart authority. Verify any new image ID, source
labels, binary Go version and image scan before replacing the service.
Preview the container action, then apply it separately:

```powershell
docker @compose --dry-run up -d --no-build --no-deps --pull never dsh
```

```powershell
docker @compose up -d --no-build --no-deps --pull never --wait dsh
```

If more than one service needs replacement, apply each affected service in
dependency order and verify readiness before its dependents. Read back the
changed container's image ID, health and owner behavior. Compare other
containers' IDs and start times with the pre-update inventory, including
PostgreSQL. Keep the prior image and configuration for authorized rollback
and reconcile an unknown outcome before retrying. Use the separate fresh
provisioning path for services that have never been admitted.

## Explicit fresh provisioning

Start only PostgreSQL in a new, specifically authorized empty project.
Provision three distinct owner databases and their restricted runtime roles:
Identity `bthwani_identity_dev` / `bthwani_identity_runtime`,
DSH `bthwani_dsh_dev` / `bthwani_dsh_runtime`,
WLT `bthwani_wlt_test` / `bthwani_wlt_reader`.
WLT remains reader-only until its transactional command admission is proven.
Use the canonical `services/<owner>/database/schema/` files and the native
PostgreSQL owner procedure. The actual fresh owner provisioning and grant
transition remains unaccepted; the server health check is not schema or
permission acceptance. Never start owners by granting admin or DDL rights
to runtime principals. DSH's explicit current owner bootstrap still requires
its owner SQL packaged in the image; no Compose bootstrap service is created.

Before starting Identity and DSH, populate only their project-owned trust
volumes using verified synthetic owner certificates and keys. Identity
requires `server.pem` and `server-key.pem` for its private TLS listener;
DSH requires `identity-ca.pem`. If the Captain/phone paths are admitted,
provide the corresponding private TLS keys/certificates and CA files at
the exact paths in Compose, with restricted access and owner DNS identity.
Mounts remain read-only; do not disable certificate or hostname checks.
No automatic generation or reuse of historical secrets is implied.
The native Compose environment-secret injection into a read-only service
was rejected by the installed client; do not weaken read-only protection.

Only after owner SQL, trust material, effective configuration and permission
proof, use native Compose to start the affected owners. Rebuilding an image
does not authorize a database replay or replacement of a running owner.
Retained data, credentials, media, backups and migrations follow the
[SQL-01 and lifecycle owner](../governance/engineering.md) and
[safety owner](../governance/safety.md). Never use general reset, prune,
`down -v` or baseline replay over retained data.

## Local provider verification

Use the existing Payment Mock probe on Surface with the exact reviewed
image reference already available on Lenovo:

    node tests/infra/payment-mock/smoke.mjs --image bthwani/payment-mock:<verified-source-sha>

The probe uses native curl and Docker exec in a disposable network-none
container. It checks all nine synthetic cases, rejection, connected
timeout and recovery without building images, publishing ports, installing
a host runtime on Lenovo or touching the shared Compose service. The
native fixture tests remain source checks; the Docker probe is local only.
Image vulnerability admission remains a separate local obligation.

## Existing verification and CI

`tests/infra/test-owner-postgres-output.sh` exercises positive and negative
admission of the native resolved Compose model. The existing
`tests/infra/verify-owner-postgres-ci.sh` selects the PostgreSQL image from
that model and checks isolated native Compose authentication, no host DB
port, password rejection, retained-data survival across recreation and
verified disposal of its own test resources before the owner PostgreSQL
integration stages. Native BuildKit checks, exact image provenance, image contents and
HIGH/CRITICAL vulnerability scanning are local image admission obligations,
not GitHub CI or Graphify dependencies. Verify the actual image ID and
retain the native scanner report at the existing owner. Image admission
remains independent of CI source acceptance. Do not introduce another
lifecycle engine or bypass a failing gate. The existing Docker-only owner
database integration and its coverage consumers remain until a verified
local transfer preserves their actual test obligations.

Use the [engineering references](../docs/reference/engineering-references.md)
and [repository placement owner](../REPOSITORY-STRUCTURE.md). Record actual
acceptance and remaining work in private issue #9, not in a second tracker.
The new definitions do not establish owner startup, Web/Android parity,
retained archive restore, full CI or production acceptance.
