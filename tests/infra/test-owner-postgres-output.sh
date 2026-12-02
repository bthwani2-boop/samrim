#!/usr/bin/env bash
# Verify CI owner-test output. The explicit development mode proves the local Compose model and lifecycle.
set -euo pipefail
cd "$(dirname "$0")/../.."
script="tests/infra/verify-owner-postgres-ci.sh"
resolve_compose_model() {
  command docker compose \
    --project-name bthwani-dev-model --env-file infra/.env.example \
    -f infra/compose.yaml --profile '*' config --no-path-resolution --format json
}

validate_compose_model() {
  jq -e '
    def exact_keys($names): keys == ($names | sort);
    def loopback_port($host; $target):
      (.ports | length) == 1 and
      .ports[0].host_ip == "127.0.0.1" and
      .ports[0].published == $host and .ports[0].target == $target and
      .ports[0].protocol == "tcp";
    def trust($name):
      .volumes == [{"type":"volume","source":($name+"-trust"),
        "target":("/run/"+$name+"-trust"),"read_only":true,"volume":{"nocopy":true}}];
    def ready($names):
      (.depends_on | exact_keys($names)) and
      all(.depends_on[]; .condition == "service_healthy" and .required == true);
    def owner($name; $port; $published; $dependencies):
      .image == ("bthwani/"+$name+":dev") and .pull_policy == "never" and .build == null and
      .user == "65532:65532" and .read_only == true and
      .cap_drop == ["ALL"] and .security_opt == ["no-new-privileges:true"] and
      (.networks | exact_keys(["api","database"])) and
      (.profiles // [] | length) == 0 and .entrypoint == null and .command == null and
      .environment.BTHWANI_ISOLATED_TEST_MODE == "true" and
      .environment.BTHWANI_ISOLATED_CONTAINER_MODE == "true" and
      ready($dependencies) and loopback_port($published;$port) and
      .healthcheck.test == ["CMD","wget","-q","-O","/dev/null",("http://127.0.0.1:"+($port|tostring)+"/health")];
    . as $model |
    (.services | exact_keys(["postgres","identity","dsh","wlt","mailpit","payment-mock"])) and
    all(.services[];
      .restart == "unless-stopped" and .build == null and
      .privileged != true and .network_mode == null and .pid == null and .ipc == null and
      .devices == null and .device_cgroup_rules == null and .cap_add == null and
      .volumes_from == null and .container_name == null and .extra_hosts == null and
      all(.volumes[]?; .type == "volume") and
      .logging.driver == "local" and .logging.options == {"max-file":"3","max-size":"10m"}) and
    (.networks | exact_keys(["api","database","payment-test"])) and
    .networks.database.internal == true and .networks["payment-test"].internal == true and
    .networks.api.driver == "bridge" and
    all(.networks | to_entries[]; .value.external != true and
      .value.name == ($model.name+"_"+.key)) and
    (.volumes | exact_keys(["postgres-data","identity-trust","dsh-trust","mailpit-trust"])) and
    all(.volumes | to_entries[]; .value == {"name":($model.name+"_"+.key),"external":true}) and
    (.secrets | exact_keys(["postgres_admin"])) and
    .secrets.postgres_admin == {"name":($model.name+"_postgres_admin"),"environment":"POSTGRES_ADMIN_PASSWORD"} and
    (.services.postgres |
      (.image | test("^postgis/postgis:18-3[.]7-alpine@sha256:[a-f0-9]{64}$")) and
      .build == null and (.profiles // [] | length) == 0 and
      (.ports // [] | length) == 0 and (.networks | exact_keys(["database"])) and
      .command == null and .entrypoint == null and
      .environment == {"POSTGRES_USER":"postgres","POSTGRES_DB":"postgres",
        "POSTGRES_PASSWORD_FILE":"/run/secrets/postgres_admin","POSTGRES_INITDB_ARGS":"--auth-local=peer --auth-host=scram-sha-256"} and
      .secrets == [{"source":"postgres_admin","target":"/run/secrets/postgres_admin"}] and
      .volumes == [{"type":"volume","source":"postgres-data","target":"/var/lib/postgresql","volume":{}}] and
      .healthcheck.test == ["CMD","pg_isready","-h","127.0.0.1","-U","postgres","-d","postgres"]) and
    (.services.identity |
      owner("identity";3302;"3201";["postgres"]) and trust("identity") and
      .environment.IDENTITY_ISOLATED_VERIFIER_TLS_CERT == "/run/identity-trust/server.pem" and
      .environment.IDENTITY_ISOLATED_VERIFIER_TLS_KEY == "/run/identity-trust/server-key.pem") and
    (.services.dsh |
      owner("dsh";8080;"3202";["postgres","identity"]) and trust("dsh") and
      .environment.REF_POSTGRES_DB == "bthwani_dsh_dev" and
      .environment.REF_POSTGRES_USER == "bthwani_dsh_runtime" and
      .environment.DSH_DB_HOST == "postgres" and
      .environment.DSH_IDENTITY_VERIFIER_URL == "https://identity:3343" and
      .environment.SSL_CERT_FILE == "/run/dsh-trust/identity-ca.pem") and
    (.services.wlt |
      owner("wlt";8080;"3203";["postgres","identity","dsh"]) and
      (.volumes // [] | length) == 0 and
      (.environment | exact_keys(["BTHWANI_ISOLATED_TEST_MODE","BTHWANI_ISOLATED_CONTAINER_MODE","WLT_DEV_LISTEN_ADDR","WLT_DATABASE_URL","WLT_IDENTITY_ORIGIN","WLT_DSH_ORIGIN"])) and
      .environment.WLT_DATABASE_URL != null and
      .environment.WLT_IDENTITY_ORIGIN == "http://identity:3302" and
      .environment.WLT_DSH_ORIGIN == "http://dsh:8080") and
    (.services.mailpit |
      .profiles == ["phone"] and (.image | test("^axllent/mailpit:[^@]+@sha256:[a-f0-9]{64}$")) and
      .build == null and (.networks | exact_keys(["api"])) and trust("mailpit") and
      loopback_port("3226";8025) and .command == ["--smtp-require-tls",
        "--smtp-tls-cert=/run/mailpit-trust/server.pem","--smtp-tls-key=/run/mailpit-trust/server-key.pem"]) and
    (.services["payment-mock"] | del(.logging,.restart) == {
      "profiles":["payment-test"],"image":"bthwani/payment-mock:dev",
      "pull_policy":"never","user":"1000:1000","cap_drop":["ALL"],
      "security_opt":["no-new-privileges:true"],"networks":{"payment-test":null},
      "command":null,"entrypoint":null})
  ' >/dev/null
}


# Derive the complete permitted live model from the validated serving model.
# Normalize only the native Compose no-op watch exec default.
validate_live_model() {
  jq -e --argjson base "$1" '
    def live_model:
      .name = "bthwani-live" |
      reduce ["identity","dsh","wlt"][] as $owner (.;
        .services[$owner].image = ("bthwani/"+$owner+":live") |
        .services[$owner].build = {
          "context":("../services/"+$owner),"dockerfile":"backend/Dockerfile","target":"live"
        } |
        .services[$owner].develop = {
          "watch":[{"path":("../services/"+$owner),"action":"rebuild"}]
        }) |
      .services.identity.environment.IDENTITY_LOCAL_OPERATOR_BOOTSTRAP_PROJECT = "bthwani-live" |
      .services.dsh.environment.DSH_LOCAL_DEVELOPMENT_PROJECT = "bthwani-live" |
      reduce ["identity","dsh","wlt","mailpit"][] as $owner (.;
        .services[$owner].ports[0].published |= ((tonumber+10)|tostring)) |
      .volumes |= with_entries(.value.name = ("bthwani-live_"+.key)) |
      .networks |= with_entries(.value.name = ("bthwani-live_"+.key)) |
      .secrets.postgres_admin.name = "bthwani-live_postgres_admin";
    reduce ["identity","dsh","wlt"][] as $owner (.;
      if .services[$owner].develop.watch[0].exec == {"command":null}
      then del(.services[$owner].develop.watch[0].exec)
      else . end) == ($base | live_model)
  ' >/dev/null
}
# Prove the actual canonical Compose database lifecycle on a disposable project.
# This is a test, never a retained-environment provisioner or runtime launcher.
verify_compose_postgres() (
  set -euo pipefail
  local password="$1" nonce project label volume first second bad inventory
  [[ "$password" =~ ^[a-f0-9]{64}$ ]] || exit 2
  nonce="$(od -An -N16 -tx1 /dev/urandom | tr -d '[:space:]')"
  [[ "$nonce" =~ ^[a-f0-9]{32}$ ]] || exit 2
  project="bthwani-compose-proof-$nonce"
  label="com.docker.compose.project=$project"
  volume="${project}_postgres-data"
  export POSTGRES_ADMIN_PASSWORD="$password"
  local -a compose=(docker compose --project-name "$project" --env-file infra/.env.example -f infra/compose.yaml)

  project_inventory() {
    # A denied/failed inventory is not an empty inventory.
    docker ps -aq --filter "label=$label" || return 1
    docker volume ls -q --filter "label=$label" || return 1
    docker network ls -q --filter "label=$label" || return 1
  }
  inventory="$(project_inventory)" || exit 2
  [[ -z "$inventory" ]] || exit 2

  clean_owned_project() {
    local resources item owner running
    resources="$(docker ps -aq --filter "label=$label")" || return 1
    for item in $resources; do
      owner="$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project"}}' "$item")" || return 1
      [[ "$owner" == "$project" ]] || return 1
      running="$(docker inspect --format '{{.State.Running}}' "$item")" || return 1
      if [[ "$running" == true ]]; then docker stop --time 30 "$item" >/dev/null || return 1; fi
      docker rm "$item" >/dev/null || return 1
    done
    resources="$(docker volume ls -q --filter "label=$label")" || return 1
    for item in $resources; do
      owner="$(docker volume inspect --format '{{index .Labels "com.docker.compose.project"}}' "$item")" || return 1
      [[ "$owner" == "$project" ]] || return 1
      docker volume rm "$item" >/dev/null || return 1
    done
    resources="$(docker network ls -q --filter "label=$label")" || return 1
    for item in $resources; do
      owner="$(docker network inspect --format '{{index .Labels "com.docker.compose.project"}}' "$item")" || return 1
      [[ "$owner" == "$project" ]] || return 1
      docker network rm "$item" >/dev/null || return 1
    done
    resources="$(project_inventory)" || return 1
    [[ -z "$resources" ]]
  }
  dispose_proof() {
    local status=$?
    trap - EXIT
    if ! clean_owned_project; then
      echo "COMPOSE_POSTGRES cleanup incomplete: $project" >&2
      exit 1
    fi
    if [[ "$status" != 0 ]]; then exit "$status"; fi
    echo "COMPOSE_POSTGRES_RUNTIME_PASS project=$project cleanup=verified"
  }
  trap dispose_proof EXIT
  echo "COMPOSE_POSTGRES isolated project=$project"
  if bad="$("${compose[@]}" up -d --no-build --no-deps --pull never postgres 2>&1)"; then
    echo 'COMPOSE_POSTGRES started without a provisioned data volume' >&2; exit 1
  fi
  if [[ "$bad" != *"external volume \"$volume\" not found"* ]]; then
    printf 'COMPOSE_POSTGRES unexpected refusal: %s\n' "$bad" >&2
    exit 1
  fi
  inventory="$(docker volume ls -q --filter "name=$volume")" || exit 1
  [[ -z "$inventory" ]]
  inventory="$("${compose[@]}" ps -aq postgres)" || exit 1
  [[ -z "$inventory" ]]
  [[ "$(docker volume create --label "$label" "$volume")" == "$volume" ]]
  "${compose[@]}" up -d --no-build --no-deps --pull never --wait --wait-timeout 180 postgres
  first="$("${compose[@]}" ps -q postgres)"
  [[ "$first" =~ ^[a-f0-9]{64}$ ]] || exit 1
  [[ "$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project"}}' "$first")" == "$project" &&
     "$(docker inspect --format '{{len .HostConfig.PortBindings}}' "$first")" == 0 ]] || exit 1
  [[ "$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/var/lib/postgresql"}}{{.Name}}{{end}}{{end}}' "$first")" == "$volume" ]]
  docker inspect --format '{{json .Config.Env}}' "$first" |
    jq -e 'all(.[]; startswith("POSTGRES_PASSWORD=") | not)' >/dev/null
  "${compose[@]}" exec -T postgres sh -ec 'test -s /run/secrets/postgres_admin'
  [[ "$("${compose[@]}" exec -T -e "PGPASSWORD=$password" postgres psql -X -qAt \
     -v ON_ERROR_STOP=1 -h 127.0.0.1 -U postgres -d postgres -c 'SELECT 1')" == 1 ]]
  if bad="$("${compose[@]}" exec -T -e PGPASSWORD=wrong-proof-credential postgres psql \
    -X -qAt -v ON_ERROR_STOP=1 -h 127.0.0.1 -U postgres -d postgres -c 'SELECT 1' 2>&1)"; then
    echo 'COMPOSE_POSTGRES accepted invalid credential' >&2; exit 1
  fi
  [[ "$bad" == *"password authentication failed"* ]]
  if bad="$("${compose[@]}" exec -T --user nobody postgres psql \
    -X -qAt -v ON_ERROR_STOP=1 -U postgres -d postgres -c 'SELECT 1' 2>&1)"; then
    echo 'COMPOSE_POSTGRES accepted a mismatched local operating-system user' >&2; exit 1
  fi
  [[ "$bad" == *"Peer authentication failed for user"* ]]
  [[ "$("${compose[@]}" exec -T --user postgres postgres psql -X -qAt -v ON_ERROR_STOP=1 \
    -U postgres -d postgres -c "SELECT count(*) FILTER (WHERE type='local') > 0 AND count(*) FILTER (WHERE type LIKE 'host%') > 0 AND bool_and(error IS NULL AND auth_method = CASE WHEN type='local' THEN 'peer' ELSE 'scram-sha-256' END) FROM pg_hba_file_rules")" == t ]]
  "${compose[@]}" exec -T --user postgres postgres psql -X -q -v ON_ERROR_STOP=1 -U postgres -d postgres \
    -c 'CREATE TABLE public.compose_proof(id integer PRIMARY KEY); INSERT INTO public.compose_proof VALUES (1);'
  # Exercise Docker's native restart manager on the disposable database.
  # The restart policy becomes active after a successful ten-second run.
  sleep 10
  [[ "$(docker inspect --format '{{.HostConfig.RestartPolicy.Name}}' "$first")" == unless-stopped ]]
  local before after deadline
  before="$(docker inspect --format '{{.RestartCount}}' "$first")"
  docker exec --user postgres "$first" sh -ec 'pg_ctl -D "$PGDATA" -m fast -W stop'
  deadline=$((SECONDS + 180))
  while :; do
    after="$(docker inspect --format '{{.RestartCount}} {{.State.Status}} {{.State.Health.Status}}' "$first")"
    if [[ "$after" == "$((before + 1)) running healthy" ]]; then break; fi
    if (( SECONDS >= deadline )); then
      echo "COMPOSE_POSTGRES automatic recovery failed: $after" >&2; exit 1
    fi
    sleep 2
  done
  [[ "$("${compose[@]}" ps -q postgres)" == "$first" ]]
  [[ "$("${compose[@]}" exec -T -e "PGPASSWORD=$password" postgres psql -X -qAt \
     -v ON_ERROR_STOP=1 -h 127.0.0.1 -U postgres -d postgres -c 'SELECT id FROM public.compose_proof')" == 1 ]]
  echo 'COMPOSE_POSTGRES_AUTOMATIC_RECOVERY_PASS same_container=1 retained_data=1'
  "${compose[@]}" up -d --no-build --no-deps --pull never --force-recreate --wait --wait-timeout 180 postgres
  second="$("${compose[@]}" ps -q postgres)"
  [[ "$second" =~ ^[a-f0-9]{64}$ && "$second" != "$first" ]]
  [[ "$("${compose[@]}" exec -T -e "PGPASSWORD=$password" postgres psql -X -qAt \
     -v ON_ERROR_STOP=1 -h 127.0.0.1 -U postgres -d postgres -c 'SELECT id FROM public.compose_proof')" == 1 ]]
  # Only the disposable project is selected. Compose must leave its external volume to its owner.
  "${compose[@]}" down --volumes
  [[ "$(docker volume inspect --format '{{.Name}}' "$volume")" == "$volume" ]]
)

