#!/usr/bin/env bash
# Disposable owner-backed PostgreSQL acceptance on an isolated CI runner only.
# No host ports, Docker networks, named volumes, retained schemas or real accounts.
# Sourcing defines the same native gates without initiating Docker, SQL or Go.
# The discovery stage runs every native top-level test in the discovery and ownerbootstrap packages. The
# reviewed inventory is reconciled with an independent unfiltered Go listing
# by the existing CI gate, and the runtime requires every name to pass.
readonly discovery_pattern='^Test'
# Both gates admit the reviewed ASCII subset of native Go test identifiers.
readonly owner_test_name_pattern='^Test([A-Z0-9_][A-Za-z0-9_]*)?$'
readonly discovery_expected='TestCityDirectoryRejectsOutOfContractQueriesBeforeOwnerRead,TestDiscoveryHealthFailsClosedWithoutOwner,TestDiscoveryOwnerSchemaAdmission,TestDiscoveryQueriesRejectTemporaryRelationsOnPooledConnection,TestDiscoveryReadRejectsRepresentationMetadata,TestOwnerBackedActiveCityDirectory,TestOwnerBackedConcurrentReadsAndSafeFailures,TestOwnerBackedDedicatedRuntimeHealth,TestOwnerBackedDiscoveryDemoSeed,TestOwnerBackedDiscoveryHealthRequiresInitializedSchema,TestOwnerBackedMarketplaceVisibility,TestOwnerBackedOfferEstimate,TestOwnerBackedOfferSearch,TestOwnerBackedOfferVisibilityAndCursorRecovery,TestOwnerBackedPublicStoreOperationalStatus,TestOwnerBackedPublicVerticalDirectory,TestOwnerBackedStoreSearch,TestOwnerBackedUnpublishedStoreRejectsOfferContinuation,TestOwnerBackedVerticalFilter,TestPublicBrowserPreflightEnvelope,TestPublicCursorCanonicalAdmission,TestPublicCursorOwnerHTTP,TestPublicCursorParameterAdmission,TestPublicDirectorySearchAdmission,TestPublicListingSingleAdmission,TestPublicSearchScopeAndCompatibility'
readonly ownerbootstrap_expected='TestFreshBaselineDeniedWithoutIsolatedOwnerOrCanonicalDirectory,TestFreshBaselineRejectsModifiedSourceBeforeDatabase,TestOwnerBackedCaptainStandingFreshBaseline,TestOwnerBackedPersistentSyntheticRegistrationSeed,TestOwnerBackedSyntheticImportDeniesAlternateDatabase,TestOwnerBootstrapFreshInstallsRealDSHAndRefusesReapply,TestOwnerBootstrapFreshRollsBackIncompleteSchema,TestRegressionFixtureDatabaseAdmission'



# Reconcile the reviewed set with the complete native test listing.
# Accept the optional go test package summary, not arbitrary output.
accept_owner_inventory() {
  LC_ALL=C awk -v expected="$1" -v test_name="$owner_test_name_pattern" '
    function reject(reason) {
      print "OWNER_TEST_INVENTORY: " reason > "/dev/stderr"
      bad=1
    }
    BEGIN {
      total=split(expected,names,",")
      if (total<1) reject("empty reviewed inventory")
      for (i=1; i<=total; i++) {
        if (names[i] !~ test_name) {
          reject("invalid reviewed test name")
          continue
        }
        if (names[i] in wanted) reject("duplicate reviewed test: " names[i])
        wanted[names[i]]=1
      }
    }
    {sub(/\r$/, "")}
    $0 ~ test_name {
      if (summary) reject("test after package summary: " $0)
      if (!($0 in wanted)) reject("unexpected native test: " $0)
      if ($0 in seen) reject("duplicate native test: " $0)
      seen[$0]=1
      next
    }
    /^ok[[:space:]]+[^[:space:]]+[[:space:]]+([0-9]+(\.[0-9]+)?s|\(cached\))$/ {
      if (summary) reject("duplicate package summary")
      summary=1
      next
    }
    {reject("invalid native listing line " NR)}
    END {
      for (name in wanted) if (!(name in seen)) reject("missing native test: " name)
      exit bad ? 1 : 0
    }'
}

