#!/usr/bin/env bash
# Disposable owner-backed PostgreSQL acceptance on an isolated CI runner only.
# No host ports, Docker networks, named volumes, retained schemas or real accounts.
# Sourcing defines the same native gates without initiating Docker, SQL or Go.
# The discovery stage runs every native top-level test in the package. The
# reviewed inventory is reconciled with an independent unfiltered Go listing
# by the existing CI gate, and the runtime requires every name to pass.
readonly discovery_pattern='^Test'
readonly discovery_expected='TestCityDirectoryRejectsOutOfContractQueriesBeforeOwnerRead,TestDiscoveryHealthFailsClosedWithoutOwner,TestFreshBaselineDeniedWithoutIsolatedOwnerOrCanonicalDirectory,TestFreshBaselineRejectsModifiedSourceBeforeDatabase,TestOwnerBackedActiveCityDirectory,TestOwnerBackedCaptainStandingFreshBaseline,TestOwnerBackedConcurrentReadsAndSafeFailures,TestOwnerBackedDiscoveryDemoSeed,TestOwnerBackedDiscoveryHealthRequiresInitializedSchema,TestOwnerBackedMarketplaceVisibility,TestOwnerBackedOfferEstimate,TestOwnerBackedOfferSearch,TestOwnerBackedOfferVisibilityAndCursorRecovery,TestOwnerBackedPersistentSyntheticRegistrationSeed,TestOwnerBackedPublicStoreOperationalStatus,TestOwnerBackedPublicVerticalDirectory,TestOwnerBackedStoreSearch,TestOwnerBackedSyntheticImportDeniesAlternateDatabase,TestOwnerBackedUnpublishedStoreRejectsOfferContinuation,TestOwnerBackedVerticalFilter,TestOwnerBootstrapFreshInstallsRealDSHAndRefusesReapply,TestOwnerBootstrapFreshRollsBackIncompleteSchema,TestOwnerScopedTransactionSearchPathResetsOnPooledConnection,TestPublicCursorCanonicalAdmission,TestPublicCursorOwnerHTTP,TestPublicCursorParameterAdmission,TestPublicDirectorySearchAdmission,TestPublicSearchScopeAndCompatibility,TestRegressionFixtureDatabaseAdmission'


readonly dbscope_expected='TestOwnerScopeAdmission,TestDedicatedDevelopmentDatabaseAndCartPrincipal,TestDedicatedDevelopmentRuntimePostgres,TestOwnerScopedTransactionSearchPathResetsOnPooledConnection,TestTransactionAdmissionFailureAndRecovery'

# Reconcile the reviewed set with the complete native test listing.
# Accept the optional go test package summary, not arbitrary output.
accept_owner_inventory() {
  LC_ALL=C awk -v expected="$1" '
    BEGIN {
      total=split(expected,names,",")
      if (total<1) bad=1
      for (i=1; i<=total; i++) {
        if (names[i] !~ /^Test[^[:space:],\/]+$/ || names[i] in wanted) bad=1
        wanted[names[i]]=1
      }
    }
    {sub(/\r$/, "")}
    /^Test[^[:space:],\/]+$/ {
      if (summary || !($0 in wanted) || $0 in seen) bad=1
      seen[$0]=1
      next
    }
    /^ok[[:space:]]+[^[:space:]]+[[:space:]]+([0-9]+(\.[0-9]+)?s|\(cached\))$/ {
      if (summary) bad=1
      summary=1
      next
    }
    {bad=1}
    END {
      for (name in wanted) if (!(name in seen)) bad=1
      exit bad ? 1 : 0
    }'
}

