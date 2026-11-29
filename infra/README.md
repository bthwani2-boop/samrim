# Native development infrastructure

The development checkout and application runtimes live on Surface. Lenovo owns
the Linux Docker Engine. Use the verified native Docker context
`bthwani-lenovo`; no second engine, source mirror, custom launcher or
automatic source-triggered restart is required.

## Runtime model

`compose.yaml` is the sole environment definition. Its default services are
PostgreSQL 18, Identity, DSH and WLT. All six declared services belong to the single bthwani-final Compose project; optional profiles remain opt-in. The database network is internal; the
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
Inject `BTHWANI_BUILD_SHA` from the exact reviewed committed build inputs
and provide private runtime credentials through the owning configuration.
The PostgreSQL administrator password uses the native Compose secret sourced
from `POSTGRES_ADMIN_PASSWORD`; it is not passed as a container environment
variable. Identity/DSH/WLT currently consume limited database credentials
through their existing Go environment contracts. Their secret-file migration
requires a complete owner contract and test transition.

Use the actual committed checkout or an isolated native Git archive of the
exact candidate, not a dirty source directory labelled with its HEAD.
From that source root, using the native client:

```powershell
docker --context bthwani-lenovo compose --env-file infra/.env.example -f infra/compose.yaml config --quiet
docker --context bthwani-lenovo compose --env-file infra/.env.example -f infra/compose.yaml --profile '*' build --check identity dsh wlt payment-mock
```

Supply the verified SHA in the process environment before either command.
Native checks do not build or accept runtime images. Build the reviewed
candidate using the same context and Compose definition; inspect actual
image IDs, source labels, binary Go versions and security scan results.
Do not tag dirty or unrelated source as the candidate.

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

## Existing verification and CI

`tests/infra/test-owner-postgres-output.sh` exercises positive and negative
admission of the native resolved Compose model. The existing
`tests/infra/verify-owner-postgres-ci.sh` selects the PostgreSQL image from
that model and checks isolated native Compose authentication, no host DB
port, password rejection, retained-data survival across recreation and
verified disposal of its own test resources before the owner PostgreSQL
integration stages. Native BuildKit checks and the existing container
security job remain distinct obligations. Do not introduce another
lifecycle engine or bypass a failing gate.

Use the [engineering references](../docs/reference/engineering-references.md)
and [repository placement owner](../REPOSITORY-STRUCTURE.md). Record actual
acceptance and remaining work in private issue #9, not in a second tracker.
The new definitions do not establish owner startup, Web/Android parity,
retained archive restore, full CI or production acceptance.