# Each disposable stage receives only the native executables and owner
# baselines it actually consumes. Package directories preserve Go test cwd.
stage_workspace() {
  local kind="$1" path source
  local -a paths
  case "$kind" in
    identity)
      paths=(bin/identity-session.test services/identity/database/schema
        services/identity/backend/internal/session)
      ;;
    discovery)
      paths=(bin/dsh bin/dsh-discovery.test bin/dsh-ownerbootstrap.test bin/dsh-customercart.test
        bin/dsh-employees.test bin/dsh-employee-mount.test
        bin/dsh-dispatch.test bin/dsh-fulfillment.test bin/dsh-storecaptain.test
        services/dsh/database/schema services/dsh/database/access
        services/dsh/backend/internal/discovery services/dsh/backend/internal/ownerbootstrap services/dsh/backend/internal/employees
        services/dsh/backend/internal/dispatch services/dsh/backend/internal/fulfillment services/dsh/backend/internal/storecaptain
        services/dsh/backend/cmd/dsh)
      ;;
    orderability)
      paths=(bin/identity bin/dsh-stores.test bin/dsh-policies.test bin/dsh-catalog.test bin/dsh-customercart.test
        services/identity/database/schema services/dsh/database/schema
        services/dsh/backend/internal/stores services/dsh/backend/internal/policies services/dsh/backend/internal/catalog services/dsh/backend/internal/customercart)
      ;;
    captain)
      paths=(bin/identity bin/dsh bin/identity-session.test bin/dsh-captainstanding.test
        services/identity/database/schema services/dsh/database/schema
        services/identity/backend/internal/session services/dsh/backend/internal/captainstanding)
      ;;
    merchant)
      paths=(bin/dsh-stores.test bin/dsh-catalog.test services/dsh/database/schema
        services/dsh/backend/internal/stores services/dsh/backend/internal/catalog)
      ;;
    wallet)
      paths=(bin/identity bin/dsh bin/wlt-wallet.test
        services/identity/database/schema services/dsh/database/schema
        services/wlt/database/schema services/wlt/database/sandbox)
      ;;
    *) echo "Unknown disposable workspace: $kind" >&2; return 1 ;;
  esac
  for path in "${paths[@]}"; do
    case "$path" in
      bin/*) source="$scratch/${path#bin/}" ;;
      services/*/database/*) source="$path" ;;
      services/*/backend/*)
        docker exec "$current" mkdir -p "/agent02/$path" || return 1
        continue
        ;;
      *) return 1 ;;
    esac
    docker exec "$current" mkdir -p "/agent02/${path%/*}" || return 1
    docker cp "$source" "$current:/agent02/$path" || return 1
  done
}

# Every disposable application/restore database is created with a closed ACL.
# Only its owner and explicitly named consumers may connect; never PUBLIC.
create_fixture_database() {
  local database="$1" owner="$2" role names="" allowed="" observed
  shift 2
  [[ "$database" =~ ^[a-z][a-z0-9_]{0,62}$ &&
     "$owner" =~ ^[a-z][a-z0-9_]{0,62}$ && "$owner" != public ]] || return 1
  local -A seen=()
  seen["$owner"]=1
  for role in "$@"; do
    [[ "$role" =~ ^[a-z][a-z0-9_]{0,62}$ && "$role" != public ]] || return 1
    [[ -z "${seen[$role]+present}" ]] || return 1
    seen["$role"]=1
    names+="${names:+,}$role"
    allowed+="${allowed:+,}'$role'"
  done
  docker exec "$current" psql -X -q -v ON_ERROR_STOP=1 -U postgres -d postgres \
    -c "CREATE DATABASE $database OWNER $owner TEMPLATE template0;" || return 1
  docker exec "$current" psql -X -q -v ON_ERROR_STOP=1 -U postgres -d postgres \
    -c "REVOKE ALL ON DATABASE $database FROM PUBLIC;" || return 1
  if [[ -n "$names" ]]; then
    docker exec "$current" psql -X -q -v ON_ERROR_STOP=1 -U postgres -d postgres \
      -c "GRANT CONNECT ON DATABASE $database TO $names;" || return 1
  fi
  observed="$(docker exec "$current" psql -X -qAt -v ON_ERROR_STOP=1 -U postgres -d postgres \
    -c "SELECT d.datdba='$owner'::regrole
      AND d.datacl IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM aclexplode(d.datacl) a
        WHERE a.grantee<>d.datdba AND NOT (
          a.grantee IN (SELECT oid FROM pg_roles WHERE rolname::text=ANY(ARRAY[$allowed]::text[]))
          AND a.grantor=d.datdba AND a.privilege_type='CONNECT' AND NOT a.is_grantable))
      AND (SELECT count(*) FROM aclexplode(d.datacl) a WHERE a.grantee<>d.datdba)=$#
      FROM pg_database d WHERE d.datname='$database';")" || return 1
  [[ "$observed" == t ]] || { echo "Disposable database ACL differs: $database" >&2; return 1; }
}

# A successful query is not authentication proof. Require positive and
# wrong-password outcomes over both the final TCP listener and Unix socket.
assert_fixture_scram() {
  local role="$1" db="$2" transport observed denied
  local -a endpoint
  for transport in tcp socket; do
    endpoint=()
    if [[ "$transport" == tcp ]]; then endpoint=(-h 127.0.0.1); fi
    observed="$(docker exec "$current" psql -X -w -qAt "${endpoint[@]}" -U "$role" -d "$db" \
      -v ON_ERROR_STOP=1 -c 'SELECT 1')" || return 1
    [[ "$observed" == 1 ]] || return 1
    if denied="$(docker exec -e LC_ALL=C -e PGPASSWORD=incorrect-disposable-proof "$current" \
      psql -X -w -qAt "${endpoint[@]}" -U "$role" -d "$db" -v ON_ERROR_STOP=1 -c 'SELECT 1' 2>&1)"; then
      echo "Wrong fixture password admitted: $role / $transport" >&2
      return 1
    fi
    [[ "$denied" == *"password authentication failed"* ]] || return 1
  done
}

start_stage() {
  local name="$1" role="$2" db="$3" kind="$4"
  [[ -z "$current" ]] || { echo "Previous disposable DB still active" >&2; exit 1; }
  # Fresh entropy for each stage, never a checked-in or retained credential.
  ci_password="$(od -An -N32 -tx1 /dev/urandom | tr -d '[:space:]')"
  [[ "$ci_password" =~ ^[a-f0-9]{64}$ ]] || { echo "Missing secure CI entropy" >&2; exit 2; }
  current="$(POSTGRES_PASSWORD="$ci_password" PGPASSWORD="$ci_password" \
    docker create --name "$name" --network none \
    --tmpfs /var/lib/postgresql:rw,size=536870912 \
    --label "com.bthwani.ci-run=$GITHUB_RUN_ID" \
    --env 'POSTGRES_INITDB_ARGS=--auth-local=scram-sha-256 --auth-host=scram-sha-256' \
    --env POSTGRES_HOST_AUTH_METHOD=scram-sha-256 --env POSTGRES_PASSWORD --env PGPASSWORD \
    --env POSTGRES_USER=postgres --env POSTGRES_DB=postgres "$image")"
  [[ "$current" =~ ^[a-f0-9]{64}$ ]] || exit 1
  docker start "$current" >/dev/null
  [[ "$(docker inspect --format '{{.HostConfig.NetworkMode}}' "$current")" == "none" ]] || exit 1
  [[ "$(docker inspect --format '{{len .HostConfig.PortBindings}}' "$current")" == "0" ]] || exit 1
  if docker inspect --format '{{json .Mounts}}' "$current" | grep -q '"Type":"volume"'; then
    echo "Refusing persistent or anonymous Docker volume" >&2
    exit 1
  fi
  local ready=no
  for attempt in $(seq 1 45); do
    if [[ "$(docker exec "$current" psql -X -qAt -h 127.0.0.1 -U postgres -d postgres -v ON_ERROR_STOP=1 -c "SELECT extversion FROM pg_extension WHERE extname='postgis'" 2>/dev/null || true)" =~ ^3[.]7[.] ]]; then
      ready=yes; break
    fi
    sleep 1
  done
  [[ "$ready" == yes ]] || { echo "Disposable PostgreSQL not ready" >&2; exit 1; }
  [[ "$(docker exec "$current" psql -X -w -qAt -U postgres -d postgres -v ON_ERROR_STOP=1 \
    -c "SELECT count(*)>0 AND bool_and(error IS NULL AND COALESCE(auth_method='scram-sha-256',false)) AND current_setting('password_encryption')='scram-sha-256' FROM pg_hba_file_rules;")" == t ]] || {
    echo 'Disposable PostgreSQL SCRAM configuration not established' >&2; exit 1;
  }
  assert_fixture_scram postgres postgres || exit 1
  docker exec "$current" psql -X -q -v ON_ERROR_STOP=1 -U postgres -d postgres \
    -c "CREATE ROLE $role LOGIN NOINHERIT PASSWORD '$ci_password';"
  create_fixture_database "$db" "$role" || exit 1
  # The image's temporary init server accepts local Unix sockets before the
  # final TCP listener is ready. Prove the *target database and test role* over
  # the same loopback protocol that real owner binaries use; pg_isready alone
  # can report a bootstrap process that is about to restart.
  local tcp_ready=no
  for attempt in $(seq 1 45); do
    if [[ "$(docker exec -e PGPASSWORD="$ci_password" "$current" psql -X -A -t \
      -h 127.0.0.1 -p 5432 -U "$role" -d "$db" -v ON_ERROR_STOP=1 \
      -c 'SELECT 1' 2>/dev/null || true)" == "1" ]]; then
      tcp_ready=yes
      break
    fi
    sleep 1
  done
  [[ "$tcp_ready" == yes ]] || { echo "Final disposable PostgreSQL TCP database not ready" >&2; exit 1; }
  assert_fixture_scram "$role" "$db" || exit 1
  echo "ISOLATED_STAGE_SCRAM_PASS name=$name tcp=yes socket=yes wrong_password_denied=yes"
  stage_workspace "$kind" || exit 1
  echo "ISOLATED_STAGE_READY name=$name database=$db network=none volumes=none"
}
# Joined owner tests must communicate over actual HTTP, never a shared database
# principal. Both databases are owned independently within this isolated stage.
provision_joined_identity() {
  local dsh_database="$1" dsh_role="$2" denied pair
  docker exec "$current" psql -X -q -v ON_ERROR_STOP=1 -U postgres -d postgres \
    -c "CREATE ROLE bthwani_identity_joined_owner LOGIN NOINHERIT PASSWORD '$ci_password';"
  create_fixture_database bthwani_identity_joined_test bthwani_identity_joined_owner || exit 1
  for pair in "$dsh_role:bthwani_identity_joined_test" "bthwani_identity_joined_owner:$dsh_database"; do
    if denied="$(docker exec -e LC_ALL=C "$current" psql -X -h 127.0.0.1 -qAt -v ON_ERROR_STOP=1 -U "${pair%%:*}" -d "${pair#*:}" -c 'SELECT 1' 2>&1)"; then
      echo 'Cross-owner fixture connection unexpectedly succeeded' >&2
      exit 1
    fi
    [[ "$denied" == *"permission denied for database"* ]] || { echo 'Cross-owner fixture denial not established' >&2; exit 1; }
  done
  for pair in "$dsh_role:$dsh_database" "bthwani_identity_joined_owner:bthwani_identity_joined_test"; do
    [[ "$(docker exec "$current" psql -X -h 127.0.0.1 -qAt -v ON_ERROR_STOP=1 -U "${pair%%:*}" -d "${pair#*:}" -c 'SELECT 1')" == '1' ]] || exit 1
  done
  echo 'JOINED_OWNER_FIXTURE_CONNECTIONS_PASS own=2 cross_denied=2'
}

# Explicit removal has one lifecycle owner. Docker's automatic removal may
# still be in progress when stop returns; never race it with another remover.
remove_owned_container() {
  local id="$1" present ownership
  [[ "$id" =~ ^[a-f0-9]{64}$ && "${GITHUB_RUN_ID:-}" =~ ^[0-9]+$ ]] || return 1
  present="$(docker ps -aq --no-trunc --filter "id=$id")" || return 1
  [[ -n "$present" ]] || return 0
  [[ "$present" == "$id" ]] || return 1
  ownership="$(docker inspect --format '{{.Id}} {{index .Config.Labels "com.bthwani.ci-run"}}' "$id")" || return 1
  [[ "$ownership" == "$id $GITHUB_RUN_ID" ]] || return 1
  docker rm -f "$id" >/dev/null || return 1
  present="$(docker ps -aq --no-trunc --filter "id=$id")" || return 1
  [[ -z "$present" ]]
}

finish_stage() {
  [[ -n "$current" && -z "$provider" ]] || exit 1
  remove_owned_container "$current" || exit 1
  current=""
  ci_password=""
}

# Select the isolated hosted fixture for the same WireMock release.
payment_provider_ci_image() {
  local base="$1" release ci_base
  [[ "$base" =~ ^wiremock/wiremock:([0-9]+\.[0-9]+\.[0-9]+-[0-9]+)-alpine@sha256:[a-f0-9]{64}$ ]] || return 1
  release="${BASH_REMATCH[1]}"
  ci_base="wiremock/wiremock:3.13.2-3@sha256:d737d2de3664a7e1bf96f73a7bd48a0d47d61988f7ca88a6e51ea44b8c1f687d"
  [[ "$ci_base" == "wiremock/wiremock:$release@"* ]] || return 1
  printf '%s\n' "${ci_base%%:*}@${ci_base#*@}"
}

# CI retains the native upstream Ubuntu test fixture; the local image uses
# the same WireMock release on security-updated Alpine. Do not introduce the
# known-critical raw Alpine image into CI or build a development image there.
start_wlt_provider() {
  local fixture=tests/infra/payment-mock
  local revision base image_ref image_id namespace name dirty ignored tracked entry mapping ready=no
  [[ -n "$current" && -z "$provider" ]] || exit 1
  [[ "$(docker inspect --format '{{.HostConfig.NetworkMode}}' "$current")" == none ]] || exit 1
  namespace="$(docker inspect --format '{{.Id}}' "$current")"
  revision="$(git rev-parse --verify HEAD)"
  [[ "$revision" =~ ^[a-f0-9]{40}$ ]] || exit 1
  dirty="$(git status --porcelain --untracked-files=all -- "$fixture")"
  ignored="$(git ls-files --others --ignored --exclude-standard -- "$fixture/mappings")"
  [[ -z "$dirty" && -z "$ignored" && -d "$fixture/mappings" && ! -L "$fixture/mappings" ]] || exit 1
  base="$(awk '$1 == "FROM" { print $2 }' "$fixture/Dockerfile")"
  image_ref="$(payment_provider_ci_image "$base")" || exit 1
  tracked="$(git ls-files --stage -- "$fixture/mappings")"
  [[ -n "$tracked" ]] || exit 1
  while IFS=$'\t' read -r entry mapping; do
    [[ "$entry" =~ ^100644\ [a-f0-9]{40}\ 0$ ]] || exit 1
    [[ "$mapping" =~ ^tests/infra/payment-mock/mappings/(cash-in|receipt|statement)-[a-z0-9-]+\.json$ ]] || exit 1
    [[ -f "$mapping" && ! -L "$mapping" ]] || exit 1
  done <<< "$tracked"

  docker pull "$image_ref" >/dev/null
  image_id="$(docker image inspect --format '{{.Id}}' "$image_ref")"
  [[ "$image_id" =~ ^sha256:[a-f0-9]{64}$ ]] || exit 1
  name="bthwani-ci-wlt-provider-$GITHUB_RUN_ID"
  [[ -z "$(docker ps -aq --filter "name=^/$name$")" ]] || exit 1
  # Copy the admitted synthetic fixtures into the disposable container layer
  # before startup. No build, host mount, published port or external network.
  provider="$(docker create --pull never --name "$name" --network "container:$namespace" \
    --user 1000:1000 --cap-drop ALL --security-opt no-new-privileges \
    --label "com.bthwani.ci-run=$GITHUB_RUN_ID" \
    --label "com.bthwani.fixture-source-sha=$revision" "$image_id")"
  [[ "$provider" =~ ^[a-f0-9]{64}$ ]] || exit 1
  [[ "$(docker inspect --format '{{.Image}}' "$provider")" == "$image_id" ]] || exit 1
  [[ "$(docker inspect --format '{{.HostConfig.NetworkMode}}' "$provider")" == "container:$namespace" ]] || exit 1
  [[ "$(docker inspect --format '{{len .HostConfig.PortBindings}}' "$provider")" == 0 ]] || exit 1
  [[ "$(docker inspect --format '{{len .Mounts}}' "$provider")" == 0 ]] || exit 1
  [[ "$(docker inspect --format '{{.Config.User}}' "$provider")" == 1000:1000 ]] || exit 1
  docker cp "$fixture/mappings/." "$provider:/home/wiremock/mappings"
  dirty="$(git status --porcelain --untracked-files=all -- "$fixture")"
  [[ -z "$dirty" && "$(git rev-parse --verify HEAD)" == "$revision" ]] || exit 1
  docker start "$provider" >/dev/null
  [[ "$(docker exec "$provider" id -u)" == 1000 ]] || exit 1
  for attempt in $(seq 1 40); do
    if docker exec "$provider" curl --disable --noproxy '*' --fail --silent --max-time 2 \
      http://127.0.0.1:8080/sandbox/v1/funding/cash-in-accepted-01 >/dev/null 2>&1; then
      ready=yes; break
    fi
    sleep 1
  done
  [[ "$ready" == yes ]] || { echo "Disposable WireMock provider not ready" >&2; exit 1; }
  echo "WLT_PROVIDER_READY image=$image_id fixture_source=$revision namespace=$namespace ports=none mounts=none"
}

finish_wlt_provider() {
  [[ -n "$provider" ]] || exit 1
  remove_owned_container "$provider" || exit 1
  provider=""
}
# Admit the complete native Go verbose test lifecycle, not isolated PASS lines.
# Top-level selection is exact; each started subtest must also finish successfully.
accept_owner_output() {
  local expected="$1" report="${2:-no}"
  LC_ALL=C awk -v expected="$expected" -v report="$report" -v test_name="$owner_test_name_pattern" '
    function root_of(name) {
      sub(/\/.*/, "", name)
      return name
    }
    function selected(name) {
      return root_of(name) in wanted
    }
    function complete( name) {
      for (name in wanted) if (state[name] != "passed") return 0
      for (name in state) if (state[name] != "passed") return 0
      return 1
    }
    BEGIN {
      total=split(expected,names,",")
      if (total<1) bad=1
      for (i=1; i<=total; i++) {
        if (names[i] !~ test_name || names[i] in wanted) bad=1
        wanted[names[i]]=1
      }
    }
    {sub(/\r$/, "")}
    /--- (FAIL|SKIP):/ || /^FAIL$/ {bad=1}
    /^=== (RUN|PAUSE|CONT)[[:space:]]/ {
      name=$3
      if (terminal || NF!=3 || !selected(name)) {bad=1; next}
      if ($2=="RUN") {
        if (name in state) {bad=1; next}
        # Go subtest names may themselves contain slashes; only the root
        # necessarily has an independent RUN event.
        if (index(name,"/") && state[root_of(name)]!="running") {bad=1; next}
        state[name]="running"
      } else if ($2=="PAUSE" && state[name]=="running") {
        state[name]="paused"
      } else if ($2=="CONT" && state[name]=="paused") {
        state[name]="running"
      } else bad=1
      next
    }
    /^[[:space:]]*--- PASS: / {
      name=$3
      if (terminal || NF!=4 || $4 !~ /^\([0-9]+(\.[0-9]+)?s\)$/ ||
          !selected(name) || state[name]!="running") bad=1
      else state[name]="passed"
      next
    }
    /^PASS$/ {
      if (terminal || !complete()) bad=1
      terminal=1
    }
    END {
      if (!(terminal && !bad && complete())) exit 1
      if (report=="yes") for (name in state) print name
    }'
}
# Native Go coverprofile grammar: source coordinates followed by statement
# and hit counts. Require atomic mode and at least one measured statement.
accept_owner_profile() {
  LC_ALL=C awk '
    NR==1 {if ($0!="mode: atomic") bad=1; next}
    {
      if (NF!=3 ||
          $1 !~ /\.go:[1-9][0-9]*\.[1-9][0-9]*,[1-9][0-9]*\.[1-9][0-9]*$/ ||
          $2 !~ /^[0-9]+$/ || $3 !~ /^[0-9]+$/) {bad=1; next}
      location=$1
      sub(/^.*:/,"",location)
      split(location,points,/[.,]/)
      if (points[3]+0 < points[1]+0 ||
          (points[3]+0 == points[1]+0 && points[4]+0 < points[2]+0)) bad=1
      if ($2>0 && $3>0) hit=1
    }
    END {exit !(NR>1 && hit && !bad)}' "$1"
}

