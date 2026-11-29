#!/usr/bin/env bash
# Verify the CI owner-test output gate without Docker, network or SQL access.
set -euo pipefail
cd "$(dirname "$0")/../.."
script="tests/infra/verify-owner-postgres-ci.sh"
# Source the actual runner; importing must not start Docker, SQL or Go.
source "$script"
declare -f run_test >/dev/null


# Exercise the real native model boundary before replacing Docker with the
# existing output-only fixture below. A syntactically valid unsafe model must
# fail the same production CI admission that selects the PostgreSQL image.
revision="$(git rev-parse --verify HEAD)"
model="$(resolve_compose_model "$revision")"
# A scoped image revision must never change another service's resolved model.
# The full-candidate CI input remains a deliberate common default.
alternate="$(printf '%040d' 1)"
[[ "$alternate" != "$revision" ]]
for service in identity dsh wlt payment-mock; do
  variable="BTHWANI_$(tr '[:lower:]-' '[:upper:]_' <<< "$service")_BUILD_SHA"
  scoped="$(env "$variable=$alternate" BTHWANI_BUILD_SHA="$revision" docker compose \
    --project-name bthwani-ci-model --env-file infra/.env.example \
    -f infra/compose.yaml --profile '*' config --no-path-resolution --format json)"
  printf '%s\n' "$model" "$scoped" | jq -es --arg service "$service" --arg sha "$alternate" '
      .[1].services[$service].image == ("bthwani/"+$service+":"+$sha) and
      .[1].services[$service].build.args.BTHWANI_BUILD_SHA == $sha and
      (map(del(.services[$service].image,.services[$service].build.args.BTHWANI_BUILD_SHA)) |
       .[0] == .[1])
    ' >/dev/null || {
      echo "COMPOSE_SCOPED_REVISION failed: $service" >&2; exit 1;
    }
done
# Local selective builds require no common candidate default, but every
# service must have an explicitly supplied revision.
local_model="$(env BTHWANI_BUILD_SHA= BTHWANI_IDENTITY_BUILD_SHA="$revision" \
  BTHWANI_DSH_BUILD_SHA="$revision" BTHWANI_WLT_BUILD_SHA="$alternate" \
  BTHWANI_PAYMENT_MOCK_BUILD_SHA="$revision" docker compose \
  --project-name bthwani-ci-model --env-file infra/.env.example \
  -f infra/compose.yaml --profile '*' config --no-path-resolution --format json)"
jq -e --arg sha "$alternate" '.services.wlt.image == ("bthwani/wlt:"+$sha)' <<< "$local_model" >/dev/null
if env BTHWANI_BUILD_SHA= BTHWANI_IDENTITY_BUILD_SHA="$revision" \
    BTHWANI_DSH_BUILD_SHA="$revision" BTHWANI_WLT_BUILD_SHA= \
    BTHWANI_PAYMENT_MOCK_BUILD_SHA="$revision" docker compose \
    --project-name bthwani-ci-model --env-file infra/.env.example \
    -f infra/compose.yaml --profile '*' config --quiet >/dev/null 2>&1; then
  echo 'COMPOSE_SCOPED_REVISION accepted missing WLT revision' >&2; exit 1
fi
echo 'COMPOSE_SCOPED_REVISION_PASS services=4 explicit_local=1 missing_revision_denied=1'
validate_compose_model "$revision" <<< "$model" || {
  echo 'COMPOSE_POLICY rejected the canonical native model' >&2; exit 1;
}
mutations=(
  '.services.extra = .services.postgres'
  'del(.services.wlt)'
  '.services.postgres.image = "postgres:18"'
  '.services.postgres.ports = [{"target":5432,"published":"5432","host_ip":"0.0.0.0"}]'
  '.services.postgres.environment.POSTGRES_HOST_AUTH_METHOD = "trust"'
  '.services.identity.user = "0:0"'
  '.services.dsh.read_only = false'
  '.services.dsh.privileged = true'
  '.services.identity.network_mode = "host"'
  '.services.dsh.cap_add = ["SYS_ADMIN"]'
  '.services.dsh.build.context = "../../other"'
  '.services.wlt.image = "bthwani/wlt:latest"'
  '.services.wlt.build.args.BTHWANI_BUILD_SHA = "latest"'
  'del(.services["payment-mock"].build.args)'
  '.services["payment-mock"].build.args.BTHWANI_BUILD_SHA = "latest"'
  '.services.dsh.volumes[0].read_only = false'
  '.services.identity.volumes += [{"type":"bind","source":"/var/run/docker.sock","target":"/var/run/docker.sock"}]'
  '.volumes["postgres-data"].external = true'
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
  if validate_compose_model "$revision" <<< "$modified"; then
    echo "COMPOSE_POLICY admitted prohibited mutation: $mutation" >&2
    exit 1
  fi
done
echo "COMPOSE_POLICY_PASS positive=1 negative=${#mutations[@]}"
unset model modified mutation mutations revision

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
listed="$(cd services/dsh/backend && GOTOOLCHAIN=local GOWORK=off go test ./internal/dbscope -list '^Test')"
accept_owner_inventory "$dbscope_expected" <<< "$listed"
echo 'DBSCOPE_OWNER_TEST_INVENTORY_PASS'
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