start_stage() {
  local name="$1" role="$2" db="$3"
  [[ -z "$current" ]] || { echo "Previous disposable DB still active" >&2; exit 1; }
  docker run --detach --rm --name "$name" --network none \
    --tmpfs /var/lib/postgresql:rw,size=536870912 \
    --label "com.bthwani.ci-run=$GITHUB_RUN_ID" \
    --env POSTGRES_HOST_AUTH_METHOD=trust \
    --env POSTGRES_USER=postgres --env POSTGRES_DB=postgres "$image" >/dev/null
  current="$name"
  [[ "$(docker inspect --format '{{.HostConfig.NetworkMode}}' "$name")" == "none" ]] || exit 1
  [[ "$(docker inspect --format '{{len .HostConfig.PortBindings}}' "$name")" == "0" ]] || exit 1
  if docker inspect --format '{{json .Mounts}}' "$name" | grep -q '"Type":"volume"'; then
    echo "Refusing persistent or anonymous Docker volume" >&2
    exit 1
  fi
  local ready=no
  for attempt in $(seq 1 45); do
    if docker exec "$name" pg_isready -q -U postgres -d postgres; then ready=yes; break; fi
    sleep 1
  done
  [[ "$ready" == yes ]] || { echo "Disposable PostgreSQL not ready" >&2; exit 1; }
  docker exec "$name" psql -X -q -v ON_ERROR_STOP=1 -U postgres -d postgres \
    -c "CREATE ROLE $role LOGIN PASSWORD '$ci_password';"
  docker exec "$name" psql -X -q -v ON_ERROR_STOP=1 -U postgres -d postgres \
    -c "CREATE DATABASE $db OWNER $role;"
  # The image's temporary init server accepts local Unix sockets before the
  # final TCP listener is ready. Prove the *target database and test role* over
  # the same loopback protocol that real owner binaries use; pg_isready alone
  # can report a bootstrap process that is about to restart.
  local tcp_ready=no
  for attempt in $(seq 1 45); do
    if [[ "$(docker exec -e PGPASSWORD="$ci_password" "$name" psql -X -A -t \
      -h 127.0.0.1 -p 5432 -U "$role" -d "$db" -v ON_ERROR_STOP=1 \
      -c 'SELECT 1' 2>/dev/null || true)" == "1" ]]; then
      tcp_ready=yes
      break
    fi
    sleep 1
  done
  [[ "$tcp_ready" == yes ]] || { echo "Final disposable PostgreSQL TCP database not ready" >&2; exit 1; }
  docker exec "$name" mkdir -p /agent02/bin \
    /agent02/services/identity/database \
    /agent02/services/identity/backend/internal/session \
    /agent02/services/dsh/database \
    /agent02/services/dsh/backend/internal/discovery \
    /agent02/services/dsh/backend/internal/storeavailability \
    /agent02/services/dsh/backend/internal/captainstanding \
    /agent02/services/dsh/backend/internal/employees \
    /agent02/services/dsh/backend/cmd/dsh
  docker cp services/identity/database/schema "$name:/agent02/services/identity/database/schema"
  docker cp services/dsh/database/schema "$name:/agent02/services/dsh/database/schema"
  for executable in identity-session.test identity dsh-discovery.test dsh-storeavailability.test dsh-captainstanding.test dsh-customercart.test dsh-employees.test dsh-employee-mount.test dsh; do
    docker cp "$scratch/$executable" "$name:/agent02/bin/$executable"
  done
  # Joined tests use only these fresh binaries and localhost within --network none.
  docker exec "$name" cp /agent02/bin/identity /agent02/services/dsh/backend/internal/captainstanding/identity-server
  docker exec "$name" cp /agent02/bin/dsh /agent02/services/dsh/backend/internal/captainstanding/dsh-server
  echo "ISOLATED_STAGE_READY name=$name database=$db network=none volumes=none"
}
finish_stage() {
  [[ -n "$current" ]] || exit 1
  docker rm -f "$current" >/dev/null
  current=""
}
# Admit the complete native Go verbose test lifecycle, not isolated PASS lines.
# Top-level selection is exact; each started subtest must also finish successfully.
accept_owner_output() {
  local expected="$1"
  LC_ALL=C awk -v expected="$expected" '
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
        if (names[i] !~ /^Test[^[:space:],\/]+$/ || names[i] in wanted) bad=1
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
    END {exit !(terminal && !bad && complete())}'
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

# The native producer records each validated report when it is collected.
# Seal the exact inventory without recreating the receipt from surviving files.
seal_owner_profiles() (
  local folder="$1" expected="$2"
  shift 2
  [[ "$expected" =~ ^[1-9][0-9]*$ && "$#" -eq "$expected" ]] || exit 1
  cd "$folder" || exit 1
  shopt -s nullglob dotglob
  local -a entries=(*)
  [[ "${#entries[@]}" -eq "$expected" ]] || exit 1
  local entry receipt name
  local -A recorded=()
  for receipt in "$@"; do
    [[ "$receipt" =~ ^[a-f0-9]{64}\ \*[A-Za-z0-9][A-Za-z0-9._-]*\.out$ ]] || exit 1
    name="${receipt:66}"
    [[ -z "${recorded[$name]+present}" ]] || exit 1
    recorded["$name"]=1
  done
  for entry in "${entries[@]}"; do
    [[ -f "$entry" && ! -L "$entry" && -n "${recorded[$entry]+present}" ]] || exit 1
  done
  local manifest
  manifest="$(printf '%s\n' "$@" | LC_ALL=C sort -k2,2)" || exit 1
  printf '%s\n' "$manifest" | sha256sum --check --strict --status - || exit 1
  set -o noclobber
  printf '%s\n' "$manifest" > reports.sha256
)

run_test() {
  local name="$1" dir="$2" binary="$3" pattern="$4" expected="$5" output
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
  if ! accept_owner_output "$expected" <<< "$output"; then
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
  for relation in customer_funding_journal customer_funding_entries customer_wallet_balances \
    customer_funding_history store_commercial_agreement_proposals store_commercial_agreement_decisions \
    commercial_agreement_review_states latest_commercial_agreement_reviews \
    order_payment_allocations order_payment_releases customer_wallet_availability customer_order_payment_readback; do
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
  capture_wlt_snapshot bthwani_wlt_test "$original"
  docker exec "$current" psql -X -q -v ON_ERROR_STOP=1 -U postgres -d postgres \
    -c "CREATE DATABASE bthwani_wlt_restore OWNER bthwani_wlt_owner;"
  docker exec "$current" pg_dump --format=custom --schema=wlt --no-owner \
    -U bthwani_wlt_owner -d bthwani_wlt_test --file=/tmp/wlt-owner.dump
  docker exec "$current" pg_restore --no-owner --exit-on-error --single-transaction \
    -U bthwani_wlt_owner -d bthwani_wlt_restore /tmp/wlt-owner.dump
  capture_wlt_snapshot bthwani_wlt_restore "$restored"
  capture_wlt_snapshot bthwani_wlt_test "$unchanged"
  assert_wlt_snapshot_equal "$original" "$unchanged" source-unchanged
  assert_wlt_snapshot_equal "$original" "$restored" complete-restore
  for db in bthwani_wlt_test bthwani_wlt_restore; do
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
    wlt_expect bthwani_wlt_reader "$db" proposal-reader-scope t \
      "SELECT NOT has_any_column_privilege('wlt.store_commercial_agreement_proposals','SELECT')
       AND NOT has_table_privilege('wlt.store_commercial_agreement_proposals','INSERT,UPDATE,DELETE,TRUNCATE')
       AND NOT has_function_privilege('wlt.append_commercial_agreement_proposal(text,bigint,text,text,text,text,integer,bigint,integer,text[],timestamptz,text,text)','EXECUTE');"
    wlt_expect bthwani_wlt_reader "$db" decision-reader-scope t \
      "SELECT NOT has_any_column_privilege('wlt.store_commercial_agreement_decisions','SELECT')
       AND NOT has_table_privilege('wlt.commercial_agreement_review_states','SELECT')
       AND NOT has_function_privilege('wlt.record_commercial_agreement_decision(text,bigint,text,text,text,text,text)','EXECUTE');"
    wlt_expect bthwani_wlt_command "$db" agreement-command-scope t \
      "SELECT has_table_privilege('wlt.latest_commercial_agreement_reviews','SELECT')
       AND NOT has_any_column_privilege('wlt.store_commercial_agreement_proposals','SELECT,INSERT,UPDATE')
       AND NOT has_any_column_privilege('wlt.store_commercial_agreement_decisions','SELECT,INSERT,UPDATE')
       AND has_function_privilege('wlt.append_commercial_agreement_proposal(text,bigint,text,text,text,text,integer,bigint,integer,text[],timestamptz,text,text)','EXECUTE')
       AND has_function_privilege('wlt.record_commercial_agreement_decision(text,bigint,text,text,text,text,text)','EXECUTE')
       AND NOT has_function_privilege('wlt.post_sandbox_customer_funding(text,text,bigint)','EXECUTE');"
    wlt_expect bthwani_wlt_owner "$db" reservation-history '4:4:9007199254741080:105' \
      "SELECT count(*) || ':' || count(r.checkout_id) || ':' || sum(h.wallet_yer) || ':' || sum(h.cash_yer)
       FROM wlt.order_payment_allocations h LEFT JOIN wlt.order_payment_releases r USING(checkout_id);"
    wlt_expect bthwani_wlt_reader "$db" reservation-reader-scope t \
      "SELECT NOT has_any_column_privilege('wlt.order_payment_allocations','SELECT')
       AND NOT has_any_column_privilege('wlt.order_payment_releases','SELECT')
       AND NOT has_function_privilege('wlt.allocate_order_payment(text,text,text,text,text,bigint,bigint)','EXECUTE')
       AND NOT has_function_privilege('wlt.release_order_payment(text,text,text,text)','EXECUTE')
       AND NOT has_function_privilege('wlt.available_order_wallet_yer(text)','EXECUTE');"
    wlt_expect bthwani_wlt_owner "$db" available-balance 'wallet-one:9007199254741062,wallet-two:58' \
      "SELECT string_agg(actor_id || ':' || wlt.available_order_wallet_yer(actor_id), ',' ORDER BY actor_id)
       FROM wlt.customer_wallet_balances;"
    wlt_expect bthwani_wlt_reader "$db" available-projection \
      'wallet-one:9007199254741062:9007199254741062,wallet-two:58:58' \
      "SELECT string_agg(actor_id || ':' || balance_yer || ':' || available_yer, ',' ORDER BY actor_id)
       FROM wlt.customer_wallet_availability;"
    wlt_expect bthwani_wlt_reader "$db" availability-reader-scope t \
      "SELECT has_table_privilege('wlt.customer_wallet_availability','SELECT')
       AND NOT has_any_column_privilege('wlt.customer_wallet_availability','UPDATE,INSERT')
       AND NOT has_any_column_privilege('wlt.order_payment_allocations','SELECT');"
    wlt_expect bthwani_wlt_reader "$db" balances 'wallet-one:9007199254741062,wallet-two:58' \
      "SELECT string_agg(actor_id || ':' || balance_yer, ',' ORDER BY actor_id) FROM wlt.customer_wallet_balances;"
    wlt_expect bthwani_wlt_reader "$db" exact-funding-history 'funding-0001:9007199254740993,funding-0003:57' \
      "SELECT string_agg(funding_id || ':' || amount_yer, ',' ORDER BY funding_id)
       FROM wlt.customer_funding_history WHERE actor_id='wallet-one' AND funding_id IN ('funding-0001','funding-0003');"
    wlt_expect bthwani_wlt_reader "$db" paging-journal '14' \
      "SELECT count(*) FROM wlt.customer_funding_history WHERE actor_id='wallet-one';"
    wlt_expect bthwani_wlt_owner "$db" provider-credit '1:17' \
      "SELECT count(*) || ':' || coalesce(sum(amount_yer),0) FROM wlt.customer_funding_journal
       WHERE provider_id='sandbox' AND provider_reference='cash-in-accepted-01' AND actor_id='wallet-two'
       AND amount_yer=17 AND currency='YER';"
    wlt_expect bthwani_wlt_owner "$db" provider-journal '2:0' \
      "SELECT count(*) || ':' || sum(CASE side WHEN 'debit' THEN amount_yer ELSE -amount_yer END)
       FROM wlt.customer_funding_entries WHERE funding_id='sandbox-cash-in-accepted-01';"
    wlt_expect_denied bthwani_wlt_reader "$db" private-journal 'SELECT provider_reference FROM wlt.customer_funding_journal;'
    wlt_expect bthwani_wlt_owner "$db" balanced-reversal-journal '8:0' \
      "SELECT count(*) || ':' || sum(CASE side WHEN 'debit' THEN amount_yer ELSE -amount_yer END)
       FROM wlt.customer_funding_entries WHERE funding_id IN ('sandbox-concurrent-credit','sandbox-interrupted-credit',
       'sandbox_reversal-concurrent-credit','sandbox_reversal-interrupted-credit');"
    wlt_expect bthwani_wlt_reader "$db" reversal-history 'sandbox-concurrent-credit:7,sandbox-interrupted-credit:9' \
      "SELECT string_agg(reverses_funding_id || ':' || amount_yer, ',' ORDER BY reverses_funding_id)
       FROM wlt.customer_funding_history WHERE actor_id='wallet-two' AND reverses_funding_id IS NOT NULL;"
  done
  wlt_expect_denied bthwani_wlt_sandbox bthwani_wlt_restore sandbox-post \
    "SELECT wlt.post_sandbox_customer_funding('restore-denial','wallet-two',9)"
  wlt_expect_denied bthwani_wlt_sandbox bthwani_wlt_restore sandbox-reversal \
    "SELECT wlt.reverse_sandbox_customer_funding('concurrent-credit','wallet-two')"
  capture_wlt_snapshot bthwani_wlt_restore "$restored"
  assert_wlt_snapshot_equal "$original" "$restored" denied-operations-left-state-unchanged
  echo 'WLT_DISPOSABLE_RESTORE_PASS real_postgresql=true complete_owner_snapshot=true restored_balance=true reader_scope=true'
}


# Admit the native Compose model, not a second YAML parser or image registry.
# This is the environment boundary shared by the disposable owner CI tests.
resolve_compose_model() {
  local revision="$1"
  [[ "$revision" =~ ^[a-f0-9]{40}$ ]] || return 2
  BTHWANI_BUILD_SHA="$revision" command docker compose \
    --project-name bthwani-ci-model --env-file infra/.env.example \
    -f infra/compose.yaml --profile '*' config --no-path-resolution --format json
}

validate_compose_model() {
  local revision="$1"
  jq -e --arg sha "$revision" '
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
      .image == ("bthwani/"+$name+":"+$sha) and .pull_policy == "never" and
      .build == {"context":("../services/"+$name),"dockerfile":"backend/Dockerfile",
        "args":{"BTHWANI_BUILD_SHA":$sha}} and
      .user == "65532:65532" and .read_only == true and
      .cap_drop == ["ALL"] and .security_opt == ["no-new-privileges:true"] and
      .restart == "no" and (.networks | exact_keys(["api","database"])) and
      (.profiles // [] | length) == 0 and .entrypoint == null and .command == null and
      .environment.BTHWANI_ISOLATED_TEST_MODE == "true" and
      .environment.BTHWANI_ISOLATED_CONTAINER_MODE == "true" and
      ready($dependencies) and loopback_port($published;$port) and
      .healthcheck.test == ["CMD","wget","-q","-O","/dev/null",("http://127.0.0.1:"+($port|tostring)+"/health")];
    . as $model |
    ($sha | test("^[a-f0-9]{40}$")) and
    (.services | exact_keys(["postgres","identity","dsh","wlt","mailpit","payment-mock"])) and
    all(.services[];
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
    all(.volumes | to_entries[]; .value == {"name":($model.name+"_"+.key)}) and
    (.secrets | exact_keys(["postgres_admin"])) and
    .secrets.postgres_admin == {"name":($model.name+"_postgres_admin"),"environment":"POSTGRES_ADMIN_PASSWORD"} and
    (.services.postgres |
      (.image | test("^postgres:18@sha256:[a-f0-9]{64}$")) and
      .build == null and (.profiles // [] | length) == 0 and
      (.ports // [] | length) == 0 and (.networks | exact_keys(["database"])) and
      .command == null and .entrypoint == null and .restart == "no" and
      .environment == {"POSTGRES_USER":"postgres","POSTGRES_DB":"postgres",
        "POSTGRES_PASSWORD_FILE":"/run/secrets/postgres_admin","POSTGRES_INITDB_ARGS":"--auth-host=scram-sha-256"} and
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
      .environment.WLT_TEST_IDENTITY_ORIGIN == "http://identity:3302" and
      .environment.WLT_TEST_DSH_ORIGIN == "http://dsh:8080") and
    (.services.mailpit |
      .profiles == ["phone"] and (.image | test("^axllent/mailpit:[^@]+@sha256:[a-f0-9]{64}$")) and
      .build == null and (.networks | exact_keys(["api"])) and trust("mailpit") and
      loopback_port("3226";8025) and .command == ["--smtp-require-tls",
        "--smtp-tls-cert=/run/mailpit-trust/server.pem","--smtp-tls-key=/run/mailpit-trust/server-key.pem"]) and
    (.services["payment-mock"] |
      .profiles == ["payment-test"] and .image == ("bthwani/payment-mock:"+$sha) and
      .pull_policy == "never" and
      .build == {"context":"../tests/infra/payment-mock","dockerfile":"Dockerfile",
        "args":{"BTHWANI_BUILD_SHA":$sha}} and
      (.networks | exact_keys(["payment-test"])) and
      (.ports // [] | length) == 0 and (.volumes // [] | length) == 0)
  ' >/dev/null
}


# Prove the actual canonical Compose database lifecycle on a disposable project.
# This is a test, never a retained-environment provisioner or runtime launcher.
verify_compose_postgres() (
  set -euo pipefail
  local revision="$1" password="$2" nonce project label first second bad inventory
  [[ "$revision" =~ ^[a-f0-9]{40}$ && "$password" =~ ^[a-f0-9]{64}$ ]] || exit 2
  nonce="$(od -An -N16 -tx1 /dev/urandom | tr -d '[:space:]')"
  [[ "$nonce" =~ ^[a-f0-9]{32}$ ]] || exit 2
  project="bthwani-compose-proof-$nonce"
  label="com.docker.compose.project=$project"
  export BTHWANI_BUILD_SHA="$revision" POSTGRES_ADMIN_PASSWORD="$password"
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
  "${compose[@]}" up -d --no-build --no-deps --wait --wait-timeout 180 postgres
  first="$("${compose[@]}" ps -q postgres)"
  [[ "$first" =~ ^[a-f0-9]{64}$ ]] || exit 1
  [[ "$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project"}}' "$first")" == "$project" &&
     "$(docker inspect --format '{{len .HostConfig.PortBindings}}' "$first")" == 0 ]] || exit 1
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
  "${compose[@]}" exec -T postgres psql -X -q -v ON_ERROR_STOP=1 -U postgres -d postgres \
    -c 'CREATE TABLE public.compose_proof(id integer PRIMARY KEY); INSERT INTO public.compose_proof VALUES (1);'
  "${compose[@]}" up -d --no-build --no-deps --force-recreate --wait --wait-timeout 180 postgres
  second="$("${compose[@]}" ps -q postgres)"
  [[ "$second" =~ ^[a-f0-9]{64}$ && "$second" != "$first" ]]
  [[ "$("${compose[@]}" exec -T -e "PGPASSWORD=$password" postgres psql -X -qAt \
     -v ON_ERROR_STOP=1 -h 127.0.0.1 -U postgres -d postgres -c 'SELECT id FROM public.compose_proof')" == 1 ]]
)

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
revision="$(git rev-parse --verify HEAD)"
model="$(resolve_compose_model "$revision")"
if ! validate_compose_model "$revision" <<< "$model"; then
  echo "Native Compose model violates the development environment contract" >&2
  exit 2
fi
image="$(jq -er '.services.postgres.image' <<< "$model")"
unset model
scratch="$(mktemp -d)"
current=""
cleanup() {
  if [[ -n "$current" ]]; then
    label="$(docker inspect --format '{{index .Config.Labels "com.bthwani.ci-run"}}' "$current" 2>/dev/null || true)"
    if [[ "$label" == "$GITHUB_RUN_ID" ]]; then
      docker rm -f "$current" >/dev/null 2>&1 || true
    fi
  fi
  rm -rf -- "$scratch"
}
trap cleanup EXIT
if [[ "$coverage_enabled" == yes ]]; then mkdir "$scratch/profiles"; fi

# An ephemeral credential prevents a checked-in reusable role password. Each
# stage exists only inside this network-disabled, volume-free CI runner.
ci_password="$(od -An -N32 -tx1 /dev/urandom | tr -d '[:space:]')"
[[ "$ci_password" =~ ^[a-f0-9]{64}$ ]] || { echo "Missing secure CI entropy" >&2; exit 2; }

verify_compose_postgres "$revision" "$ci_password"

# Static Go test executables run inside each isolated PostgreSQL container;
# no host DB connection or external test-network grant is necessary.
(cd services/identity/backend && \
  CGO_ENABLED=0 GOTOOLCHAIN=local go test -c "${cover_flags[@]}" -o "$scratch/identity-session.test" ./internal/session && \
  CGO_ENABLED=0 GOTOOLCHAIN=local go build -o "$scratch/identity" ./cmd/identity)
(cd services/dsh/backend && \
  CGO_ENABLED=0 GOTOOLCHAIN=local go test -c "${cover_flags[@]}" -o "$scratch/dsh-discovery.test" ./internal/discovery && \
  CGO_ENABLED=0 GOTOOLCHAIN=local go test -c "${cover_flags[@]}" -o "$scratch/dsh-storeavailability.test" ./internal/storeavailability && \
  CGO_ENABLED=0 GOTOOLCHAIN=local go test -c "${cover_flags[@]}" -o "$scratch/dsh-captainstanding.test" ./internal/captainstanding && \
  CGO_ENABLED=0 GOTOOLCHAIN=local go test -c "${cover_flags[@]}" -o "$scratch/dsh-customercart.test" ./internal/customercart && \
  CGO_ENABLED=0 GOTOOLCHAIN=local go test -c "${cover_flags[@]}" -o "$scratch/dsh-employees.test" ./internal/employees && \
  CGO_ENABLED=0 GOTOOLCHAIN=local go test -c -cover "${cover_flags[@]}" -o "$scratch/dsh-employee-mount.test" ./cmd/dsh && \
  CGO_ENABLED=0 GOTOOLCHAIN=local go build -o "$scratch/dsh" ./cmd/dsh)
(cd services/wlt/backend && \
  CGO_ENABLED=0 GOTOOLCHAIN=local go test -c "${cover_flags[@]}" -o "$scratch/wlt-wallet.test" ./cmd/wlt)
[[ -s "$scratch/wlt-wallet.test" ]] || { echo "Missing compiled WLT owner test" >&2; exit 1; }
for executable in identity-session.test identity dsh-discovery.test dsh-storeavailability.test dsh-captainstanding.test dsh-customercart.test dsh-employees.test dsh-employee-mount.test dsh; do
  [[ -s "$scratch/$executable" ]] || { echo "Missing compiled owner: $executable" >&2; exit 1; }
done

start_stage bthwani-ci-discovery-pg bthwani_ci bthwani_refoundation
docker exec "$current" psql -X -q -v ON_ERROR_STOP=1 -U postgres -d postgres \
  -c "CREATE DATABASE bthwani_dsh_boundary_fixture OWNER bthwani_ci;" \
  -c "CREATE DATABASE bthwani_dsh_dev OWNER bthwani_ci;" \
  -c "CREATE DATABASE bthwani_refoundation_identity_restore OWNER bthwani_ci;" \
  -c "CREATE ROLE bthwani_dsh_runtime LOGIN NOINHERIT PASSWORD '$ci_password';" \
  -c "REVOKE ALL ON DATABASE bthwani_dsh_dev FROM PUBLIC;" \
  -c "GRANT CONNECT ON DATABASE bthwani_dsh_dev TO bthwani_dsh_runtime;"
for boundary_db in bthwani_dsh_boundary_fixture bthwani_dsh_dev; do
  docker exec "$current" sh -c \
    "set -e; for f in /agent02/services/dsh/database/schema/*.sql; do sed 's/__SCHEMA__/dsh_test_seed_boundary/g' \"\$f\" | psql -X -q -v ON_ERROR_STOP=1 -U bthwani_ci -d $boundary_db; done"
done
run_test "$current" /agent02/services/identity/backend/internal/session \
  /agent02/bin/identity-session.test '^TestPostgresIdentitySessionReadback$' 'TestPostgresIdentitySessionReadback' \
  -e BTHWANI_ISOLATED_TEST_MODE=true -e IDENTITY_RESTORE_CI_TEST=true \
  -e BTHWANI_CI_DISPOSABLE_PASSWORD="$ci_password" \
  -e IDENTITY_TEST_DATABASE_URL="postgres://bthwani_ci:${ci_password}@127.0.0.1:5432/bthwani_refoundation?sslmode=disable"
run_test "$current" /agent02/services/identity/backend/internal/session \
  /agent02/bin/identity-session.test '^TestPersistentIdentityPostgres$' 'TestPersistentIdentityPostgres' \
  -e BTHWANI_ISOLATED_TEST_MODE=true \
  -e IDENTITY_TEST_DATABASE_URL="postgres://bthwani_ci:${ci_password}@127.0.0.1:5432/bthwani_refoundation?sslmode=disable"
restored_identity="$(docker exec "$current" psql -X -At -v ON_ERROR_STOP=1 -U bthwani_ci \
  -d bthwani_refoundation_identity_restore \
  -c "SELECT count(*) FROM pg_namespace WHERE nspname ~ '^identity_test_agent03_[a-f0-9]{16}$';")"
[[ "$restored_identity" == '1' ]] || { echo "Identity restore must produce one isolated schema" >&2; exit 1; }
echo 'IDENTITY_DISPOSABLE_RESTORE_PASS real_postgresql=true active_and_revoked_authorizations=true'
run_test "$current" /agent02/services/dsh/backend/internal/discovery \
  /agent02/bin/dsh-discovery.test "$discovery_pattern" "$discovery_expected" \
  -e BTHWANI_ISOLATED_TEST_MODE=true -e DSH_TEST_SEED_BOUNDARY=true \
  -e REF_POSTGRES_USER=bthwani_ci -e REF_POSTGRES_PASSWORD="$ci_password" \
  -e REF_POSTGRES_DB=bthwani_refoundation \
  -e DSH_DB_HOST=127.0.0.1 -e DSH_DB_SCHEMA=dsh_test_ci
run_test "$current" /agent02/bin /agent02/bin/dsh-customercart.test \
  '^TestRealCustomerCartPostgres$' 'TestRealCustomerCartPostgres' \
  -e BTHWANI_ISOLATED_TEST_MODE=true -e DSH_CART_CI_TEST=true \
  -e BTHWANI_CI_DISPOSABLE_PASSWORD="$ci_password"
run_test "$current" /agent02/services/dsh/backend/internal/employees \
  /agent02/bin/dsh-employees.test '^TestCompanyEmployeeDirectoryPostgres$' 'TestCompanyEmployeeDirectoryPostgres' \
  -e BTHWANI_ISOLATED_TEST_MODE=true -e DSH_EMPLOYEES_TEST=true \
  -e REF_POSTGRES_USER=bthwani_ci -e REF_POSTGRES_PASSWORD="$ci_password" \
  -e REF_POSTGRES_DB=bthwani_refoundation -e DSH_DB_HOST=127.0.0.1
run_test "$current" /agent02/services/dsh/backend/cmd/dsh \
  /agent02/bin/dsh-employee-mount.test '^(TestEmployeeDirectoryExplicitIsolatedTransport|TestEmployeeDirectoryMountPostgres)$' 'TestEmployeeDirectoryExplicitIsolatedTransport,TestEmployeeDirectoryMountPostgres' \
  -e BTHWANI_ISOLATED_TEST_MODE=true -e DSH_EMPLOYEES_TEST=true \
  -e REF_POSTGRES_USER=bthwani_ci -e REF_POSTGRES_PASSWORD="$ci_password" \
  -e REF_POSTGRES_DB=bthwani_refoundation -e DSH_DB_HOST=127.0.0.1
finish_stage

start_stage bthwani-session02-orderability-pg bthwani_agent02 orderability_agent02
run_test "$current" /agent02/services/dsh/backend/internal/storeavailability \
  /agent02/bin/dsh-storeavailability.test \
  '^(TestRealPostgresVersionIdempotencyAuditAndReadback|TestRealPostgresVersionedCityPolicyWriterAndConcurrency|TestIsolatedRealIdentityAndDshAvailability|TestMerchantCatalogRealPostgresOwnerReadback|TestMerchantCatalogImportRealPostgresOwnerReadback)$' 'TestRealPostgresVersionIdempotencyAuditAndReadback,TestRealPostgresVersionedCityPolicyWriterAndConcurrency,TestIsolatedRealIdentityAndDshAvailability,TestMerchantCatalogRealPostgresOwnerReadback,TestMerchantCatalogImportRealPostgresOwnerReadback' \
  -e BTHWANI_ISOLATED_TEST_MODE=true \
  -e BTHWANI_DSH_TEST_CONTAINER=bthwani-session02-orderability-pg \
  -e BTHWANI_DSH_TEST_DATABASE_URL="postgres://bthwani_agent02:${ci_password}@127.0.0.1:5432/orderability_agent02?sslmode=disable" \
  -e BTHWANI_IDENTITY_TEST_BINARY=/agent02/bin/identity \
  -e BTHWANI_IDENTITY_TEST_SQL_DIR=/agent02/services/identity/database/schema
finish_stage

start_stage bthwani-session02-captain-pg bt_cap_s02 refoundation_captain_agent02
run_test "$current" /agent02/services/identity/backend/internal/session \
  /agent02/bin/identity-session.test '^TestCaptainIdentityVerifiedAdmissionRealPostgres$' 'TestCaptainIdentityVerifiedAdmissionRealPostgres' \
  -e BTHWANI_ISOLATED_TEST_MODE=true \
  -e BTHWANI_CAPTAIN_TEST_CONTAINER=bthwani-session02-captain-pg \
  -e BTHWANI_CAPTAIN_TEST_DATABASE_URL="postgres://bt_cap_s02:${ci_password}@127.0.0.1:5432/refoundation_captain_agent02?sslmode=disable"
run_test "$current" /agent02/services/dsh/backend/internal/captainstanding \
  /agent02/bin/dsh-captainstanding.test \
  '^(TestCaptainStandingRealPostgresOwnerLifecycle|TestCaptainJoinedRealHTTPAndPostgres|TestCaptainInterestIsolatedPostgresDurability)$' 'TestCaptainStandingRealPostgresOwnerLifecycle,TestCaptainJoinedRealHTTPAndPostgres,TestCaptainInterestIsolatedPostgresDurability' \
  -e BTHWANI_ISOLATED_TEST_MODE=true -e BTHWANI_CAPTAIN_JOINED_HTTP_TEST=true \
  -e BTHWANI_CAPTAIN_TEST_CONTAINER=bthwani-session02-captain-pg \
  -e BTHWANI_CAPTAIN_TEST_DATABASE_URL="postgres://bt_cap_s02:${ci_password}@127.0.0.1:5432/refoundation_captain_agent02?sslmode=disable"
finish_stage

start_stage bthwani-session02-operator-pg bt_op_s02 refoundation_operator_agent02
run_test "$current" /agent02/services/identity/backend/internal/session \
  /agent02/bin/identity-session.test '^TestOperatorPermissionManagementRealPostgresAndHTTP$' 'TestOperatorPermissionManagementRealPostgresAndHTTP' \
  -e BTHWANI_ISOLATED_TEST_MODE=true -e BTHWANI_OPERATOR_ADMIN_TEST=true \
  -e BTHWANI_OPERATOR_TEST_CONTAINER=bthwani-session02-operator-pg \
  -e BTHWANI_OPERATOR_TEST_DATABASE_URL="postgres://bt_op_s02:${ci_password}@127.0.0.1:5432/refoundation_operator_agent02?sslmode=disable"
finish_stage

start_stage bthwani-session02-webauthn-pg bthwani_fido_s02 refoundation_webauthn_s02
run_test "$current" /agent02/services/identity/backend/internal/session \
  /agent02/bin/identity-session.test \
  '^(TestOperatorPasskeyRealWebAuthnSignatureSQL|TestInitialOperatorBootstrapRealPostgresAndWebAuthn)$' \
  'TestOperatorPasskeyRealWebAuthnSignatureSQL,TestInitialOperatorBootstrapRealPostgresAndWebAuthn' \
  -e BTHWANI_ISOLATED_TEST_MODE=true -e BTHWANI_OPERATOR_PASSKEY_INTEGRATION=true \
  -e BTHWANI_OPERATOR_PASSKEY_CONTAINER=bthwani-session02-webauthn-pg \
  -e BTHWANI_OPERATOR_PASSKEY_DATABASE_URL="postgres://bthwani_fido_s02:${ci_password}@127.0.0.1:5432/refoundation_webauthn_s02?sslmode=disable"
finish_stage

start_stage bthwani-session01-merchant-pg bthwani_session01 merchant_agent01
run_test "$current" /agent02/services/dsh/backend/internal/storeavailability \
  /agent02/bin/dsh-storeavailability.test '^(TestMerchantOwnedStoresRealPostgresAndHTTPReadback|TestMerchantStoreRegistrationIsolatedPostgresDurability|TestStoreRegistrationPolicyRealPostgresAuthorizationAndReconciliation|TestMerchantStoreProfileRealPostgres)$' 'TestMerchantOwnedStoresRealPostgresAndHTTPReadback,TestMerchantStoreRegistrationIsolatedPostgresDurability,TestStoreRegistrationPolicyRealPostgresAuthorizationAndReconciliation,TestMerchantStoreProfileRealPostgres' \
  -e BTHWANI_ISOLATED_TEST_MODE=true \
  -e BTHWANI_MERCHANT_TEST_CONTAINER=bthwani-session01-merchant-pg \
  -e BTHWANI_MERCHANT_TEST_DATABASE_URL="postgres://bthwani_session01:${ci_password}@127.0.0.1:5432/merchant_agent01?sslmode=disable"
finish_stage

start_stage bthwani-ci-wlt-pg bthwani_wlt_owner bthwani_wlt_test
docker exec "$current" psql -X -q -v ON_ERROR_STOP=1 -U postgres -d postgres \
  -c "CREATE ROLE bthwani_wlt_dsh_fixture LOGIN PASSWORD '$ci_password';" \
  -c "CREATE DATABASE bthwani_refoundation OWNER bthwani_wlt_dsh_fixture;"
docker exec "$current" psql -X -q -v ON_ERROR_STOP=1 -U postgres -d bthwani_refoundation \
  -c "REVOKE ALL ON DATABASE bthwani_refoundation FROM PUBLIC;"
docker exec "$current" psql -X -q -v ON_ERROR_STOP=1 -U postgres -d bthwani_wlt_test \
  -c "CREATE ROLE bthwani_wlt_reader LOGIN NOINHERIT PASSWORD '$ci_password';" \
  -c "CREATE ROLE bthwani_wlt_sandbox LOGIN PASSWORD '$ci_password';" \
  -c "CREATE ROLE bthwani_wlt_command LOGIN NOINHERIT PASSWORD '$ci_password';" \
  -c "CREATE ROLE bthwani_identity_fixture LOGIN PASSWORD '$ci_password';" \
  -c "REVOKE ALL ON DATABASE bthwani_wlt_test FROM PUBLIC;" \
  -c "GRANT CONNECT ON DATABASE bthwani_wlt_test TO bthwani_wlt_reader,bthwani_wlt_sandbox,bthwani_wlt_command,bthwani_identity_fixture;" \
  -c "GRANT CREATE ON DATABASE bthwani_wlt_test TO bthwani_identity_fixture;"
docker exec "$current" mkdir -p /agent02/services/wlt/database
docker cp services/wlt/database/schema "$current:/agent02/services/wlt/database/schema"
docker cp services/wlt/database/sandbox "$current:/agent02/services/wlt/database/sandbox"
docker cp "$scratch/wlt-wallet.test" "$current:/agent02/bin/wlt-wallet.test"
run_test "$current" /agent02/bin /agent02/bin/wlt-wallet.test \
  '^TestWalletOwnerPostgresAndIdentity$' 'TestWalletOwnerPostgresAndIdentity' \
  -e BTHWANI_ISOLATED_TEST_MODE=true -e WLT_OWNER_CI_TEST=true
verify_wlt_restoration
finish_stage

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