# One owner inventory check serves both the producer and the downloaded receipt.
# All names are restricted before native checksum verification reads any path.
check_owner_profiles() (
  local folder="$1" expected="$2"
  shift 2
  [[ "$expected" =~ ^[1-9][0-9]*$ && "$#" -eq "$expected" ]] || exit 1
  [[ -d "$folder" && ! -L "$folder" ]] || exit 1
  cd "$folder" || exit 1
  shopt -s nullglob dotglob
  local entry receipt name count=0
  local -A recorded=()
  for receipt in "$@"; do
    [[ "$receipt" =~ ^[a-f0-9]{64}\ \*[A-Za-z0-9][A-Za-z0-9._-]*\.out$ ]] || exit 1
    name="${receipt:66}"
    [[ -z "${recorded[$name]+present}" ]] || exit 1
    recorded["$name"]=1
  done
  for entry in *; do
    [[ -f "$entry" && ! -L "$entry" ]] || exit 1
    [[ "$entry" != reports.sha256 ]] || continue
    [[ -n "${recorded[$entry]+present}" ]] || exit 1
    count=$((count+1))
  done
  [[ "$count" -eq "$expected" ]] || exit 1
  printf '%s\n' "$@" | sha256sum --check --strict --status -
)

# Seal only the producer's original per-test receipts, never surviving files.
seal_owner_profiles() (
  local folder="$1" expected="$2"
  shift 2
  [[ ! -e "$folder/reports.sha256" && ! -L "$folder/reports.sha256" ]] || exit 1
  check_owner_profiles "$folder" "$expected" "$@" || exit 1
  cd "$folder" || exit 1
  set -o noclobber
  printf '%s\n' "$@" | LC_ALL=C sort -k2,2 > reports.sha256
)

# The analyzer consumes the same complete, unchanged owner inventory.
verify_owner_profiles() (
  local folder="$1"
  [[ -d "$folder" && ! -L "$folder" &&
     -f "$folder/reports.sha256" && ! -L "$folder/reports.sha256" ]] || exit 1
  local -a receipts=()
  mapfile -t receipts < "$folder/reports.sha256" || exit 1
  check_owner_profiles "$folder" "${#receipts[@]}" "${receipts[@]}"
)

# Reconcile native deferred cases with actual successful execution on this SHA.
verify_deferred_owner_tests() (
  local deferred="$1" fresh="$2" measured="$3" revision="$4" file
  [[ "$revision" =~ ^[a-f0-9]{40}$ ]] || exit 1
  for file in "$deferred" "$fresh" "$measured"; do
    [[ -f "$file" && ! -L "$file" && -s "$file" ]] || exit 1
  done
  LC_ALL=C awk -F '\t' -v revision="$revision" '
    {sub(/\r$/, "")}
    FNR==1 {if (NF!=2 || $1!="revision" || $2!=revision) bad=1; next}
    NF!=2 || $1 !~ /^[^[:space:]]+$/ || $2 !~ /^Test[^[:space:]]*$/ {bad=1; next}
    FILENAME==ARGV[1] {if ($0 in wanted) bad=1; wanted[$0]=1; count++; next}
    {actual[$0]=1}
    END {
      for (key in wanted) if (!(key in actual)) {
        print "Deferred Go case not executed: " key > "/dev/stderr"; bad=1
      }
      if (bad) exit 1
      print "GO_DEFERRED_OWNER_INVENTORY_PASS deferred=" (count+0)
    }' "$deferred" "$fresh" "$measured"
)

compile_owner_test() {
  local owner="$1" package="$2" binary="$3" imported
  shift 3
  imported="$(cd "services/$owner/backend" && CGO_ENABLED=0 GOTOOLCHAIN=local go list -f '{{.ImportPath}}' "$package")" || return 1
  [[ -n "$imported" && "$imported" != *[[:space:]]* ]] || return 1
  (cd "services/$owner/backend" && CGO_ENABLED=0 GOTOOLCHAIN=local go test -c "$@" "${cover_flags[@]}" -o "$scratch/$binary" "$package") || return 1
  owner_test_packages["$binary"]="$imported"
}