if [[ $# -eq 1 && ( "$1" == --development-compose || "$1" == --development-model ) ]]; then
  if [[ "$(docker context show)" != bthwani-lenovo ||
        "$(docker context inspect bthwani-lenovo --format '{{.Endpoints.docker.Host}}')" != ssh://bthwani-docker ]]; then
    echo 'Local Compose proof requires the approved Lenovo Docker context' >&2
    exit 2
  fi
  # Exercise the native local Compose model and its security boundaries.
  model="$(resolve_compose_model)"
  # Retired environment revision inputs cannot alter the serving model.
  alternate="$(env BTHWANI_BUILD_SHA=invalid BTHWANI_IDENTITY_BUILD_SHA=invalid \
    BTHWANI_DSH_BUILD_SHA=invalid BTHWANI_WLT_BUILD_SHA=invalid \
    BTHWANI_PAYMENT_MOCK_BUILD_SHA=invalid bash -c \
    'docker compose --project-name bthwani-dev-model --env-file infra/.env.example -f infra/compose.yaml --profile "*" config --no-path-resolution --format json')"
  printf '%s\n' "$model" "$alternate" | jq -es '.[0] == .[1]' >/dev/null
  echo 'COMPOSE_NO_REVISION_ENV_PASS'
  validate_compose_model <<< "$model" || {
    echo 'COMPOSE_POLICY rejected the canonical native model' >&2; exit 1;
  }
  mutations=(
    '.services.postgres.restart = "no"'
    '.services.identity.restart = "no"'
    '.services.dsh.restart = "on-failure"'
    '.services.wlt.restart = "always"'
    '.services.mailpit.restart = "no"'
    '.services["payment-mock"].restart = "no"'
    '.services.extra = .services.postgres'
    'del(.services.wlt)'
    '.services.postgres.image = "postgis/postgis:18-3.7"'
    '.services.postgres.ports = [{"target":5432,"published":"5432","host_ip":"0.0.0.0"}]'
    '.services.postgres.environment.POSTGRES_HOST_AUTH_METHOD = "trust"'
    '.services.postgres.environment.POSTGRES_INITDB_ARGS = "--auth-local=trust --auth-host=scram-sha-256"'
    '.services.identity.user = "0:0"'
    '.services.dsh.read_only = false'
    '.services.dsh.privileged = true'
    '.services.identity.network_mode = "host"'
    '.services.dsh.cap_add = ["SYS_ADMIN"]'
    '.services.dsh.build = {"context":"../../other"}'
    '.services.wlt.image = "bthwani/wlt:latest"'
    '.services.wlt.image = "bthwani/identity:dev"'
    '.services["payment-mock"].build = {"context":"."}'
    '.services["payment-mock"].image = "bthwani/payment-mock:latest"'
    '.services["payment-mock"].user = "0:0"'
    'del(.services["payment-mock"].user)'
    'del(.services["payment-mock"].cap_drop)'
    '.services["payment-mock"].cap_drop = ["NET_RAW"]'
    'del(.services["payment-mock"].security_opt)'
    '.services["payment-mock"].security_opt = ["no-new-privileges:false"]'
    '.services["payment-mock"].entrypoint = ["unexpected"]'
    '.services["payment-mock"].command = ["unexpected"]'
    '.services["payment-mock"].environment = {"JAVA_OPTS":"unexpected"}'
    '.services["payment-mock"].ports = [{"target":8080,"published":"8080","host_ip":"127.0.0.1"}]'
    '.services["payment-mock"].volumes = [{"type":"volume","source":"postgres-data","target":"/data"}]'
    '.services.dsh.volumes[0].read_only = false'
    '.services.identity.volumes += [{"type":"bind","source":"/var/run/docker.sock","target":"/var/run/docker.sock"}]'
    'del(.volumes["postgres-data"].external)'
    'del(.volumes["identity-trust"].external)'
    '.volumes["dsh-trust"].name = "another-project_dsh-trust"'
    'del(.volumes["mailpit-trust"].external)'
    'del(.services["payment-mock"].profiles)'
    '.services["payment-mock"].networks = {"database":null}'
    '.services.mailpit.profiles = []'
    'del(.services.wlt.depends_on.identity)'
    '.services.dsh.command = ["-mode=bootstrap"]'
    '.services.dsh.environment.REF_POSTGRES_USER = "postgres"'
    '.services.dsh.environment.DSH_IDENTITY_VERIFIER_URL = "http://identity:3302"'
    '.services.postgres.environment.POSTGRES_PASSWORD = "synthetic-fixture"'
  )
  for mutation in "${mutations[@]}"; do
    modified="$(jq -c "$mutation" <<< "$model")"
    if validate_compose_model <<< "$modified"; then
      echo "COMPOSE_POLICY admitted prohibited mutation: $mutation" >&2
      exit 1
    fi
  done
  echo "COMPOSE_POLICY_PASS positive=1 negative=${#mutations[@]}"
  live="$(docker compose --project-name bthwani-live --env-file infra/.env.example -f infra/compose.yaml -f infra/compose.live.yaml --profile "*" config --no-path-resolution --format json)"
  validate_live_model "$model" <<< "$live"
  live_mutations=(
    '.name = "bthwani-dev"'
    '.volumes["postgres-data"].name = "bthwani-dev_postgres-data"'
    '.networks.database.name = "bthwani-dev_database"'
    '.services.identity.image = "bthwani/identity:dev"'
    '.services.dsh.build.target = "committed"'
    '.services.wlt.develop.watch[0].path = "../services/dsh"'
    '.services.identity.ports[0].published = "3201"'
    '.services.dsh.environment.DSH_DB_HOST = "retained"'
    '.services.postgres.develop.watch = [{"action":"rebuild","path":"."}]'
    'del(.services.identity.environment.IDENTITY_LOCAL_OPERATOR_BOOTSTRAP_PROJECT)'
    '.services.identity.environment.IDENTITY_LOCAL_OPERATOR_BOOTSTRAP_PROJECT = "bthwani-dev"'
    'del(.services.dsh.environment.DSH_LOCAL_DEVELOPMENT_PROJECT)'
    '.services.dsh.environment.DSH_LOCAL_DEVELOPMENT_PROJECT = "bthwani-dev"'
    '.services.wlt.environment.UNEXPECTED = "enabled"'
    '.services.dsh.build.args = {"UNEXPECTED":"enabled"}'
    '.services.wlt.develop.watch[0].ignore = ["backend/"]'
    '.services.identity.develop.watch[0].exec = {"command":["unexpected"]}'
    '.services.mailpit.ports[0].protocol = "udp"'
    '.secrets.postgres_admin.name = "bthwani-dev_postgres_admin"'
  )
  for mutation in "${live_mutations[@]}"; do
    modified="$(jq -c "$mutation" <<< "$live")"
    if validate_live_model "$model" <<< "$modified"; then
      echo "LIVE_MODEL admitted prohibited mutation: $mutation" >&2
      exit 1
    fi
  done
  echo "LIVE_MODEL_PASS positive=1 negative=${#live_mutations[@]}"
  unset live live_mutations
  if [[ "$1" == --development-model ]]; then exit 0; fi
  unset model modified mutation mutations
  local_password="$(od -An -N32 -tx1 /dev/urandom | tr -d '[:space:]')"
  verify_compose_postgres "$local_password"
  exit
fi
if [[ $# -ne 0 ]]; then
  echo "Usage: test-owner-postgres-output.sh [--development-compose|--development-model]" >&2
  exit 2
fi

# Source the actual runner; importing must not start Docker, SQL or Go.
source "$script"
declare -f run_test >/dev/null


docker() {
  if [[ "$1" == cp ]]; then
    [[ "${FAKE_COPY_EXIT:-0}" == 0 ]] || return "$FAKE_COPY_EXIT"
    printf '%s\n' "${FAKE_PROFILE:-}" > "$3"
    return 0
  fi
  if [[ "${coverage_enabled:-no}" == yes ]]; then
    [[ " $* " == *" -test.coverprofile=/tmp/dummy.test-$coverage_sequence.out "* ]] || return 1
  fi
  printf '%s\n' "${FAKE_OWNER_OUTPUT:-}"
  return "${FAKE_OWNER_EXIT:-0}"
}

case_output() {
  local label="$1" should_pass="$2" fake_output="$3"
  local fake_exit="${4:-0}" actual=0
  FAKE_OWNER_OUTPUT="$fake_output"
  FAKE_OWNER_EXIT="$fake_exit"
  if run_test fake-pg /tmp /tmp/dummy.test '^(TestFirst|TestSecond)$' 'TestFirst,TestSecond' > /dev/null 2>&1; then
    actual=0
  else
    actual=$?
  fi
  if [[ "$should_pass" == pass && "$actual" -ne 0 ]] ||
     [[ "$should_pass" == fail && "$actual" -eq 0 ]]; then
    echo "OWNER_TEST_OUTPUT_GATE_FAIL scenario=$label exit=$actual wanted=$should_pass" >&2
    return 1
  fi
}

case_output complete pass $'=== RUN   TestFirst\n--- PASS: TestFirst (0.01s)\n=== RUN   TestSecond\n--- PASS: TestSecond (0.01s)\nPASS'
case_output missing fail $'=== RUN   TestFirst\n--- PASS: TestFirst (0.01s)\nPASS'
case_output skipped fail $'=== RUN   TestFirst\n--- PASS: TestFirst (0.01s)\n=== RUN   TestSecond\n--- SKIP: TestSecond (0.00s)\nPASS'
case_output wrong_test fail $'=== RUN   TestFirst\n--- PASS: TestFirst (0.01s)\n=== RUN   TestThird\n--- PASS: TestThird (0.01s)\nPASS'
case_output failed_test fail $'=== RUN   TestFirst\n--- PASS: TestFirst (0.01s)\n=== RUN   TestSecond\n--- FAIL: TestSecond (0.01s)\nFAIL'
case_output failing_exit fail $'=== RUN   TestFirst\n--- PASS: TestFirst (0.01s)\n=== RUN   TestSecond\n--- PASS: TestSecond (0.01s)\nPASS' 1
case_output duplicate_test fail $'=== RUN   TestFirst\n--- PASS: TestFirst (0.01s)\n=== RUN   TestFirst\n--- PASS: TestFirst (0.01s)\nPASS'
case_output contradictory_terminal fail $'--- PASS: TestFirst (0.01s)\n--- PASS: TestSecond (0.01s)\nPASS\nFAIL'
case_output duplicate_terminal fail $'--- PASS: TestFirst (0.01s)\n--- PASS: TestSecond (0.01s)\nPASS\nPASS'
case_output unexpected_extra fail $'--- PASS: TestFirst (0.01s)\n--- PASS: TestSecond (0.01s)\n--- PASS: TestThird (0.01s)\nPASS'
case_output nested pass $'=== RUN   TestFirst\n=== RUN   TestFirst/child\n--- PASS: TestFirst (0.01s)\n    --- PASS: TestFirst/child (0.01s)\n=== RUN   TestSecond\n--- PASS: TestSecond (0.01s)\nPASS'
case_output parallel pass $'=== RUN   TestFirst\n=== PAUSE TestFirst\n=== RUN   TestSecond\n=== PAUSE TestSecond\n=== CONT  TestSecond\n--- PASS: TestSecond (0.01s)\n=== CONT  TestFirst\n--- PASS: TestFirst (0.01s)\nPASS'
case_output no_run fail $'--- PASS: TestFirst (0.01s)\n--- PASS: TestSecond (0.01s)\nPASS'
case_output premature_terminal fail $'PASS\n=== RUN   TestFirst\n--- PASS: TestFirst (0.01s)\n=== RUN   TestSecond\n--- PASS: TestSecond (0.01s)'
case_output unexpected_run fail $'=== RUN   TestThird\n=== RUN   TestFirst\n--- PASS: TestFirst (0.01s)\n=== RUN   TestSecond\n--- PASS: TestSecond (0.01s)\nPASS'
case_output duplicate_run fail $'=== RUN   TestFirst\n=== RUN   TestFirst\n--- PASS: TestFirst (0.01s)\n=== RUN   TestSecond\n--- PASS: TestSecond (0.01s)\nPASS'
case_output unfinished_child fail $'=== RUN   TestFirst\n=== RUN   TestFirst/child\n--- PASS: TestFirst (0.01s)\n=== RUN   TestSecond\n--- PASS: TestSecond (0.01s)\nPASS'
case_output orphan_child fail $'=== RUN   TestFirst\n--- PASS: TestFirst (0.01s)\n    --- PASS: TestFirst/child (0.01s)\n=== RUN   TestSecond\n--- PASS: TestSecond (0.01s)\nPASS'
case_output paused_without_resume fail $'=== RUN   TestFirst\n=== PAUSE TestFirst\n--- PASS: TestFirst (0.01s)\n=== RUN   TestSecond\n--- PASS: TestSecond (0.01s)\nPASS'
case_output slash_name pass $'=== RUN   TestFirst\n=== RUN   TestFirst/https://identity.example\n--- PASS: TestFirst (0.01s)\n    --- PASS: TestFirst/https://identity.example (0.01s)\n=== RUN   TestSecond\n--- PASS: TestSecond (0.01s)\nPASS'
echo 'OWNER_TEST_OUTPUT_GATE_PASS positive=4 negative=16'

# These are tests of report admission, never measured coverage evidence.
scratch="$(mktemp -d)"
trap 'rm -rf -- "$scratch"' EXIT
mkdir "$scratch/profiles"
coverage_enabled=yes
coverage_sequence=0
coverage_receipts=()
FAKE_PROFILE=$'mode: atomic\nexample.invalid/fixture.go:1.1,1.2 1 1'
complete=$'=== RUN   TestFirst\n--- PASS: TestFirst (0.01s)\n=== RUN   TestSecond\n--- PASS: TestSecond (0.01s)\nPASS'
case_output measured pass "$complete"
[[ -s "$scratch/profiles/dummy.test-1.out" ]]
FAKE_PROFILE=$'mode: atomic\nexample.invalid/fixture.go:1.1,1.2 1 0'
case_output empty_hits fail "$complete"
FAKE_PROFILE=$'mode: set\nexample.invalid/fixture.go:1.1,1.2 1 1'
case_output invalid_mode fail "$complete"
FAKE_PROFILE=''
case_output empty_profile fail "$complete"
FAKE_COPY_EXIT=1
case_output missing_profile fail "$complete"
FAKE_COPY_EXIT=0
case_output skipped_report fail $'--- SKIP: TestFirst (0.00s)\nPASS'
[[ ! -e "$scratch/profiles/dummy.test-6.out" ]]
FAKE_PROFILE=$'mode: atomic\nnot-a-go-source-location 1 1'
case_output malformed_location fail "$complete"
FAKE_PROFILE=$'mode: atomic\nexample.invalid/fixture.go:2.1,1.2 1 1'
case_output reversed_location fail "$complete"
FAKE_PROFILE=$'mode: atomic\nexample.invalid/fixture.go:0.1,1.2 1 1'
case_output zero_coordinate fail "$complete"
FAKE_PROFILE=$'mode: atomic\nexample.invalid/fixture.go:1.1,1.2 0 1'
case_output no_measured_statements fail "$complete"
[[ "$(find "$scratch/profiles" -maxdepth 1 -type f | wc -l | tr -d '[:space:]')" == 1 ]]
# Only the successful native measurement may contribute a receipt.
[[ "${#coverage_receipts[@]}" -eq 1 ]]
profile="$scratch/profiles/dummy.test-1.out"
receipt="$scratch/profiles/reports.sha256"
reject_seal() {
  if seal_owner_profiles "$scratch/profiles" "$@" >/dev/null 2>&1; then
    echo 'OWNER_COVERAGE_SEAL admitted invalid inventory' >&2; return 1
  fi
  [[ ! -e "$receipt" ]]
}
reject_seal 2 "${coverage_receipts[@]}"
cp "$profile" "$scratch/saved.out"
rm -- "$profile"
reject_seal 1 "${coverage_receipts[@]}"
cp "$scratch/saved.out" "$profile"
printf 'changed\n' >> "$profile"
reject_seal 1 "${coverage_receipts[@]}"
cp "$scratch/saved.out" "$profile"
cp "$profile" "$scratch/profiles/extra.out"
reject_seal 1 "${coverage_receipts[@]}"
reject_seal 2 "${coverage_receipts[@]}" "${coverage_receipts[@]}"
rm -- "$scratch/profiles/extra.out"
seal_owner_profiles "$scratch/profiles" 1 "${coverage_receipts[@]}"
(cd "$scratch/profiles" && sha256sum --check --strict reports.sha256)
[[ "$(cat "$receipt")" == "${coverage_receipts[0]}" ]]
if seal_owner_profiles "$scratch/profiles" 1 "${coverage_receipts[@]}"; then
  echo 'OWNER_COVERAGE_SEAL overwrote native receipt' >&2; exit 1
fi
coverage_enabled=no
echo 'OWNER_COVERAGE_ADMISSION_GATE_PASS positive=1 negative=9'
echo 'OWNER_COVERAGE_SEAL_PASS positive=1 negative=6'

# Both disposable proof runners must reconcile the same strict inventory
# admission with the complete native package (not a self-filtered list).
declare -f accept_owner_inventory >/dev/null || {
  echo 'Missing shared complete owner inventory admission' >&2; exit 1;
}
accept_owner_inventory 'TestFirst,TestSecond' <<< $'TestSecond\nTestFirst'
accept_owner_inventory 'TestFirst,TestSecond' <<< $'TestFirst\nTestSecond\nok\tgithub.com/example/owner\t0.01s'
reject_inventory() {
  if accept_owner_inventory "$1" <<< "$2" >/dev/null 2>&1; then
    echo "OWNER_TEST_INVENTORY admitted $3" >&2; exit 1
  fi
}
reject_inventory 'TestFirst,TestSecond' 'TestFirst' missing
reject_inventory 'TestFirst,TestSecond' $'TestFirst\nTestSecond\nTestThird' unexpected
reject_inventory 'TestFirst,TestSecond' $'TestFirst\nTestSecond\nTestSecond' duplicate
reject_inventory 'TestFirst,TestFirst' 'TestFirst' duplicate_declaration
reject_inventory 'TestFirst,TestSecond' '' empty
reject_inventory 'TestFirst,TestSecond' $'TestFirst\nTestSecond\nFAIL' failed_listing
reject_inventory 'TestFirst,TestSecond' $'TestFirst\nTestSecond\nTestThird extra' malformed_listing
echo 'OWNER_TEST_INVENTORY_GATE_PASS positive=2 negative=7'
listed="$(cd services/dsh/backend && GOTOOLCHAIN=local GOWORK=off go test ./internal/discovery -list '^Test')"
accept_owner_inventory "$discovery_expected" <<< "$listed"
[[ "$discovery_pattern" == '^Test' ]]
echo 'DISCOVERY_OWNER_TEST_INVENTORY_PASS'
case_output unexpected_after_complete fail $'=== RUN   TestFirst\n--- PASS: TestFirst (0.01s)\n=== RUN   TestSecond\n--- PASS: TestSecond (0.01s)\n=== RUN   TestThird\n--- PASS: TestThird (0.01s)\nPASS'


# Exact snapshot admission is separate from actual PostgreSQL proof.
declare -f assert_wlt_snapshot_equal >/dev/null
original="$scratch/wlt-source.jsonl"
restored="$scratch/wlt-restored.jsonl"
printf '%s\n' '{"relation":"proposal","rows":[{"version":1,"amount":9007199254740993}]}' \
  '{"relation":"matrix","rows":[{"version":1}]}' > "$original"
cp -- "$original" "$restored"
assert_wlt_snapshot_equal "$original" "$restored" exact
reject_snapshot() {
  if assert_wlt_snapshot_equal "$original" "$restored" "$1" >/dev/null 2>&1; then
    echo "WLT_SNAPSHOT_GATE admitted $1" >&2
    return 1
  fi
}
head -n 1 "$original" > "$restored"
reject_snapshot missing_relation
cp -- "$original" "$restored"
printf '%s\n' '{"relation":"extra","rows":[]}' >> "$restored"
reject_snapshot extra_relation
sed 's/9007199254740993/9007199254740992/' "$original" > "$restored"
reject_snapshot changed_exact_amount
sed 's/"version":1/"version":2/' "$original" > "$restored"
reject_snapshot changed_version
: > "$restored"
reject_snapshot empty_snapshot
rm -- "$restored"
reject_snapshot missing_snapshot
echo 'WLT_COMPLETE_SNAPSHOT_GATE_PASS positive=1 negative=6'