run_test() {
  local name="$1" dir="$2" binary="$3" pattern="$4" expected="$5" output passed package test
  shift 5
  local profile=""
  local -a profile_flags=()
  if [[ "${coverage_enabled:-no}" == yes ]]; then
    coverage_sequence=$((coverage_sequence+1))
    profile="${binary##*/}-$coverage_sequence.out"
    profile_flags=(-test.coverprofile="/tmp/$profile")
  fi
  if ! output="$(docker exec -w "$dir" "$@" "$name" "$binary" \
    -test.v -test.run "$pattern" -test.timeout 180s "${profile_flags[@]}" 2>&1)"; then
    printf '%s\n' "$output"
    echo "Owner-backed integration failed; do not claim PASS" >&2
    return 1
  fi
  if ! passed="$(accept_owner_output "$expected" yes <<< "$output")"; then
    printf '%s\n' "$output"
    echo "Selected owner-backed tests missing, skipped or unexpectedly changed" >&2
    return 1
  fi
  if [[ -n "$profile" ]]; then
    local destination="$scratch/profiles/$profile" candidate receipt
    candidate="$destination.partial"
    [[ ! -e "$destination" && ! -L "$destination" &&
       ! -e "$candidate" && ! -L "$candidate" ]] || {
      echo "Existing owner coverage destination: $profile" >&2
      return 1
    }
    if ! docker cp "$name:/tmp/$profile" "$candidate" ||
       [[ ! -f "$candidate" || -L "$candidate" || ! -s "$candidate" ]] ||
       ! accept_owner_profile "$candidate"; then
      rm -f -- "$candidate"
      echo "Missing or invalid measured coverage for $binary" >&2
      return 1
    fi
    mv -- "$candidate" "$destination" || return 1
    receipt="$(cd "$scratch/profiles" && sha256sum --binary -- "$profile")" || return 1
    coverage_receipts+=("$receipt")
    echo "OWNER_POSTGRES_COVERAGE_PROFILE=$profile"
  fi
  if [[ -n "${measured_receipt:-}" ]]; then
    package="${owner_test_packages[${binary##*/}]:-}"
    [[ -n "$package" && -n "$passed" ]] || return 1
    while IFS= read -r test; do
      printf '%s\t%s\n' "$package" "$test" >> "$measured_receipt" || return 1
    done <<< "$passed"
  fi
  printf '%s\n' "$output" | grep -E '^--- (PASS|FAIL|SKIP):|^PASS$|^FAIL$' || true
}

# Recovery verification is based on the complete owner state, not a second
# fixture inventory. The owner test above verifies the admissible fixture
# semantics; the snapshot preserves every table/view row, including new terms,
# exact integer amounts, timestamps, operation IDs and private decision history.
capture_wlt_snapshot() {
  local db="$1" destination="$2"
  if ! docker exec -i "$current" psql -X -q -At --single-transaction -v ON_ERROR_STOP=1 \
    -U bthwani_wlt_owner -d "$db" -f - > "$destination" <<'SQL'
SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET TIME ZONE 'UTC';
SELECT format(
  'SELECT jsonb_build_object(''relation'',%L,''kind'',%L,''rows'',COALESCE(jsonb_agg(to_jsonb(r) ORDER BY to_jsonb(r)::text COLLATE "C"),''[]''::jsonb)) FROM %I.%I AS r;',
  c.relname,c.relkind::text,n.nspname,c.relname)
FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
WHERE n.nspname='wlt' AND c.relkind IN ('r','p','v','m')
ORDER BY c.relname COLLATE "C"
\gexec
SQL
  then
    echo "WLT snapshot SQL failed: $db" >&2
    return 1
  fi
  local relation
  # Required owner relations must exist even if both compared databases are empty.
  for relation in captain_financial_relationship_events funding_intents wallet_funding_journal wallet_funding_entries wallet_funding_balances captain_personal_funding_balances customer_wallet_balances \
    customer_funding_history captain_funding_history store_commercial_agreement_proposals store_commercial_agreement_decisions \
    commercial_agreement_review_states latest_commercial_agreement_reviews \
    order_payment_allocations order_payment_releases customer_wallet_availability customer_order_payment_readback \
    captain_cod_holds captain_cod_releases captain_cod_collections captain_cod_coverage captain_cod_hold_readback; do
    if ! grep -Fq -- "\"relation\": \"$relation\"" "$destination"; then
      echo "WLT snapshot missing required relation: $relation" >&2
      return 1
    fi
  done
}

assert_wlt_snapshot_equal() {
  local expected="$1" actual="$2" label="$3"
  if [[ ! -s "$expected" || ! -s "$actual" ]] || ! cmp -s -- "$expected" "$actual"; then
    echo "WLT complete recovery snapshot differs: $label" >&2
    return 1
  fi
}

wlt_expect() {
  local role="$1" db="$2" label="$3" expected="$4" sql="$5" actual
  if ! actual="$(docker exec "$current" psql -X -At -v ON_ERROR_STOP=1 -U "$role" -d "$db" -c "$sql")"; then
    echo "WLT SQL assertion failed: $db $label" >&2
    return 1
  fi
  if [[ "$actual" != "$expected" ]]; then
    echo "WLT assertion mismatch: $db $label" >&2
    return 1
  fi
}

wlt_expect_denied() {
  local role="$1" db="$2" label="$3" sql="$4"
  if docker exec "$current" psql -X -At -v ON_ERROR_STOP=1 -v VERBOSITY=verbose \
    -U "$role" -d "$db" -c "$sql" >/dev/null 2>"$scratch/wlt-denial"; then
    echo "WLT forbidden operation succeeded: $db $label" >&2
    return 1
  fi
  if ! grep -q '42501' "$scratch/wlt-denial"; then
    echo "WLT expected permission denial was not proven: $db $label" >&2
    return 1
  fi
}

verify_wlt_restoration() {
  local db
  local original="$scratch/wlt-before.jsonl" restored="$scratch/wlt-after.jsonl" unchanged="$scratch/wlt-source-after.jsonl"
  capture_wlt_snapshot bthwani_wlt_dev "$original"
  # Restore readback needs the runtime and sandbox connections, not PUBLIC.
  create_fixture_database bthwani_wlt_restore bthwani_wlt_owner bthwani_wlt_runtime bthwani_wlt_sandbox || return 1
  docker exec "$current" pg_dump --format=custom --no-owner \
    -U bthwani_wlt_owner -d bthwani_wlt_dev --file=/tmp/wlt-owner.dump
  docker exec "$current" pg_restore --no-owner --exit-on-error --single-transaction \
    -U bthwani_wlt_owner -d bthwani_wlt_restore /tmp/wlt-owner.dump
  capture_wlt_snapshot bthwani_wlt_restore "$restored"
  capture_wlt_snapshot bthwani_wlt_dev "$unchanged"
  assert_wlt_snapshot_equal "$original" "$unchanged" source-unchanged
  assert_wlt_snapshot_equal "$original" "$restored" complete-restore
  for db in bthwani_wlt_dev bthwani_wlt_restore; do
    wlt_expect bthwani_wlt_owner "$db" private-default-routine-acl t \
      "SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_default_acl d
        WHERE d.defaclrole = current_user::regrole AND d.defaclnamespace = 0 AND d.defaclobjtype = 'f'
        AND NOT EXISTS (SELECT 1 FROM aclexplode(d.defaclacl) x WHERE x.grantee <> d.defaclrole));"
    # Independent semantic sentinels. Base fixtures are explicitly scoped;
    # the complete owner-generated matrix and every other row are compared above.
    wlt_expect bthwani_wlt_owner "$db" base-proposal-history \
      'store-a:1:COMMISSION:375,store-a:2:COMMISSION:425,store-b:1:SUBSCRIPTION:9007199254740993' \
      "SELECT string_agg(store_id || ':' || version || ':' || fee_model || ':' ||
        COALESCE(commission_basis_points::text,subscription_amount_yer::text), ',' ORDER BY store_id,version)
       FROM wlt.store_commercial_agreement_proposals WHERE store_id IN ('store-a','store-b');"
    wlt_expect bthwani_wlt_owner "$db" base-review-history \
      'store-a:1:SUPERSEDED_PROPOSAL,store-a:2:REVIEW_APPROVED_PENDING_ACTIVATION,store-b:1:DECLINED' \
      "SELECT string_agg(store_id || ':' || version || ':' || review_state, ',' ORDER BY store_id,version)
       FROM wlt.commercial_agreement_review_states WHERE store_id IN ('store-a','store-b');"
    wlt_expect bthwani_wlt_owner "$db" base-decision-history '3' \
      "SELECT count(*) FROM wlt.store_commercial_agreement_decisions WHERE store_id IN ('store-a','store-b');"
    wlt_expect bthwani_wlt_runtime "$db" proposal-runtime-scope t \
      "SELECT NOT has_any_column_privilege('wlt.store_commercial_agreement_proposals','SELECT')
       AND NOT has_table_privilege('wlt.store_commercial_agreement_proposals','INSERT,UPDATE,DELETE,TRUNCATE')
       AND has_function_privilege('wlt.append_commercial_agreement_proposal(text,bigint,text,text,text,text,integer,bigint,integer,text[],timestamptz,text,text)','EXECUTE');"
    wlt_expect bthwani_wlt_runtime "$db" decision-runtime-scope t \
      "SELECT NOT has_any_column_privilege('wlt.store_commercial_agreement_decisions','SELECT')
       AND NOT has_table_privilege('wlt.commercial_agreement_review_states','SELECT')
       AND has_function_privilege('wlt.record_commercial_agreement_decision(text,bigint,text,text,text,text,text)','EXECUTE');"
    wlt_expect bthwani_wlt_runtime "$db" agreement-command-scope t \
      "SELECT has_table_privilege('wlt.latest_commercial_agreement_reviews','SELECT')
       AND NOT has_any_column_privilege('wlt.store_commercial_agreement_proposals','SELECT,INSERT,UPDATE')
       AND NOT has_any_column_privilege('wlt.store_commercial_agreement_decisions','SELECT,INSERT,UPDATE')
       AND has_function_privilege('wlt.append_commercial_agreement_proposal(text,bigint,text,text,text,text,integer,bigint,integer,text[],timestamptz,text,text)','EXECUTE')
       AND has_function_privilege('wlt.record_commercial_agreement_decision(text,bigint,text,text,text,text,text)','EXECUTE')
       AND NOT has_function_privilege('wlt.apply_sandbox_wallet_funding(text,text,bigint,bigint,text,text,bigint)','EXECUTE')
       AND NOT has_function_privilege('wlt.read_sandbox_funding_status(text,text,bigint,text,text)','EXECUTE');"
    wlt_expect bthwani_wlt_owner "$db" reservation-history '4:4:9007199254741080:105' \
      "SELECT count(*) || ':' || count(r.checkout_id) || ':' || sum(h.wallet_yer) || ':' || sum(h.cash_yer)
       FROM wlt.order_payment_allocations h LEFT JOIN wlt.order_payment_releases r USING(checkout_id);"
    wlt_expect bthwani_wlt_runtime "$db" reservation-reader-scope t \
      "SELECT NOT has_any_column_privilege('wlt.order_payment_allocations','SELECT')
       AND NOT has_any_column_privilege('wlt.order_payment_releases','SELECT')
       AND NOT has_function_privilege('wlt.allocate_order_payment(text,text,text,text,text,bigint,bigint)','EXECUTE')
       AND NOT has_function_privilege('wlt.release_order_payment(text,text,text,text)','EXECUTE')
       AND NOT has_function_privilege('wlt.available_order_wallet_yer(text)','EXECUTE');"
    wlt_expect bthwani_wlt_owner "$db" available-balance 'hold-vs-checkout-customer:100,hold-vs-hold-customer:100,wallet-one:9007199254741062,wallet-two:58' \
      "SELECT string_agg(actor_id || ':' || wlt.available_order_wallet_yer(actor_id), ',' ORDER BY actor_id)
       FROM wlt.customer_wallet_balances;"
    wlt_expect bthwani_wlt_runtime "$db" available-projection \
      'hold-vs-checkout-customer:1000:100,hold-vs-hold-customer:1000:100,wallet-one:9007199254741062:9007199254741062,wallet-two:58:58' \
      "SELECT string_agg(actor_id || ':' || balance_yer || ':' || available_yer, ',' ORDER BY actor_id)
       FROM wlt.customer_wallet_availability;"
    wlt_expect bthwani_wlt_runtime "$db" availability-reader-scope t \
      "SELECT has_table_privilege('wlt.customer_wallet_availability','SELECT')
       AND NOT has_any_column_privilege('wlt.customer_wallet_availability','UPDATE,INSERT')
       AND NOT has_any_column_privilege('wlt.order_payment_allocations','SELECT');"
    wlt_expect bthwani_wlt_runtime "$db" balances 'hold-vs-checkout-customer:1000,hold-vs-hold-customer:1000,wallet-one:9007199254741062,wallet-two:58' \
      "SELECT string_agg(actor_id || ':' || balance_yer, ',' ORDER BY actor_id) FROM wlt.customer_wallet_balances;"
    wlt_expect bthwani_wlt_runtime "$db" exact-funding-history 'funding-0001:9007199254740993,funding-0003:57' \
      "SELECT string_agg(funding_id || ':' || amount_yer, ',' ORDER BY funding_id)
       FROM wlt.customer_funding_history WHERE actor_id='wallet-one' AND funding_id IN ('funding-0001','funding-0003');"
    wlt_expect bthwani_wlt_runtime "$db" paging-journal '14' \
      "SELECT count(*) FROM wlt.customer_funding_history WHERE actor_id='wallet-one';"
    wlt_expect bthwani_wlt_owner "$db" provider-credit '1:17:3' \
      "SELECT count(*) || ':' || coalesce(sum(amount_yer),0) || ':' || coalesce(sum(provider_fee_yer),0) FROM wlt.wallet_funding_journal
       WHERE provider_id='sandbox' AND provider_reference='cash-in-accepted-01' AND actor_id='wallet-two'
       AND amount_yer=17 AND currency='YER';"
    wlt_expect bthwani_wlt_owner "$db" provider-journal '3:0' \
      "SELECT count(*) || ':' || sum(CASE side WHEN 'debit' THEN amount_yer ELSE -amount_yer END)
       FROM wlt.wallet_funding_entries WHERE funding_id='sandbox-cash-in-accepted-01';"
    wlt_expect bthwani_wlt_owner "$db" captain-personal-funding 'captain-cod-active:1000,wallet-two:48' \
      "SELECT string_agg(actor_id || ':' || balance_yer, ',' ORDER BY actor_id) FROM wlt.captain_personal_funding_balances;"
    wlt_expect bthwani_wlt_owner "$db" captain-journal '11:0' \
      "SELECT count(*) || ':' || sum(CASE side WHEN 'debit' THEN amount_yer ELSE -amount_yer END)
       FROM wlt.wallet_funding_entries WHERE beneficiary_role='captain';"
    wlt_expect bthwani_wlt_runtime "$db" captain-history-isolation '0' \
      "SELECT count(*) FROM wlt.customer_funding_history WHERE funding_id LIKE '%captain-personal-%' OR funding_id='cod-fund-0001';"
    wlt_expect bthwani_wlt_runtime "$db" captain-history-read '4:48' \
      "SELECT count(*) || ':' || sum(CASE WHEN reverses_funding_id IS NULL THEN amount_yer ELSE -amount_yer END)
       FROM wlt.captain_funding_history WHERE actor_id='wallet-two';"
    wlt_expect bthwani_wlt_runtime "$db" customer-history-excluded-from-captain '0' \
      "SELECT count(*) FROM wlt.captain_funding_history WHERE funding_id NOT LIKE '%captain-personal-%' AND funding_id NOT IN ('sandbox-cash-in-captain-accepted-01','cod-fund-0001');"
    wlt_expect_denied bthwani_wlt_runtime "$db" captain-history-write 'DELETE FROM wlt.captain_funding_history;'
    wlt_expect bthwani_wlt_runtime "$db" captain-personal-funding-read 'captain-cod-active:1000,wallet-two:48' \
      "SELECT string_agg(actor_id || ':' || balance_yer, ',' ORDER BY actor_id) FROM wlt.captain_personal_funding_balances;"
    wlt_expect bthwani_wlt_runtime "$db" captain-cod-coverage-read 'captain-cod-active:1000:0:600:400,wallet-two:48:0:0:48' \
      "SELECT string_agg(actor_id || ':' || posted_personal_funding_yer || ':' || active_cod_hold_yer || ':' || debited_cod_yer || ':' || available_cod_cover_yer, ',' ORDER BY actor_id)
       FROM wlt.captain_cod_coverage;"
    wlt_expect bthwani_wlt_runtime "$db" captain-cod-runtime-scope t \
      "SELECT has_table_privilege('wlt.captain_cod_coverage','SELECT')
       AND has_table_privilege('wlt.captain_cod_hold_readback','SELECT')
       AND NOT has_any_column_privilege('wlt.captain_cod_holds','SELECT,INSERT,UPDATE')
       AND NOT has_any_column_privilege('wlt.captain_cod_releases','SELECT,INSERT,UPDATE')
       AND NOT has_any_column_privilege('wlt.captain_cod_collections','SELECT,INSERT,UPDATE')
       AND NOT has_function_privilege('wlt.reserve_captain_cod_coverage(text,text,text,text,bigint,bigint)','EXECUTE')
       AND NOT has_function_privilege('wlt.release_captain_cod_hold(text,text,text,text)','EXECUTE')
       AND NOT has_function_privilege('wlt.debit_captain_cod_collection(text,text,text)','EXECUTE');"
    wlt_expect bthwani_wlt_owner "$db" captain-relationship-history '8:END_FINANCE:3' \
      "SELECT count(*) || ':' || (SELECT action FROM wlt.captain_financial_relationship_events WHERE actor_id='wallet-two' ORDER BY revision DESC LIMIT 1) || ':' ||
       (SELECT relationship_revision FROM wlt.funding_intents WHERE provider_reference='cash-in-captain-accepted-01')
       FROM wlt.captain_financial_relationship_events WHERE actor_id='wallet-two';"
    wlt_expect_denied bthwani_wlt_runtime "$db" private-captain-relationship 'SELECT * FROM wlt.captain_financial_relationship_events;'
    wlt_expect_denied bthwani_wlt_runtime "$db" private-role-balances 'SELECT * FROM wlt.wallet_funding_balances;'
    wlt_expect_denied bthwani_wlt_runtime "$db" private-journal 'SELECT provider_reference FROM wlt.wallet_funding_journal;'
    wlt_expect bthwani_wlt_owner "$db" balanced-reversal-journal '8:0' \
      "SELECT count(*) || ':' || sum(CASE side WHEN 'debit' THEN amount_yer ELSE -amount_yer END)
       FROM wlt.wallet_funding_entries WHERE funding_id IN ('sandbox-concurrent-credit','sandbox-interrupted-credit',
       'sandbox_reversal-concurrent-credit','sandbox_reversal-interrupted-credit');"
    wlt_expect bthwani_wlt_runtime "$db" reversal-history 'sandbox-concurrent-credit:7,sandbox-interrupted-credit:9' \
      "SELECT string_agg(reverses_funding_id || ':' || amount_yer, ',' ORDER BY reverses_funding_id)
       FROM wlt.customer_funding_history WHERE actor_id='wallet-two' AND reverses_funding_id IS NOT NULL;"
  done
  wlt_expect_denied bthwani_wlt_sandbox bthwani_wlt_restore sandbox-post \
    "SELECT wlt.apply_sandbox_wallet_funding('restore-denial','wallet-two',9,0,'customer','POST_SYNTHETIC',NULL)"
  wlt_expect_denied bthwani_wlt_sandbox bthwani_wlt_restore sandbox-reversal \
    "SELECT wlt.reverse_sandbox_wallet_funding('concurrent-credit','wallet-two','customer')"
  wlt_expect_denied bthwani_wlt_sandbox bthwani_wlt_restore sandbox-status \
    "SELECT wlt.read_sandbox_funding_status('concurrent-credit','wallet-two',7,'customer','SYNTHETIC')"
  capture_wlt_snapshot bthwani_wlt_restore "$restored"
  assert_wlt_snapshot_equal "$original" "$restored" denied-operations-left-state-unchanged
  echo 'WLT_DISPOSABLE_RESTORE_PASS real_postgresql=true complete_owner_snapshot=true restored_balance=true reader_scope=true'
}


main() (
set -euo pipefail

if [[ "$(printenv GITHUB_ACTIONS 2>/dev/null || true)" != "true" ]] ||
   [[ "$(printenv RUNNER_ENVIRONMENT 2>/dev/null || true)" != "github-hosted" ]] ||
   [[ "$(uname -s)" != "Linux" ]] ||
   [[ ! "${GITHUB_RUN_ID:-}" =~ ^[0-9]+$ ]] ||
   [[ -n "$(printenv DOCKER_HOST 2>/dev/null || true)" ]]; then
  echo "Refusing owner SQL integration outside a local-Docker GitHub-hosted Linux runner" >&2
  exit 2
fi
if [[ "$(docker context show)" != "default" ]]; then
  echo "Refusing a nondefault or remote Docker context in CI" >&2
  exit 2
fi
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
coverage_enabled=no
cover_flags=()
coverage_sequence=0
coverage_receipts=()
declare -A owner_test_packages=()
revision="$(git rev-parse --verify HEAD)"
[[ "$revision" =~ ^[a-f0-9]{40}$ && "$revision" == "${CI_SOURCE_SHA:-}" ]] || exit 1
for receipt in coverage/go-deferred-tests.tsv coverage/go-fresh-tests.tsv; do
  [[ -f "$receipt" && ! -L "$receipt" && -s "$receipt" ]] || { echo "Missing owner evidence: $receipt" >&2; exit 1; }
done
[[ ! -e coverage/go-measured-tests.tsv && ! -L coverage/go-measured-tests.tsv ]] || exit 1
if [[ $# -eq 1 && "$1" == --coverage ]]; then
  coverage_enabled=yes
  cover_flags=(-covermode=atomic -coverpkg=./...)
  [[ ! -e coverage/owner-postgres && ! -L coverage/owner-postgres ]] || {
    echo 'Refusing existing owner PostgreSQL coverage output' >&2; exit 2;
  }
elif [[ $# -ne 0 ]]; then
  echo 'Usage: verify-owner-postgres-ci.sh [--coverage]' >&2
  exit 2
fi
for program in go docker jq git; do
  command -v "$program" >/dev/null || { echo "Missing $program" >&2; exit 2; }
done
image="$(docker compose --project-name bthwani-live --env-file infra/.env.example \
  -f infra/compose.yaml --profile '*' config --images postgres)"
if [[ ! "$image" =~ ^postgis/postgis:18-3[.]7-alpine@sha256:[a-f0-9]{64}$ ]]; then
  echo "Owner PostgreSQL integration requires its pinned PostgreSQL 18 / PostGIS 3.7 image" >&2
  exit 2
fi
scratch="$(mktemp -d)"
current=""
provider=""
cleanup() {
  local status=$? cleanup_failed=no remaining
  trap - EXIT
  if [[ -n "$provider" ]] && ! remove_owned_container "$provider"; then cleanup_failed=yes; fi
  if [[ -n "$current" ]] && ! remove_owned_container "$current"; then cleanup_failed=yes; fi
  if ! remaining="$(docker ps -aq --no-trunc --filter "label=com.bthwani.ci-run=$GITHUB_RUN_ID")" ||
     [[ -n "$remaining" ]]; then cleanup_failed=yes; fi
  rm -rf -- "$scratch" || cleanup_failed=yes
  if [[ "$cleanup_failed" == yes ]]; then
    echo 'Disposable owner cleanup not verified' >&2
    exit 1
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
measured_receipt="$scratch/go-measured-tests.tsv"
printf 'revision\t%s\n' "$revision" > "$measured_receipt"
if [[ "$coverage_enabled" == yes ]]; then mkdir "$scratch/profiles"; fi

# The stage lifecycle creates and clears its own disposable credential.
ci_password=""

# Static Go test executables run inside each isolated PostgreSQL container;
# no host DB connection or external test-network grant is necessary.
compile_owner_test identity ./internal/session identity-session.test
compile_owner_test dsh ./internal/discovery dsh-discovery.test
compile_owner_test dsh ./internal/ownerbootstrap dsh-ownerbootstrap.test
compile_owner_test dsh ./internal/stores dsh-stores.test
compile_owner_test dsh ./internal/policies dsh-policies.test
compile_owner_test dsh ./internal/catalog dsh-catalog.test
compile_owner_test dsh ./internal/captainstanding dsh-captainstanding.test
compile_owner_test dsh ./internal/dispatch dsh-dispatch.test
compile_owner_test dsh ./internal/fulfillment dsh-fulfillment.test
compile_owner_test dsh ./internal/storecaptain dsh-storecaptain.test
compile_owner_test dsh ./internal/customercart dsh-customercart.test
compile_owner_test dsh ./internal/employees dsh-employees.test
compile_owner_test dsh ./cmd/dsh dsh-employee-mount.test -cover
compile_owner_test wlt ./cmd/wlt wlt-wallet.test
(cd services/identity/backend && CGO_ENABLED=0 GOTOOLCHAIN=local go build -o "$scratch/identity" ./cmd/identity)
(cd services/dsh/backend && CGO_ENABLED=0 GOTOOLCHAIN=local go build -o "$scratch/dsh" ./cmd/dsh)
[[ -s "$scratch/wlt-wallet.test" ]] || { echo "Missing compiled WLT owner test" >&2; exit 1; }
for executable in identity-session.test identity dsh-discovery.test dsh-ownerbootstrap.test dsh-stores.test dsh-policies.test dsh-catalog.test dsh-captainstanding.test dsh-dispatch.test dsh-fulfillment.test dsh-storecaptain.test dsh-customercart.test dsh-employees.test dsh-employee-mount.test dsh; do
  [[ -s "$scratch/$executable" ]] || { echo "Missing compiled owner: $executable" >&2; exit 1; }
done

# Identity persistence and restore share only the Identity fixture owner.
# No DSH or WLT database is provisioned in this disposable stage.
start_stage bthwani-ci-identity-pg bthwani_identity_test_owner bthwani_identity_test identity
create_fixture_database bthwani_identity_restore_test bthwani_identity_test_owner
run_test "$current" /agent02/services/identity/backend/internal/session \
  /agent02/bin/identity-session.test '^TestPostgresIdentitySessionReadback$' 'TestPostgresIdentitySessionReadback' \
  -e BTHWANI_ISOLATED_TEST_MODE=true -e IDENTITY_RESTORE_CI_TEST=true \
  -e BTHWANI_CI_DISPOSABLE_PASSWORD="$ci_password" \
  -e IDENTITY_TEST_DATABASE_URL="postgres://bthwani_identity_test_owner:${ci_password}@127.0.0.1:5432/bthwani_identity_test?sslmode=disable"
run_test "$current" /agent02/services/identity/backend/internal/session \
  /agent02/bin/identity-session.test '^TestPersistentIdentityPostgres$' 'TestPersistentIdentityPostgres' \
  -e BTHWANI_ISOLATED_TEST_MODE=true \
  -e IDENTITY_TEST_DATABASE_URL="postgres://bthwani_identity_test_owner:${ci_password}@127.0.0.1:5432/bthwani_identity_test?sslmode=disable"
restored_identity="$(docker exec "$current" psql -X -At -v ON_ERROR_STOP=1 -U bthwani_identity_test_owner \
  -d bthwani_identity_restore_test \
  -c "SELECT count(*) FROM pg_namespace WHERE nspname ~ '^identity_test_agent03_[a-f0-9]{16}$';")"
[[ "$restored_identity" == '1' ]] || { echo "Identity restore must produce one isolated schema" >&2; exit 1; }
echo 'IDENTITY_DISPOSABLE_RESTORE_PASS real_postgresql=true active_and_revoked_authorizations=true'
finish_stage

start_stage bthwani-ci-discovery-pg bthwani_dsh_regression_owner bthwani_dsh_regression_test discovery
# The DSH cart and checkout proof uses the native spatial owner in this
# disposable regression database, not an extension in an Identity/WLT owner DB.
docker exec "$current" psql -X -q -v ON_ERROR_STOP=1 -U postgres -d bthwani_dsh_regression_test \
  -c 'CREATE EXTENSION postgis;'
create_fixture_database bthwani_dsh_boundary_fixture bthwani_dsh_regression_owner
docker exec "$current" psql -X -q -v ON_ERROR_STOP=1 -U postgres -d postgres \
  -c "CREATE ROLE bthwani_dsh_owner LOGIN NOINHERIT PASSWORD '$ci_password';" \
  -c "CREATE ROLE bthwani_dsh_runtime LOGIN NOINHERIT PASSWORD '$ci_password';"
create_fixture_database bthwani_dsh_dev bthwani_dsh_owner bthwani_dsh_runtime
# The persistent-registration boundary fixture consumes the real serving ACL.
# Its dedicated owner can log in only in this disposable network-none stage;
# the runtime is non-owning and never receives blanket table/function grants.
docker exec "$current" psql -X -q -v ON_ERROR_STOP=1 -U postgres -d bthwani_dsh_dev \
  -c 'CREATE EXTENSION postgis;'
for boundary_db in bthwani_dsh_boundary_fixture bthwani_dsh_dev; do
  boundary_owner=bthwani_dsh_regression_owner
  if [[ "$boundary_db" == bthwani_dsh_dev ]]; then boundary_owner=bthwani_dsh_owner; fi
  docker exec "$current" sh -c \
    "set -e; for f in /agent02/services/dsh/database/schema/*.sql; do sed 's/__SCHEMA__/dsh_test_seed_boundary/g' \"\$f\" | psql -X -q -v ON_ERROR_STOP=1 -U $boundary_owner -d $boundary_db; done"
done
run_test "$current" /agent02/services/dsh/backend/internal/discovery \
  /agent02/bin/dsh-discovery.test "$discovery_pattern" "$discovery_expected" \
  -e BTHWANI_ISOLATED_TEST_MODE=true -e DSH_TEST_SEED_BOUNDARY=true \
  -e REF_POSTGRES_USER=bthwani_dsh_regression_owner -e REF_POSTGRES_PASSWORD="$ci_password" \
  -e REF_POSTGRES_DB=bthwani_dsh_regression_test \
  -e DSH_DB_HOST=127.0.0.1 -e DSH_DB_SCHEMA=dsh_test_ci
run_test "$current" /agent02/services/dsh/backend/internal/ownerbootstrap \
  /agent02/bin/dsh-ownerbootstrap.test "$discovery_pattern" "$ownerbootstrap_expected" \
  -e BTHWANI_ISOLATED_TEST_MODE=true -e DSH_TEST_SEED_BOUNDARY=true \
  -e REF_POSTGRES_USER=bthwani_dsh_regression_owner -e REF_POSTGRES_PASSWORD="$ci_password" \
  -e REF_POSTGRES_DB=bthwani_dsh_regression_test \
  -e DSH_DB_HOST=127.0.0.1 -e DSH_DB_SCHEMA=dsh_test_ci
run_test "$current" /agent02/bin /agent02/bin/dsh-customercart.test \
  '^TestRealCustomerCartPostgres$' 'TestRealCustomerCartPostgres' \
  -e BTHWANI_ISOLATED_TEST_MODE=true -e DSH_CART_CI_TEST=true \
  -e BTHWANI_CI_DISPOSABLE_PASSWORD="$ci_password"
run_test "$current" /agent02/services/dsh/backend/internal/employees \
  /agent02/bin/dsh-employees.test '^TestCompanyEmployeeDirectoryPostgres$' 'TestCompanyEmployeeDirectoryPostgres' \
  -e BTHWANI_ISOLATED_TEST_MODE=true -e DSH_EMPLOYEES_TEST=true \
  -e REF_POSTGRES_USER=bthwani_dsh_regression_owner -e REF_POSTGRES_PASSWORD="$ci_password" \
  -e REF_POSTGRES_DB=bthwani_dsh_regression_test -e DSH_DB_HOST=127.0.0.1
run_test "$current" /agent02/services/dsh/backend/cmd/dsh \
  /agent02/bin/dsh-employee-mount.test '^(TestEmployeeDirectoryExplicitIsolatedTransport|TestEmployeeDirectoryMountPostgres)$' 'TestEmployeeDirectoryExplicitIsolatedTransport,TestEmployeeDirectoryMountPostgres' \
  -e BTHWANI_ISOLATED_TEST_MODE=true -e DSH_EMPLOYEES_TEST=true \
  -e REF_POSTGRES_USER=bthwani_dsh_regression_owner -e REF_POSTGRES_PASSWORD="$ci_password" \
  -e REF_POSTGRES_DB=bthwani_dsh_regression_test -e DSH_DB_HOST=127.0.0.1
# These DSH owner-backed tests call BootstrapFresh and admit only the isolated
# regression owner/database pair, so run them in this disposable owner stage.
run_test "$current" /agent02/services/dsh/backend/internal/dispatch \
  /agent02/bin/dsh-dispatch.test '^TestCaptainDispatchRealPostgres$' 'TestCaptainDispatchRealPostgres' \
  -e BTHWANI_ISOLATED_TEST_MODE=true \
  -e BTHWANI_DISPATCH_TEST_DATABASE_URL="postgres://bthwani_dsh_regression_owner:${ci_password}@127.0.0.1:5432/bthwani_dsh_regression_test?sslmode=disable" \
  -e BTHWANI_DSH_BASELINE_DIR=/agent02/services/dsh/database/schema
run_test "$current" /agent02/services/dsh/backend/internal/fulfillment \
  /agent02/bin/dsh-fulfillment.test '^TestFulfillmentCustodyAndCompletionRealPostgres$' 'TestFulfillmentCustodyAndCompletionRealPostgres' \
  -e BTHWANI_ISOLATED_TEST_MODE=true \
  -e BTHWANI_FULFILLMENT_TEST_DATABASE_URL="postgres://bthwani_dsh_regression_owner:${ci_password}@127.0.0.1:5432/bthwani_dsh_regression_test?sslmode=disable" \
  -e BTHWANI_DSH_BASELINE_DIR=/agent02/services/dsh/database/schema
run_test "$current" /agent02/services/dsh/backend/cmd/dsh \
  /agent02/bin/dsh-employee-mount.test '^TestFulfillmentRoutesJoinedPostgresHTTP$' 'TestFulfillmentRoutesJoinedPostgresHTTP' \
  -e BTHWANI_ISOLATED_TEST_MODE=true \
  -e BTHWANI_DISPATCH_TEST_DATABASE_URL="postgres://bthwani_dsh_regression_owner:${ci_password}@127.0.0.1:5432/bthwani_dsh_regression_test?sslmode=disable" \
  -e BTHWANI_DSH_BASELINE_DIR=/agent02/services/dsh/database/schema
run_test "$current" /agent02/services/dsh/backend/internal/storecaptain \
  /agent02/bin/dsh-storecaptain.test '^TestStoreCaptainMembershipRealPostgres$' 'TestStoreCaptainMembershipRealPostgres' \
  -e BTHWANI_ISOLATED_TEST_MODE=true \
  -e BTHWANI_STORECAPTAIN_TEST_DATABASE_URL="postgres://bthwani_dsh_regression_owner:${ci_password}@127.0.0.1:5432/bthwani_dsh_regression_test?sslmode=disable" \
  -e BTHWANI_DSH_BASELINE_DIR=/agent02/services/dsh/database/schema
finish_stage

start_stage bthwani-ci-dsh-orderability-pg bthwani_dsh_orderability_owner bthwani_dsh_orderability_test orderability
provision_joined_identity bthwani_dsh_orderability_test bthwani_dsh_orderability_owner
run_test "$current" /agent02/services/dsh/backend/internal/stores \
  /agent02/bin/dsh-stores.test \
  '^(TestRealPostgresVersionIdempotencyAuditAndReadback|TestIsolatedRealIdentityAndDshAvailability)$' 'TestRealPostgresVersionIdempotencyAuditAndReadback,TestIsolatedRealIdentityAndDshAvailability' \
  -e BTHWANI_ISOLATED_TEST_MODE=true \
  -e BTHWANI_DSH_TEST_CONTAINER=bthwani-ci-dsh-orderability-pg \
  -e BTHWANI_DSH_TEST_DATABASE_URL="postgres://bthwani_dsh_orderability_owner:${ci_password}@127.0.0.1:5432/bthwani_dsh_orderability_test?sslmode=disable" \
  -e BTHWANI_JOINED_IDENTITY_DATABASE_URL="postgres://bthwani_identity_joined_owner:${ci_password}@127.0.0.1:5432/bthwani_identity_joined_test?sslmode=disable" \
  -e BTHWANI_IDENTITY_TEST_BINARY=/agent02/bin/identity \
  -e BTHWANI_IDENTITY_TEST_SQL_DIR=/agent02/services/identity/database/schema
run_test "$current" /agent02/services/dsh/backend/internal/policies \
  /agent02/bin/dsh-policies.test \
  '^(TestRealPostgresVersionedCityPolicyWriterAndConcurrency|TestCityPolicyHistoryRealPostgres)$' 'TestRealPostgresVersionedCityPolicyWriterAndConcurrency,TestCityPolicyHistoryRealPostgres' \
  -e BTHWANI_ISOLATED_TEST_MODE=true \
  -e BTHWANI_DSH_TEST_CONTAINER=bthwani-ci-dsh-orderability-pg \
  -e BTHWANI_DSH_TEST_DATABASE_URL="postgres://bthwani_dsh_orderability_owner:${ci_password}@127.0.0.1:5432/bthwani_dsh_orderability_test?sslmode=disable" \
  -e BTHWANI_JOINED_IDENTITY_DATABASE_URL="postgres://bthwani_identity_joined_owner:${ci_password}@127.0.0.1:5432/bthwani_identity_joined_test?sslmode=disable" \
  -e BTHWANI_IDENTITY_TEST_BINARY=/agent02/bin/identity \
  -e BTHWANI_IDENTITY_TEST_SQL_DIR=/agent02/services/identity/database/schema
run_test "$current" /agent02/services/dsh/backend/internal/catalog \
  /agent02/bin/dsh-catalog.test \
  '^(TestMerchantCatalogRealPostgresOwnerReadback|TestMerchantCatalogImportRealPostgresOwnerReadback|TestMerchantCatalogRenameSerializesWithImportCreate)$' 'TestMerchantCatalogRealPostgresOwnerReadback,TestMerchantCatalogImportRealPostgresOwnerReadback,TestMerchantCatalogRenameSerializesWithImportCreate' \
  -e BTHWANI_ISOLATED_TEST_MODE=true \
  -e BTHWANI_DSH_TEST_CONTAINER=bthwani-ci-dsh-orderability-pg \
  -e BTHWANI_DSH_TEST_DATABASE_URL="postgres://bthwani_dsh_orderability_owner:${ci_password}@127.0.0.1:5432/bthwani_dsh_orderability_test?sslmode=disable" \
  -e BTHWANI_JOINED_IDENTITY_DATABASE_URL="postgres://bthwani_identity_joined_owner:${ci_password}@127.0.0.1:5432/bthwani_identity_joined_test?sslmode=disable" \
  -e BTHWANI_IDENTITY_TEST_BINARY=/agent02/bin/identity \
  -e BTHWANI_IDENTITY_TEST_SQL_DIR=/agent02/services/identity/database/schema
run_test "$current" /agent02/services/dsh/backend/internal/customercart \
  /agent02/bin/dsh-customercart.test '^TestIsolatedRealIdentityAndCheckoutIntent$' 'TestIsolatedRealIdentityAndCheckoutIntent' \
  -e BTHWANI_ISOLATED_TEST_MODE=true \
  -e BTHWANI_DSH_TEST_CONTAINER=bthwani-ci-dsh-orderability-pg \
  -e BTHWANI_DSH_TEST_DATABASE_URL="postgres://bthwani_dsh_orderability_owner:${ci_password}@127.0.0.1:5432/bthwani_dsh_orderability_test?sslmode=disable" \
  -e BTHWANI_JOINED_IDENTITY_DATABASE_URL="postgres://bthwani_identity_joined_owner:${ci_password}@127.0.0.1:5432/bthwani_identity_joined_test?sslmode=disable" \
  -e BTHWANI_IDENTITY_TEST_BINARY=/agent02/bin/identity \
  -e BTHWANI_IDENTITY_TEST_SQL_DIR=/agent02/services/identity/database/schema
finish_stage

start_stage bthwani-ci-dsh-captain-pg bthwani_dsh_captain_owner bthwani_dsh_captain_test captain
provision_joined_identity bthwani_dsh_captain_test bthwani_dsh_captain_owner
run_test "$current" /agent02/services/identity/backend/internal/session \
  /agent02/bin/identity-session.test '^TestCaptainIdentityVerifiedAdmissionRealPostgres$' 'TestCaptainIdentityVerifiedAdmissionRealPostgres' \
  -e BTHWANI_ISOLATED_TEST_MODE=true \
  -e BTHWANI_CAPTAIN_TEST_CONTAINER=bthwani-ci-dsh-captain-pg \
  -e BTHWANI_JOINED_IDENTITY_DATABASE_URL="postgres://bthwani_identity_joined_owner:${ci_password}@127.0.0.1:5432/bthwani_identity_joined_test?sslmode=disable"
run_test "$current" /agent02/services/dsh/backend/internal/captainstanding \
  /agent02/bin/dsh-captainstanding.test \
  '^(TestCaptainStandingRealPostgresOwnerLifecycle|TestCaptainJoinedRealHTTPAndPostgres|TestCaptainInterestIsolatedPostgresDurability)$' 'TestCaptainStandingRealPostgresOwnerLifecycle,TestCaptainJoinedRealHTTPAndPostgres,TestCaptainInterestIsolatedPostgresDurability' \
  -e BTHWANI_ISOLATED_TEST_MODE=true -e BTHWANI_CAPTAIN_JOINED_HTTP_TEST=true \
  -e BTHWANI_CAPTAIN_TEST_CONTAINER=bthwani-ci-dsh-captain-pg \
  -e BTHWANI_JOINED_IDENTITY_DATABASE_URL="postgres://bthwani_identity_joined_owner:${ci_password}@127.0.0.1:5432/bthwani_identity_joined_test?sslmode=disable" \
  -e BTHWANI_CAPTAIN_TEST_DATABASE_URL="postgres://bthwani_dsh_captain_owner:${ci_password}@127.0.0.1:5432/bthwani_dsh_captain_test?sslmode=disable"
finish_stage

start_stage bthwani-ci-identity-operator-pg bthwani_identity_operator_owner bthwani_identity_operator_test identity
run_test "$current" /agent02/services/identity/backend/internal/session \
  /agent02/bin/identity-session.test '^TestOperatorPermissionManagementRealPostgresAndHTTP$' 'TestOperatorPermissionManagementRealPostgresAndHTTP' \
  -e BTHWANI_ISOLATED_TEST_MODE=true -e BTHWANI_OPERATOR_ADMIN_TEST=true \
  -e BTHWANI_OPERATOR_TEST_CONTAINER=bthwani-ci-identity-operator-pg \
  -e BTHWANI_OPERATOR_TEST_DATABASE_URL="postgres://bthwani_identity_operator_owner:${ci_password}@127.0.0.1:5432/bthwani_identity_operator_test?sslmode=disable"
finish_stage

start_stage bthwani-ci-identity-webauthn-pg bthwani_identity_webauthn_owner bthwani_identity_webauthn_test identity
run_test "$current" /agent02/services/identity/backend/internal/session \
  /agent02/bin/identity-session.test \
  '^(TestOperatorPasskeyRealWebAuthnSignatureSQL|TestInitialOperatorBootstrapRealPostgresAndWebAuthn)$' \
  'TestOperatorPasskeyRealWebAuthnSignatureSQL,TestInitialOperatorBootstrapRealPostgresAndWebAuthn' \
  -e BTHWANI_ISOLATED_TEST_MODE=true -e BTHWANI_OPERATOR_PASSKEY_INTEGRATION=true \
  -e BTHWANI_OPERATOR_PASSKEY_CONTAINER=bthwani-ci-identity-webauthn-pg \
  -e BTHWANI_OPERATOR_PASSKEY_DATABASE_URL="postgres://bthwani_identity_webauthn_owner:${ci_password}@127.0.0.1:5432/bthwani_identity_webauthn_test?sslmode=disable"
finish_stage

start_stage bthwani-ci-dsh-merchant-pg bthwani_dsh_merchant_owner bthwani_dsh_merchant_test merchant
run_test "$current" /agent02/services/dsh/backend/internal/stores \
  /agent02/bin/dsh-stores.test '^(TestMerchantOwnedStoresRealPostgresAndHTTPReadback|TestMerchantStoreRegistrationIsolatedPostgresDurability|TestStoreRegistrationPolicyRealPostgresAuthorizationAndReconciliation|TestMerchantStoreProfileRealPostgres|TestOperatorPublicationReviewRealPostgres)$' 'TestMerchantOwnedStoresRealPostgresAndHTTPReadback,TestMerchantStoreRegistrationIsolatedPostgresDurability,TestStoreRegistrationPolicyRealPostgresAuthorizationAndReconciliation,TestMerchantStoreProfileRealPostgres,TestOperatorPublicationReviewRealPostgres' \
  -e BTHWANI_ISOLATED_TEST_MODE=true \
  -e BTHWANI_MERCHANT_TEST_CONTAINER=bthwani-ci-dsh-merchant-pg \
  -e BTHWANI_MERCHANT_TEST_DATABASE_URL="postgres://bthwani_dsh_merchant_owner:${ci_password}@127.0.0.1:5432/bthwani_dsh_merchant_test?sslmode=disable"
run_test "$current" /agent02/services/dsh/backend/internal/catalog \
  /agent02/bin/dsh-catalog.test '^(TestOperatorCatalogCategoriesRealPostgres|TestOperatorVerticalLifecycleRealPostgres)$' 'TestOperatorCatalogCategoriesRealPostgres,TestOperatorVerticalLifecycleRealPostgres' \
  -e BTHWANI_ISOLATED_TEST_MODE=true \
  -e BTHWANI_MERCHANT_TEST_CONTAINER=bthwani-ci-dsh-merchant-pg \
  -e BTHWANI_MERCHANT_TEST_DATABASE_URL="postgres://bthwani_dsh_merchant_owner:${ci_password}@127.0.0.1:5432/bthwani_dsh_merchant_test?sslmode=disable"
finish_stage

start_stage bthwani-ci-wlt-pg bthwani_wlt_owner bthwani_wlt_dev wallet
docker exec "$current" psql -X -q -v ON_ERROR_STOP=1 -U postgres -d postgres \
  -c "CREATE ROLE bthwani_dsh_regression_owner LOGIN NOINHERIT PASSWORD '$ci_password';" \
  -c "CREATE ROLE bthwani_identity_fixture LOGIN NOINHERIT PASSWORD '$ci_password';"
create_fixture_database bthwani_dsh_regression_test bthwani_dsh_regression_owner
create_fixture_database bthwani_identity_dev bthwani_identity_fixture
docker exec "$current" psql -X -q -v ON_ERROR_STOP=1 -U postgres -d bthwani_wlt_dev \
  -c "CREATE ROLE bthwani_wlt_runtime LOGIN NOINHERIT PASSWORD '$ci_password';" \
  -c "CREATE ROLE bthwani_wlt_sandbox LOGIN NOINHERIT PASSWORD '$ci_password';" \
  -c "GRANT CONNECT ON DATABASE bthwani_wlt_dev TO bthwani_wlt_runtime,bthwani_wlt_sandbox;"
start_wlt_provider
run_test "$current" /agent02/bin /agent02/bin/wlt-wallet.test \
  '^TestWalletOwnerPostgresAndIdentity$' 'TestWalletOwnerPostgresAndIdentity' \
  -e BTHWANI_ISOLATED_TEST_MODE=true -e WLT_OWNER_CI_TEST=true \
  -e BTHWANI_CI_DISPOSABLE_PASSWORD="$ci_password" \
  -e WLT_OWNER_TEST_PROVIDER_ORIGIN=http://127.0.0.1:8080
finish_wlt_provider
verify_wlt_restoration
finish_stage

[[ "$(git rev-parse --verify HEAD)" == "$revision" ]] || exit 1
verify_deferred_owner_tests coverage/go-deferred-tests.tsv coverage/go-fresh-tests.tsv "$measured_receipt" "$revision" || exit 1
mv -- "$measured_receipt" coverage/go-measured-tests.tsv

if [[ "$coverage_enabled" == yes ]]; then
  seal_owner_profiles "$scratch/profiles" "$coverage_sequence" "${coverage_receipts[@]}" || {
    echo 'Incomplete or altered isolated owner coverage inventory' >&2; exit 1;
  }
  mkdir -p coverage
  [[ ! -e coverage/owner-postgres && ! -L coverage/owner-postgres ]] || exit 1
  mv -- "$scratch/profiles" coverage/owner-postgres
  echo "OWNER_POSTGRES_COVERAGE_PASS profiles=$coverage_sequence"
fi
echo 'OWNER_POSTGRES_INTEGRATION_PASS network=none ephemeral_tmpfs=true durable_owner_readback=verified no_production_data=true'
)

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  main "$@"
fi
