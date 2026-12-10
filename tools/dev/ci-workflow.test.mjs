import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import YAML from "yaml";

const workflow = YAML.parse(readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8"));
const bash = process.platform === "win32" ? join(process.env.ProgramFiles, "Git", "bin", "bash.exe") : "bash";
const expression = value => "$" + "{{ " + value + " }}";
const step = (job, name) => {
  const matches = workflow.jobs[job].steps.filter(item => item.name === name);
  assert.equal(matches.length, 1, name);
  assert.equal(typeof matches[0].run, "string", name);
  return matches[0].run;
};

// Exercise real shell control flow. Fixtures cannot access external tools.
function run(setup, command, options = {}) {
  const result = spawnSync(bash, ["--noprofile", "--norc", "-eo", "pipefail", "-c", setup + "\n" + command], {
    encoding: "utf8", windowsHide: true, timeout: 10000,
    ...options,
  });
  if (result.error) throw result.error;
  return { status: result.status, output: result.stdout.replaceAll("\r\n", "\n"), error: result.stderr };
}

test("all candidate checkout consumers use one fail-closed admission before processing", () => {
  const codeql = YAML.parse(readFileSync(new URL("../../.github/workflows/codeql.yml", import.meta.url), "utf8"));
  const security = YAML.parse(readFileSync(new URL("../../.github/workflows/security.yml", import.meta.url), "utf8"));
  const candidate = "a".repeat(40);
  for (const [definition, shaKey] of [[workflow, "CI_SOURCE_SHA"], [codeql, "CODEQL_SOURCE_SHA"], [security, "SECURITY_SOURCE_SHA"]]) {
    assert.equal(definition.env[shaKey], expression("github.event.pull_request.head.sha || github.sha"));
    const command = 'git --no-replace-objects cat-file blob "$' + shaKey + ':tools/dev/verify-ci-candidate.sh" | bash -s -- "$' + shaKey + '"';
    for (const job of Object.values(definition.jobs)) {
      const steps = job.steps ?? [];
      for (const [i, item] of steps.entries()) {
        if (item.uses?.startsWith("actions/checkout@")) {
          assert.equal(item.with.ref, expression("env." + shaKey));
          assert.equal(steps[i + 1].run, command);
          assert.equal(steps[i + 1].shell, "bash");
          assert.equal(steps[i + 1].if, undefined);
          assert.equal(steps[i + 1]["continue-on-error"], undefined);
        }
        if (item.name === "Verify exact candidate checkout") assert.equal(item.run, command);
      }
    }
    const fixture = (head = candidate, output = "", statusExit = 0, headExit = 0, expected = candidate, index = "H source.txt", indexExit = 0, blobExit = 0, diffExit = 0, treeExit = 0, refreshExit = 0) => run(
      'git() { while [[ "$1" == --no-replace-objects || "$1" == -c ]]; do if [[ "$1" == -c ]]; then shift 2; else shift; fi; done; case "$1" in cat-file) cat "$FIXTURE_SCRIPT"; return "$BLOB_EXIT";; rev-parse) if [[ "$2" == --show-toplevel ]]; then pwd -P; else printf "%s" "$FIXTURE_HEAD"; return "$HEAD_EXIT"; fi;; ls-files) printf "%s" "$FIXTURE_INDEX"; return "$INDEX_EXIT";; diff-index) return "$DIFF_EXIT";; read-tree) [[ -n "$GIT_INDEX_FILE" ]] || return 98; return "$TREE_EXIT";; update-index) [[ -n "$GIT_INDEX_FILE" ]] || return 98; return "$REFRESH_EXIT";; status) [[ -n "$GIT_INDEX_FILE" ]] || return 98; printf "%s" "$FIXTURE_STATUS"; return "$STATUS_EXIT";; *) return 99;; esac; }; export -f git',
      command, { env: { ...process.env, [shaKey]: expected, FIXTURE_SCRIPT: fileURLToPath(new URL("./verify-ci-candidate.sh", import.meta.url)), FIXTURE_HEAD: head, FIXTURE_INDEX: index, FIXTURE_STATUS: output, STATUS_EXIT: String(statusExit), HEAD_EXIT: String(headExit), INDEX_EXIT: String(indexExit), BLOB_EXIT: String(blobExit), DIFF_EXIT: String(diffExit), TREE_EXIT: String(treeExit), REFRESH_EXIT: String(refreshExit) } });
    assert.equal(fixture().status, 0);
    assert.equal(fixture(candidate, "", 42).status, 42);
    assert.equal(fixture(candidate, "", 0, 43).status, 43);
    assert.equal(fixture(candidate, "", 0, 0, candidate, "", 44).status, 44);
    assert.equal(fixture(candidate, "", 0, 0, candidate, "H source.txt", 0, 45).status, 45);
    assert.equal(fixture(candidate, "", 0, 0, candidate, "H source.txt", 0, 0, 46).status, 46);
    assert.equal(fixture(candidate, "", 0, 0, candidate, "H source.txt", 0, 0, 0, 47).status, 47);
    assert.equal(fixture(candidate, "", 0, 0, candidate, "H source.txt", 0, 0, 0, 0, 48).status, 48);
    assert.notEqual(fixture(candidate, " M file").status, 0);
    assert.notEqual(fixture(candidate, "?? file").status, 0);
    assert.notEqual(fixture("b".repeat(40)).status, 0);
    for (const hidden of ["h source.txt", "S source.txt", "H first.txt\ns second.txt"]) {
      assert.notEqual(fixture(candidate, "", 0, 0, candidate, hidden).status, 0);
    }
    for (const invalid of ["", "HEAD", "a".repeat(39), "A".repeat(40)]) {
      assert.notEqual(fixture(invalid, "", 0, 0, invalid).status, 0);
    }
  }
});

test("candidate admission verifies real Git identity and rejects actual worktree changes", () => {
  const directory = mkdtempSync(join(tmpdir(), "ci-candidate-"));
  const repository = join(directory, "repo");
  mkdirSync(repository);
  try {
    const git = (...args) => {
      const result = spawnSync("git", args, { cwd: repository, encoding: "utf8", windowsHide: true, timeout: 10000 });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim();
    };
    git("init", "--quiet");
    writeFileSync(join(repository, "source.txt"), "original\n");
    const verifier = "tools/dev/verify-ci-candidate.sh";
    mkdirSync(join(repository, "tools", "dev"), { recursive: true });
    writeFileSync(join(repository, verifier), readFileSync(new URL("./verify-ci-candidate.sh", import.meta.url)));
    git("add", "source.txt", verifier);
    git("-c", "user.name=CI fixture", "-c", "user.email=ci-fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "fixture");
    const candidate = git("rev-parse", "HEAD");
    const command = step("workspace", "Verify exact candidate checkout");
    const verify = (sha = candidate, cwd = repository) => run("", command, {
      cwd, env: { ...process.env, CI_SOURCE_SHA: sha },
    });
    assert.equal(verify().status, 0);
    assert.notEqual(verify("0".repeat(40)).status, 0);
    writeFileSync(join(repository, "source.txt"), "modified\n");
    assert.notEqual(verify().status, 0);
    git("add", "source.txt");
    assert.notEqual(verify().status, 0);
    git("restore", "--staged", "--worktree", "source.txt");
    writeFileSync(join(repository, "untracked.txt"), "untracked\n");
    assert.notEqual(verify().status, 0);
    rmSync(join(repository, "untracked.txt"));
    assert.equal(verify().status, 0);
    writeFileSync(join(repository, verifier), "exit 0\n");
    assert.notEqual(verify().status, 0);
    git("restore", "--worktree", verifier);
    for (const flag of ["assume-unchanged", "skip-worktree"]) {
      git("update-index", "--" + flag, "source.txt");
      writeFileSync(join(repository, "source.txt"), "hidden change\n");
      assert.equal(git("status", "--porcelain"), "");
      assert.notEqual(verify().status, 0, flag);
      git("update-index", "--no-" + flag, "source.txt");
      git("restore", "--worktree", "source.txt");
    }
    assert.equal(verify().status, 0);
    assert.notEqual(verify(candidate, directory).status, 0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("candidate admission binds the actual checkout and index despite ambient Git selectors", () => {
  const directory = mkdtempSync(join(tmpdir(), "ci-selector-"));
  const repository = join(directory, "repo");
  const foreign = join(directory, "foreign");
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith("GIT_")));
  mkdirSync(repository);
  try {
    const git = (args, extra = {}) => {
      const result = spawnSync("git", args, { cwd: repository, env: { ...env, ...extra }, encoding: "utf8", windowsHide: true, timeout: 10000 });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim();
    };
    git(["init", "--quiet"]);
    const verifier = "tools/dev/verify-ci-candidate.sh";
    mkdirSync(join(repository, "tools", "dev"), { recursive: true });
    writeFileSync(join(repository, verifier), readFileSync(new URL("./verify-ci-candidate.sh", import.meta.url)));
    const file = join(repository, "source.txt");
    const index = join(repository, ".git", "index");
    writeFileSync(file, "original\n");
    git(["add", "source.txt", verifier]);
    git(["-c", "user.name=CI fixture", "-c", "user.email=ci-fixture@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath="+directory, "commit", "--quiet", "-m", "fixture"]);
    const candidate = git(["rev-parse", "HEAD"]);
    git(["clone", "--quiet", "--no-hardlinks", repository, foreign]);
    const command = step("workspace", "Verify exact candidate checkout");
    const verify = (extra = {}, cwd = repository) => run("", command, { cwd, env: { ...env, CI_SOURCE_SHA: candidate, ...extra } });
    assert.equal(verify().status, 0);
    const alternate = join(directory, "alternate-index");
    git(["read-tree", candidate], { GIT_INDEX_FILE: alternate });
    const cleanAlternate = readFileSync(alternate);
    writeFileSync(file, "modified\n");
    git(["add", "source.txt"]);
    writeFileSync(file, "original\n");
    const staged = readFileSync(index);
    assert.notEqual(verify().status, 0);
    assert.notEqual(verify({ GIT_INDEX_FILE: alternate }).status, 0, "alternate clean index cannot conceal actual staged changes");
    assert.deepEqual(readFileSync(index), staged);
    assert.deepEqual(readFileSync(alternate), cleanAlternate);
    git(["restore", "--staged", "--worktree", "source.txt"]);
    const cleanIndex = readFileSync(index);
    writeFileSync(file, "modified\n");
    for (const selectors of [
      { GIT_WORK_TREE: foreign },
      { GIT_DIR: join(foreign, ".git"), GIT_WORK_TREE: foreign },
      { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.worktree", GIT_CONFIG_VALUE_0: foreign },
    ]) {
      assert.notEqual(verify(selectors).status, 0, JSON.stringify(selectors));
      assert.deepEqual(readFileSync(index), cleanIndex);
    }
    writeFileSync(file, "original\n");
    assert.equal(verify().status, 0);
    assert.notEqual(verify({}, join(repository, "tools")).status, 0, "subdirectory is not the exact checkout root");
    git(["config", "core.worktree", foreign]);
    assert.notEqual(verify().status, 0, "persistent worktree redirection is not the actual checkout");
    git(["config", "--unset", "core.worktree"]);
    writeFileSync(join(foreign, "source.txt"), "foreign change\n");
    assert.equal(verify({ GIT_WORK_TREE: foreign }).status, 0, "foreign worktree must not influence a clean actual checkout");
    assert.deepEqual(readFileSync(index), cleanIndex);
    assert.deepEqual(readFileSync(alternate), cleanAlternate);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("candidate admission rejects same-size content changes with a restored mtime", () => {
  const repository = mkdtempSync(join(tmpdir(), "ci-stat-cache-"));
  try {
    const git = (...args) => {
      const result = spawnSync("git", args, { cwd: repository, encoding: "utf8", windowsHide: true, timeout: 10000 });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim();
    };
    git("init", "--quiet");
    git("config", "core.trustctime", "false");
    git("config", "core.checkStat", "minimal");
    git("config", "core.autocrlf", "false");
    const verifier = "tools/dev/verify-ci-candidate.sh";
    mkdirSync(join(repository, "tools", "dev"), { recursive: true });
    writeFileSync(join(repository, verifier), readFileSync(new URL("./verify-ci-candidate.sh", import.meta.url)));
    const source = join(repository, "source.txt");
    const oldTime = new Date("2020-01-01T00:00:00Z");
    writeFileSync(source, "original\n");
    utimesSync(source, oldTime, oldTime);
    git("add", "source.txt", verifier);
    git("-c", "user.name=CI fixture", "-c", "user.email=ci-fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "fixture");
    const candidate = git("rev-parse", "HEAD");
    const command = step("workspace", "Verify exact candidate checkout");
    const verify = () => run("", command, { cwd: repository, env: { ...process.env, CI_SOURCE_SHA: candidate } });
    const indexPath = join(repository, ".git", "index");
    const savedIndex = readFileSync(indexPath);
    assert.equal(verify().status, 0);
    assert.deepEqual(readFileSync(indexPath), savedIndex);
    writeFileSync(source, "modified\n");
    utimesSync(source, oldTime, oldTime);
    assert.equal(git("status", "--porcelain=v1"), "");
    assert.notEqual(git("hash-object", "source.txt"), git("rev-parse", "HEAD:source.txt"));
    const dirtyIndex = readFileSync(indexPath);
    assert.notEqual(verify().status, 0, "a stale stat cache must never admit modified content");
    assert.deepEqual(readFileSync(indexPath), dirtyIndex);
    writeFileSync(source, "original\n");
    utimesSync(source, oldTime, oldTime);
    assert.equal(verify().status, 0);
    assert.deepEqual(readFileSync(indexPath), dirtyIndex);
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test("package-store admission rejects command failure and empty output", () => {
  const check = step("quality", "Activate pinned pnpm");
  const fixture = (status, output = "") => run(
    'export GITHUB_OUTPUT=/dev/null\ncorepack() { :; }\npnpm() { case "$1" in --version) :;; store) printf "%s" "' + output + '"; return ' + status + ';; *) return 99;; esac; }',
    check);
  assert.equal(fixture(0, "/fixture/store").status, 0);
  assert.equal(fixture(19, "/fixture/store").status, 19);
  assert.notEqual(fixture(0).status, 0);
});

test("CI separates integration acceptance from development and requires the exact applicable evidence", () => {
  const guard = workflow.jobs.required_ci;
  assert.equal(guard.name, expression("github.event_name == 'pull_request' && 'fast-guard' || (github.event_name == 'workflow_dispatch' && inputs.check != 'full') && 'Full CI gate (not applicable)' || github.ref == 'refs/heads/main' && 'Main CI' || 'Development CI'"));
  assert.equal(guard.if, expression("always() && (github.event_name == 'pull_request' || (github.event_name == 'push' && github.ref == 'refs/heads/main') || (github.event_name == 'workflow_dispatch' && inputs.check == 'full'))"));
  const expected = Object.keys(workflow.jobs).filter(name => !["required_ci", "race_diagnostic", "affected"].includes(name)).sort();
  assert.deepEqual([...guard.needs].sort(), expected);
  const [check] = guard.steps;
  assert.equal(check.env.RESULTS, expression("toJSON(needs)"));
  const results = Object.fromEntries(expected.map(name => [name, { result: "success" }]));
  const contexts = [
    ["pull_request", "refs/pull/203/merge", "success"],
    ["push", "refs/heads/main", "success"],
    ["workflow_dispatch", "refs/heads/main", "success"],
    ["workflow_dispatch", "refs/heads/codex/development", "skipped"],
  ];
  const shell = (event, ref, value) => run("", check.run, {
    env: { ...process.env, GITHUB_EVENT_NAME: event, GITHUB_REF: ref, RESULTS: JSON.stringify(value) },
  });
  for (const [event, ref, sonar] of contexts) {
    const valid = { ...results, sonar: { result: sonar } };
    assert.equal(shell(event, ref, valid).status, 0, ref);
    assert.notEqual(shell(event, ref, {}).status, 0);
    assert.notEqual(shell(event, ref, undefined).status, 0);
    assert.notEqual(shell(event, ref, { ...valid, unexpected: { result: "success" } }).status, 0);
    for (const name of expected) {
      for (const result of ["success", "failure", "cancelled", "skipped", undefined]) {
        if (result === valid[name].result) continue;
        assert.notEqual(shell(event, ref, { ...valid, [name]: { result } }).status, 0, ref + ":" + name + ":" + result);
      }
      const missing = { ...valid };
      delete missing[name];
      assert.notEqual(shell(event, ref, missing).status, 0, ref + ":missing:" + name);
    }
  }
  for (const [event, ref] of [["push", "refs/heads/unknown"], ["push", "refs/heads/codex/development"], ["workflow_dispatch", "refs/tags/v1"], ["schedule", "refs/heads/main"], ["pull_request", "refs/heads/main"]]) {
    assert.notEqual(shell(event, ref, results).status, 0, event + ":" + ref);
  }
});

test("Sonar consumes same-run reports from the exact tested source", () => {
  assert.equal(workflow.env.CI_SOURCE_SHA, expression("github.event.pull_request.head.sha || github.sha"));
  const checkoutRef = expression("env.CI_SOURCE_SHA");
  const sonar = workflow.jobs.sonar;
  assert.equal(sonar.name, expression("github.event_name == 'pull_request' && 'SonarQube Cloud Quality Gate' || (github.ref == 'refs/heads/main' && (github.event_name != 'workflow_dispatch' || inputs.check == 'full')) && 'Main SonarQube Cloud Quality Gate' || 'SonarQube Cloud (not applicable)'"));
  assert.equal(Object.hasOwn(workflow.jobs, "windows"), false);
  assert.deepEqual(sonar.needs, ["typescript_tests", "backend"]);
  for (const job of [...sonar.needs, "sonar"]) {
    assert.equal(workflow.jobs[job].steps[0].with.ref, checkoutRef);
    const steps = workflow.jobs[job].steps;
    const checks = steps.filter(item => item.name === "Verify exact candidate checkout");
    assert.equal(checks.length, 2);
    assert.equal(steps[1], checks[0]);
    const evidence = steps.findIndex(item => item.uses?.startsWith(job === "sonar" ? "actions/download-artifact@" : "actions/upload-artifact@"));
    assert.ok(evidence > 1);
    assert.equal(steps[evidence + (job === "sonar" ? 1 : -1)], checks[1]);
  }
  const download = sonar.steps.find(item => item.uses?.startsWith("actions/download-artifact@"));
  assert.deepEqual(download.with, {
    pattern: "sonar-*-" + checkoutRef, path: "coverage", "merge-multiple": true,
  });
  for (const [job, kind] of [["typescript_tests", "js"], ["backend", "go"]]) {
    const upload = workflow.jobs[job].steps.at(-1);
    assert.equal(upload.with.name, "sonar-" + kind + "-" + checkoutRef);
    assert.equal(upload.with["if-no-files-found"], "error");
  }
  const postgresReports = "coverage/owner-postgres/*.out";
  assert.match(step("backend", "Verify isolated PostgreSQL owners and measure coverage"),
    /^bash tests\/infra\/verify-owner-postgres-ci\.sh --coverage$/m);
  assert.ok(workflow.jobs.backend.steps.at(-1).with.path.trim().split(/\r?\n/).includes(postgresReports));
  assert.ok(workflow.jobs.backend.steps.at(-1).with.path.trim().split(/\r?\n/).includes("coverage/owner-postgres/reports.sha256"));
  const sonarProperties = readFileSync(new URL("../../sonar-project.properties", import.meta.url), "utf8");
  const goReportPaths = sonarProperties.match(/^sonar\.go\.coverage\.reportPaths=(.+)$/m);
  assert.ok(goReportPaths?.[1].split(",").includes(postgresReports));
  assert.ok(sonar.steps.every(item => !/setup-go@|check:coverage|check-go\.mjs/.test(item.uses ?? item.run ?? "")));
});

test("CI runs the canonical fresh owner matrix and measured integrations exactly once, failing closed", () => {
  const command = step("backend", "Verify isolated PostgreSQL owners and measure coverage");
  const expected = [
    "bash tests/infra/test-owner-postgres-output.sh",
    "pwsh -NoProfile -File tests/infra/verify-isolated-postgres.ps1 -DockerContext default",
    "bash tests/infra/verify-owner-postgres-ci.sh --coverage",
  ];
  assert.deepEqual(command.trim().split(/\r?\n/), expected);
  const gate = workflow.jobs.backend.steps.find(item => item.name === "Verify isolated PostgreSQL owners and measure coverage");
  assert.equal(gate.shell, "bash");
  assert.equal(gate.if, undefined);
  assert.equal(gate["continue-on-error"], undefined);
  assert.equal(gate.env, undefined, "The Compose model owns the PostgreSQL image");
  const measured = readFileSync(new URL("../../tests/infra/verify-owner-postgres-ci.sh", import.meta.url), "utf8");
  const fresh = readFileSync(new URL("../../tests/infra/verify-isolated-postgres.ps1", import.meta.url), "utf8");
  assert.match(measured, /image="\$\(docker compose --project-name bthwani-live --env-file infra\/\.env\.example \\\s+-f infra\/compose\.yaml --profile '\*' config --images postgres\)"/);
  assert.match(fresh, /\$image = Invoke-Docker @\('compose','--project-name','bthwani-live','--env-file','infra\/\.env\.example',\s+'-f','infra\/compose\.yaml','--profile','\*','config','--images','postgres'\)/);
  // Test orchestration failure propagation only, not PostgreSQL behavior.
  const fixture = (fail = "") => run(
    'bash() { printf "bash %s\\n" "$*"; [[ "$*" != "$FAIL_CALL" ]]; }\n' +
    'pwsh() { printf "pwsh %s\\n" "$*"; [[ "$*" != "$FAIL_CALL" ]]; }',
    command, { env: { ...process.env, FAIL_CALL: fail } });
  const success = fixture();
  assert.equal(success.status, 0);
  assert.deepEqual(success.output.trim().split("\n"), expected);
  for (let i = 0; i < expected.length; i++) {
    const failure = fixture(expected[i].slice(expected[i].indexOf(" ") + 1));
    assert.notEqual(failure.status, 0, expected[i]);
    assert.deepEqual(failure.output.trim().split("\n"), expected.slice(0, i + 1));
  }
});

test("hosted PostgreSQL owner integration does not build development images", () => {
  const ownerRunner = readFileSync(new URL("../../tests/infra/verify-owner-postgres-ci.sh", import.meta.url), "utf8");
  const buildImage = /^\s*docker\s+(?:(?:image|buildx|compose)\s+)?build(?:\s|$)/m;
  assert.doesNotMatch(ownerRunner, buildImage);
  for (const job of Object.values(workflow.jobs)) {
    for (const item of job.steps ?? []) {
      if (typeof item.run === "string") assert.doesNotMatch(item.run, buildImage);
    }
  }
});

test("disposable PostgreSQL stages receive only their required owner workspace", () => {
  const runner = readFileSync(new URL("../../tests/infra/verify-owner-postgres-ci.sh", import.meta.url), "utf8");
  const stages = [...runner.matchAll(/^start_stage (\S+) \S+ \S+ (\S+)$/gm)].map(match => [match[1], match[2]]);
  assert.deepEqual(stages, [
    ["bthwani-ci-identity-pg", "identity"],
    ["bthwani-ci-discovery-pg", "discovery"],
    ["bthwani-ci-dsh-orderability-pg", "orderability"],
    ["bthwani-ci-dsh-captain-pg", "captain"],
    ["bthwani-ci-identity-operator-pg", "identity"],
    ["bthwani-ci-identity-webauthn-pg", "identity"],
    ["bthwani-ci-dsh-merchant-pg", "merchant"],
    ["bthwani-ci-wlt-pg", "wallet"],
  ]);
  const identity = "services/identity/database/schema";
  const dsh = "services/dsh/database/schema";
  // The explicit stage contract admits binaries and owner SQL only.
  // Backend paths are empty working directories, never copied source trees.
  const expected = {
    identity: {
      copies: ["bin/identity-session.test", identity],
      directories: ["services/identity/backend/internal/session"],
    },
    discovery: {
      copies: ["bin/dsh", "bin/dsh-discovery.test", "bin/dsh-ownerbootstrap.test", "bin/dsh-customercart.test", "bin/dsh-employees.test",
        "bin/dsh-employee-mount.test", "bin/dsh-dispatch.test", "bin/dsh-fulfillment.test", "bin/dsh-storecaptain.test",
        dsh, "services/dsh/database/access"],
      directories: ["services/dsh/backend/internal/discovery", "services/dsh/backend/internal/ownerbootstrap", "services/dsh/backend/internal/employees", "services/dsh/backend/internal/dispatch", "services/dsh/backend/internal/fulfillment", "services/dsh/backend/internal/storecaptain", "services/dsh/backend/cmd/dsh"],
    },
    orderability: {
      copies: ["bin/identity", "bin/dsh-stores.test", "bin/dsh-policies.test", "bin/dsh-catalog.test", "bin/dsh-customercart.test", identity, dsh],
      directories: ["services/dsh/backend/internal/stores", "services/dsh/backend/internal/policies", "services/dsh/backend/internal/catalog", "services/dsh/backend/internal/customercart"],
    },
    captain: {
      copies: ["bin/identity", "bin/dsh", "bin/identity-session.test", "bin/dsh-captainstanding.test",
        identity, dsh],
      directories: ["services/identity/backend/internal/session", "services/dsh/backend/internal/captainstanding",
    ],
    },
    merchant: {
      copies: ["bin/dsh-stores.test", "bin/dsh-catalog.test", dsh],
      directories: ["services/dsh/backend/internal/stores", "services/dsh/backend/internal/catalog"],
    },
    wallet: {
      copies: ["bin/identity", "bin/dsh", "bin/wlt-wallet.test", identity, dsh,
        "services/wlt/database/schema", "services/wlt/database/sandbox"],
      directories: [],
    },
  };
  // Native Bash control flow, synthetic Docker command boundary; not owner acceptance.
  const fixture = (kind, fail = 0) => run(
    'source tests/infra/verify-owner-postgres-ci.sh\n' +
    'current=fixture; scratch=/scratch; calls=0\n' +
    'docker() { calls=$((calls + 1)); printf "%s\\n" "$*"; [[ "$calls" != "$FAIL_CALL" ]]; }',
    'stage_workspace "$KIND"', { env: { ...process.env, KIND: kind, FAIL_CALL: String(fail) } });
  for (const [kind, { copies, directories }] of Object.entries(expected)) {
    const commands = copies.flatMap(file => [
      "exec fixture mkdir -p /agent02/" + file.slice(0, file.lastIndexOf("/")),
      "cp " + (file.startsWith("bin/") ? "/scratch/" + file.slice(4) : file) + " fixture:/agent02/" + file,
    ]).concat(directories.map(file => "exec fixture mkdir -p /agent02/" + file));
    const success = fixture(kind);
    assert.equal(success.status, 0, kind);
    assert.deepEqual(success.output.trim().split("\n"), commands, kind);
    for (let index = 0; index < commands.length; index++) {
      const failure = fixture(kind, index + 1);
      assert.notEqual(failure.status, 0, kind + ":" + commands[index]);
      assert.deepEqual(failure.output.trim().split("\n"), commands.slice(0, index + 1), kind);
    }
  }
  for (const [pkg, binary, testName, databaseEnv] of [
    ["internal/dispatch", "dsh-dispatch.test", "TestCaptainDispatchRealPostgres", "BTHWANI_DISPATCH_TEST_DATABASE_URL"],
    ["internal/fulfillment", "dsh-fulfillment.test", "TestFulfillmentCustodyAndCompletionRealPostgres", "BTHWANI_FULFILLMENT_TEST_DATABASE_URL"],
    ["cmd/dsh", "dsh-employee-mount.test", "TestFulfillmentRoutesJoinedPostgresHTTP", "BTHWANI_DISPATCH_TEST_DATABASE_URL"],
    ["internal/storecaptain", "dsh-storecaptain.test", "TestStoreCaptainMembershipRealPostgres", "BTHWANI_STORECAPTAIN_TEST_DATABASE_URL"],
  ]) {
    assert.ok(runner.includes(`compile_owner_test dsh ./${pkg} ${binary}`), `${pkg} integration binary`);
    const lines = runner.split(/\r?\n/);
    const start = lines.findIndex((line, index) => line.startsWith(`run_test "$current" /agent02/services/dsh/backend/${pkg} `)
      && lines[index + 1]?.includes(`/agent02/bin/${binary} '^${testName}$' '${testName}'`));
    const end = lines.findIndex((line, index) => index > start && (line.startsWith("run_test ") || line === "finish_stage"));
    const invocation = start >= 0 ? lines.slice(start, end < 0 ? undefined : end).join("\n") : "";
    assert.ok(invocation.includes(`/agent02/bin/${binary} '^${testName}$' '${testName}'`), `${pkg} exact PostgreSQL test`);
    assert.ok(invocation.includes(`-e ${databaseEnv}=`), `${pkg} isolated database admission`);
    assert.ok(invocation.includes("postgres://bthwani_dsh_regression_owner:"), `${pkg} admitted regression owner`);
    assert.ok(invocation.includes("/bthwani_dsh_regression_test?sslmode=disable"), `${pkg} admitted regression database`);
  }
  const unknown = fixture("unknown");
  assert.notEqual(unknown.status, 0);
  assert.equal(unknown.output, "");
});

test("isolated catalog owner proof follows the native package after structural cutover", () => {
  const runner = readFileSync(new URL("../../tests/infra/verify-owner-postgres-ci.sh", import.meta.url), "utf8");
  const catalogCases = ["TestMerchantCatalogRealPostgresOwnerReadback", "TestMerchantCatalogImportRealPostgresOwnerReadback",
    "TestMerchantCatalogRenameSerializesWithImportCreate", "TestOperatorCatalogCategoriesRealPostgres",
    "TestOperatorVerticalLifecycleRealPostgres"];
  assert.match(runner, /^compile_owner_test dsh \.\/internal\/catalog dsh-catalog\.test$/m);
  const invocations = runner.match(/^run_test "\$current" \/agent02\/services\/dsh\/backend\/internal\/catalog \\\n[\s\S]*?(?=^run_test |^finish_stage)/gm) ?? [];
  assert.equal(invocations.length, 2);
  for (const name of catalogCases) {
    const containing = invocations.filter(call => call.includes(name));
    assert.equal(containing.length, 1, name);
    assert.match(containing[0], /\/agent02\/bin\/dsh-catalog\.test/);
    assert.equal(runner.split(name).length - 1, 2, "only its native filter and required result inventory: " + name);
  }
});

test("split DSH owner packages retain exact PostgreSQL test routing", () => {
  const runner = readFileSync(new URL("../../tests/infra/verify-owner-postgres-ci.sh", import.meta.url), "utf8");
  const restore = readFileSync(new URL("../../tests/infra/verify-isolated-postgres.ps1", import.meta.url), "utf8");
  const policyCases = ["TestRealPostgresVersionedCityPolicyWriterAndConcurrency", "TestCityPolicyHistoryRealPostgres"];
  const storeCases = ["TestRealPostgresVersionIdempotencyAuditAndReadback", "TestIsolatedRealIdentityAndDshAvailability",
    "TestMerchantOwnedStoresRealPostgresAndHTTPReadback", "TestMerchantStoreRegistrationIsolatedPostgresDurability",
    "TestStoreRegistrationPolicyRealPostgresAuthorizationAndReconciliation", "TestMerchantStoreProfileRealPostgres",
    "TestOperatorPublicationReviewRealPostgres"];
  for (const [pkg,cases] of [["stores",storeCases],["policies",policyCases]]) {
    assert.ok(runner.includes("compile_owner_test dsh ./internal/"+pkg+" dsh-"+pkg+".test"));
    const invocations = runner.split(/\n(?=run_test |finish_stage)/).filter(call => call.startsWith('run_test "$current" /agent02/services/dsh/backend/internal/'+pkg+' '));
    for (const name of cases) {
      const matched = invocations.filter(call => call.includes(name));
      assert.equal(matched.length, 1, name);
      assert.ok(matched[0].includes("/agent02/bin/dsh-"+pkg+".test"));
      assert.equal(runner.split(name).length-1,2,name);
    }
  }
  assert.match(restore,/test -mod=readonly -c -o \$binary \.\/internal\/ownerschema/);
  assert.match(restore,/TestDedicatedDevelopmentRuntimePostgres/);
});

test("every disposable database is provisioned through a closed owner ACL", () => {
  const runner = readFileSync(new URL("../../tests/infra/verify-owner-postgres-ci.sh", import.meta.url), "utf8");
  assert.equal([...runner.matchAll(/CREATE DATABASE /g)].length, 1,
    "no database creation bypasses the owner provisioning function");
  const fixture = (command, fail = "", observed = "t") => run(
    'source tests/infra/verify-owner-postgres-ci.sh\n' +
    'current=fixture\n' +
    'docker() { for arg in "$@"; do if [[ "$arg" == "SELECT "* ]]; then printf "%s\\n" "$OBSERVED_ACL"; return 0; fi; ' +
    'if [[ "$arg" == "CREATE DATABASE "* || "$arg" == "REVOKE ALL ON DATABASE "* || "$arg" == "GRANT CONNECT ON DATABASE "* ]]; then printf "%s\\n" "$arg"; [[ "$arg" != "$FAIL_SQL" ]] || return 1; fi; done; }',
    command, { env: { ...process.env, FAIL_SQL: fail, OBSERVED_ACL: observed } });
  const owner = "CREATE DATABASE proof_db OWNER proof_owner TEMPLATE template0;";
  const revoke = "REVOKE ALL ON DATABASE proof_db FROM PUBLIC;";
  const grant = "GRANT CONNECT ON DATABASE proof_db TO proof_runtime,proof_sandbox;";
  const command = "create_fixture_database proof_db proof_owner proof_runtime proof_sandbox";
  const success = fixture(command);
  assert.equal(success.status, 0, success.error);
  assert.deepEqual(success.output.trim().split("\n"), [owner, revoke, grant]);
  for (const sql of [owner, revoke, grant]) {
    const failure = fixture(command, sql);
    assert.notEqual(failure.status, 0, sql);
    assert.deepEqual(failure.output.trim().split("\n"), [owner, revoke, grant].slice(0, [owner, revoke, grant].indexOf(sql) + 1));
  }
  assert.notEqual(fixture(command, "", "f").status, 0, "reject actual ACL drift");
  assert.notEqual(fixture(command, "", "").status, 0, "reject missing catalog evidence");
  const noConsumers = fixture("create_fixture_database proof_db proof_owner");
  assert.equal(noConsumers.status, 0);
  assert.deepEqual(noConsumers.output.trim().split("\n"), [owner, revoke]);
  for (const bad of ["create_fixture_database proof_db 'invalid;role'", "create_fixture_database proof_db proof_owner PUBLIC",
    "create_fixture_database proof_db proof_owner proof_owner", "create_fixture_database proof_db proof_owner proof_runtime proof_runtime"]) {
    const rejected = fixture(bad);
    assert.notEqual(rejected.status, 0, bad);
    assert.equal(rejected.output, "");
  }
});

test("all isolated PostgreSQL stages require SCRAM for TCP and socket connections", () => {
  const runner = readFileSync(new URL("../../tests/infra/verify-owner-postgres-ci.sh", import.meta.url), "utf8");
  const fresh = readFileSync(new URL("../../tests/infra/verify-isolated-postgres.ps1", import.meta.url), "utf8");
  for (const source of [runner, fresh]) {
    assert.doesNotMatch(source, /POSTGRES_HOST_AUTH_METHOD=trust/);
    assert.match(source, /POSTGRES_HOST_AUTH_METHOD=scram-sha-256/);
    assert.match(source, /--auth-local=scram-sha-256/);
    assert.match(source, /--auth-host=scram-sha-256/);
  }
  // Test the runner's fail-closed decision only; PostgreSQL behavior is
  // separately demonstrated by actual psql calls in each native stage.
  const fixture = (mode) => run(
    'source tests/infra/verify-owner-postgres-ci.sh\n' +
    'current=fixture\n' +
    'docker() { if [[ " $* " == *"PGPASSWORD=incorrect-disposable-proof"* ]]; then ' +
    'if [[ "$MODE" == wrong-admitted ]]; then printf "1\\n"; return 0; fi; ' +
    'if [[ "$MODE" == unrelated-error ]]; then printf "network failed\\n"; return 1; fi; ' +
    'printf "password authentication failed\\n"; return 2; fi; ' +
    'if [[ "$MODE" == valid-rejected ]]; then return 2; fi; printf "1\\n"; }',
    'assert_fixture_scram proof_owner proof_db', { env: { ...process.env, MODE: mode } });
  assert.equal(fixture("correct").status, 0);
  for (const failure of ["wrong-admitted", "unrelated-error", "valid-rejected"]) {
    assert.notEqual(fixture(failure).status, 0, failure);
  }
});

test("fresh PostgreSQL fixture has bounded native lifetime and owned cleanup", () => {
  const fresh = readFileSync(new URL("../../tests/infra/verify-isolated-postgres.ps1", import.meta.url), "utf8");
  assert.match(fresh, /\$fixtureCommand = @\('timeout','-s','TERM','-k','10','1800','docker-entrypoint\.sh','postgres'\)/);
  assert.match(fresh, /\$container = Invoke-Docker \(@\('run','--detach','--rm','--name',\$name,'--network','none'/);
  assert.match(fresh, /'--entrypoint','\/bin\/busybox',\$image\) \+ \$fixtureCommand\)/);
  assert.match(fresh, /\$details\.HostConfig\.AutoRemove/);
  assert.match(fresh, /function Find-DisposableFixture/);
  assert.match(fresh, /function Read-DisposableFixture/);
  assert.match(fresh, /function Remove-DisposableFixture/);
  assert.match(fresh, /if \(\$creationAttempted\) \{ Remove-DisposableFixture \}/);
  assert.doesNotMatch(fresh, /Invoke-Docker @\('(?:create|start)'/);
});
test("hosted disposable container cleanup is single-owner, explicit and verified", () => {
  const runner = readFileSync(new URL("../../tests/infra/verify-owner-postgres-ci.sh", import.meta.url), "utf8");
  assert.doesNotMatch(runner, /--rm\b/);
  const fixture = (mode, id = "a".repeat(64)) => run(
    'source tests/infra/verify-owner-postgres-ci.sh\n' +
    'GITHUB_RUN_ID=123; removed=no\n' +
    'docker() { case "$1" in ' +
    'ps) [[ "$MODE" != list-failure ]] || return 1; ' +
    'if [[ "$removed" == no && "$MODE" != absent || "$MODE" == remains ]]; then printf "%s\\n" "$FIXTURE_ID"; fi;; ' +
    'inspect) [[ "$MODE" != inspect-failure ]] || return 1; ' +
    'if [[ "$MODE" == foreign ]]; then printf "%s 999\\n" "$FIXTURE_ID"; else printf "%s 123\\n" "$FIXTURE_ID"; fi;; ' +
    'rm) [[ "$2" == -f && "$3" == "$FIXTURE_ID" ]] || return 98; ' +
    'printf "remove %s\\n" "$3" >&2; [[ "$MODE" != remove-failure ]] || return 1; removed=yes;; ' +
    '*) return 99;; esac; }',
    'remove_owned_container "$FIXTURE_ID"', { env: { ...process.env, MODE: mode, FIXTURE_ID: id } });
  assert.equal(fixture("valid").status, 0);
  assert.match(fixture("valid").error, /remove /);
  assert.equal(fixture("absent").status, 0);
  for (const mode of ["foreign", "inspect-failure", "list-failure"]) {
    const result = fixture(mode);
    assert.notEqual(result.status, 0, mode);
    assert.doesNotMatch(result.error, /remove /, mode);
  }
  for (const mode of ["remove-failure", "remains"]) assert.notEqual(fixture(mode).status, 0, mode);
  const invalid = fixture("valid", "other-container");
  assert.notEqual(invalid.status, 0);
  assert.doesNotMatch(invalid.error, /remove /);
});

test("deferred Go cases require actual same-candidate owner execution", t => {
  const root = mkdtempSync(join(tmpdir(), "bthwani-deferred-tests-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const revision = "a".repeat(40);
  const files = ["deferred.tsv", "fresh.tsv", "measured.tsv"].map(name => join(root, name));
  const receipt = (file, names, sha = revision) => writeFileSync(file, ["revision\t" + sha, ...names, ""].join("\n"));
  const history = "owner/store\tTestCityPolicyHistoryRealPostgres";
  const publication = "owner/store\tTestOperatorPublicationReviewRealPostgres";
  const fresh = "owner/wlt\tTestFreshWalletRuntimeAdmission";
  const sub = "owner/identity\tTestIdentity/child";
  const verify = () => run('source tests/infra/verify-owner-postgres-ci.sh',
    'verify_deferred_owner_tests "$DEFERRED" "$FRESH" "$MEASURED" "$REVISION"', {
      env: { ...process.env, DEFERRED: files[0].replaceAll("\\", "/"), FRESH: files[1].replaceAll("\\", "/"),
        MEASURED: files[2].replaceAll("\\", "/"), REVISION: revision },
    });
  receipt(files[0], [history, publication, fresh, sub]);
  receipt(files[1], [fresh]);
  receipt(files[2], [history, publication, sub, "owner/store\tTestAlreadyPassed"]);
  assert.equal(verify().status, 0);
  for (const invalid of [
    [history, sub], [history, publication, "owner/identity\tTestIdentity"],
    [history, publication, "owner/other\tTestIdentity/child"],
  ]) {
    receipt(files[2], invalid);
    assert.notEqual(verify().status, 0);
  }
  receipt(files[2], [history, publication, sub], "b".repeat(40));
  assert.notEqual(verify().status, 0);
  receipt(files[2], [history, publication, sub, "malformed"]);
  assert.notEqual(verify().status, 0);
  receipt(files[2], [history, publication, sub]);
  receipt(files[0], [history, publication, fresh, sub, sub]);
  assert.notEqual(verify().status, 0);
  receipt(files[0], [history, publication, fresh, sub]);
  rmSync(files[1]);
  assert.notEqual(verify().status, 0);
});

test("Sonar requires the complete unchanged native owner coverage receipt", t => {
  const cwd = mkdtempSync(join(tmpdir(), "bthwani-ci-reports-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const folder = join(cwd, "coverage", "owner-postgres");
  mkdirSync(folder, { recursive: true });
  mkdirSync(join(cwd, "tests", "infra"), { recursive: true });
  writeFileSync(join(cwd, "tests", "infra", "verify-owner-postgres-ci.sh"),
    readFileSync(new URL("../../tests/infra/verify-owner-postgres-ci.sh", import.meta.url)));
  const reports = ["lcov.info", "identity-go.out", "dsh-go.out", "wlt-go.out"]
    .map(name => join(cwd, "coverage", name));
  const profile = "mode: atomic\nexample.invalid/fixture.go:1.1,1.2 1 1\n";
  const names = ["identity.test-1.out", "dsh.test-2.out"];
  const receipt = join(folder, "reports.sha256");
  const manifest = [...names].sort().map(name => createHash("sha256").update(profile).digest("hex") + " *" + name).join("\n") + "\n";
  const check = () => run("", step("sonar", "Require every coverage report"), { cwd });
  for (const report of reports) writeFileSync(report, "fixture");
  for (const name of names) writeFileSync(join(folder, name), profile);
  const seal = () => run("", 'source tests/infra/verify-owner-postgres-ci.sh\ncd coverage/owner-postgres\n' +
    'mapfile -t receipts < <(sha256sum --binary -- ' + names.join(" ") + ')\n' +
    `seal_owner_profiles . ${names.length} "\${receipts[@]}"`, { cwd });
  assert.equal(seal().status, 0);
  assert.equal(readFileSync(receipt, "utf8"), manifest);
  assert.notEqual(seal().status, 0, "refuse replacement of producer receipt");
  assert.equal(check().status, 0);
  for (const report of reports) {
    rmSync(report);
    assert.notEqual(check().status, 0);
    writeFileSync(report, "");
    assert.notEqual(check().status, 0);
    writeFileSync(report, "fixture");
  }
  for (const path of [receipt, ...names.map(name => join(folder, name))]) {
    const original = readFileSync(path);
    rmSync(path);
    assert.notEqual(check().status, 0, "missing " + path);
    writeFileSync(path, "");
    assert.notEqual(check().status, 0, "empty " + path);
    writeFileSync(path, original);
  }
  writeFileSync(join(folder, names[0]), profile.replace("1 1", "1 2"));
  assert.notEqual(check().status, 0, "altered report");
  writeFileSync(join(folder, names[0]), profile);
  const extra = join(folder, "extra.out");
  writeFileSync(extra, profile);
  assert.notEqual(check().status, 0, "unrecorded report");
  rmSync(extra);
  for (const invalid of [manifest + manifest, manifest.replace(names[0], "../" + names[0]), manifest + "invalid\n"]) {
    writeFileSync(receipt, invalid);
    assert.notEqual(check().status, 0, "invalid receipt");
  }
  writeFileSync(receipt, manifest);
  assert.equal(check().status, 0);
});

test("CI admits development and main pushes, manual dispatch and integration PRs", () => {
  assert.deepEqual(workflow.on, {
    push: { branches: ["main", "codex/**"] },
    workflow_dispatch: { inputs: { check: {
      description: "Full CI or a scoped development check (not merge acceptance)", required: true,
      type: "choice", default: "affected", options: ["affected","shared-tests","full","validation","quality","typescript-tests","backend","race-all","race-identity","race-dsh","race-wlt","security"],
    }, comparison_base: { description: "Optional ancestor SHA for affected checks (otherwise merge base with main)", required: false, type: "string" }, expected_sha: { description: "Exact dispatch commit SHA (required on development branches)", required: false, type: "string" } } },
    pull_request: { branches: ["main"] },
  });
  assert.deepEqual(workflow.permissions, { contents: "read" });
  assert.equal(workflow["run-name"], "CI / " + expression("github.event_name == 'pull_request' && 'Integration acceptance' || github.event_name == 'workflow_dispatch' && format('Manual {0}', inputs.check) || github.ref == 'refs/heads/main' && 'Main integration' || 'Development validation'") + " / " + expression("github.head_ref || github.ref_name") + expression("github.event_name == 'workflow_dispatch' && inputs.check == 'affected' && format(' / base:{0}', inputs.comparison_base || 'merge-base-main') || ''"));
  assert.equal(workflow.concurrency.group, "ci-" + expression("github.ref") + "-" + expression("github.event_name") + "-" + expression("inputs.check || 'automatic'") + "-" + expression("inputs.comparison_base || 'default'") + "-" + expression("github.event_name == 'workflow_dispatch' && startsWith(github.ref, 'refs/heads/codex/') && github.sha || 'latest'") + "-" + expression("github.event_name == 'workflow_dispatch' && (startsWith(github.ref, 'refs/heads/codex/') || inputs.expected_sha != '') && inputs.expected_sha != github.sha && 'rejected' || 'admitted'"));
  assert.equal(workflow.concurrency["cancel-in-progress"], true);
  const setupGo = workflow.jobs.backend.steps.find(item => item.name === "Set up pinned Go");
  assert.equal(setupGo.with.cache, true);
  assert.deepEqual(setupGo.with["cache-dependency-path"].trim().split(/\r?\n/), [
    "services/identity/backend/go.sum",
    "services/dsh/backend/go.sum",
    "services/wlt/backend/go.sum",
  ]);
  assert.equal(workflow.jobs.workspace.if, expression("github.event_name == 'workflow_dispatch' || (github.event_name == 'pull_request' && !startsWith(github.head_ref, 'archive/')) || github.ref == 'refs/heads/main' || startsWith(github.ref, 'refs/heads/codex/')"));
  assert.equal(workflow.jobs.sonar.if,
    expression("(github.event_name != 'workflow_dispatch' || inputs.check == 'full') && ((github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository) || github.ref == 'refs/heads/main')"));
});

test("manual dispatch admits only supported refs and checks; partial jobs cannot substitute for full CI", () => {
  const check = step("workspace", "Admit manual development scope");
  const sha = "b".repeat(40);
  const admit = (ref, scope, base = "", expected = sha) => run("", check, { env: { ...process.env, GITHUB_REF: ref, GITHUB_SHA: sha, CHECK: scope, REQUESTED_BASE: base, EXPECTED_SHA: expected } });
  for (const invalid of ["", "HEAD", "c".repeat(40), "b".repeat(39), "x; exit 0"]) {
    assert.notEqual(admit("refs/heads/codex/development", "validation", "", invalid).status, 0);
  }
  assert.equal(admit("refs/heads/codex/development", "validation", "", sha.toUpperCase()).status, 0);
  assert.equal(admit("refs/heads/main", "full", "", "").status, 0);
  assert.notEqual(admit("refs/heads/main", "full", "", "c".repeat(40)).status, 0);
  const choices = workflow.on.workflow_dispatch.inputs.check.options;
  for (const ref of ["refs/heads/main", "refs/heads/codex/development"]) {
    for (const scope of choices) assert.equal(admit(ref, scope).status, 0);
  }
  for (const ref of ["refs/heads/archive/legacy", "refs/tags/v1", "refs/heads/unknown"]) {
    assert.notEqual(admit(ref, "full").status, 0);
  }
  for (const scope of ["", "unknown", "race-arbitrary", "full; exit 0"]) {
    assert.notEqual(admit("refs/heads/codex/development", scope).status, 0);
  }
  const base = "a".repeat(40);
  assert.equal(admit("refs/heads/codex/development", "affected", base).status, 0);
  for (const scope of choices.filter(scope => scope !== "affected")) assert.notEqual(admit("refs/heads/codex/development", scope, base).status, 0);
  for (const invalid of ["HEAD", "a".repeat(39), "A".repeat(40), "x; exit 0"]) {
    assert.notEqual(admit("refs/heads/codex/development", "affected", invalid).status, 0);
  }
  for (const [job, scope] of [["quality", "quality"], ["typescript_tests", "typescript-tests"], ["backend", "backend"], ["security", "security"]]) {
    assert.equal(workflow.jobs[job].if, expression("github.event_name == 'pull_request' || (github.event_name == 'push' && github.ref == 'refs/heads/main') || (github.event_name == 'workflow_dispatch' && inputs.check == 'full') || (github.event_name == 'workflow_dispatch' && inputs.check == '" + scope + "')"));
    assert.deepEqual(workflow.jobs[job].needs, "workspace");
  }
  const race = workflow.jobs.race_diagnostic;
  assert.equal(race.if, expression("github.event_name == 'workflow_dispatch' && startsWith(inputs.check, 'race-')"));
  assert.equal(race["runs-on"], "ubuntu-24.04");
  assert.equal(race.strategy["fail-fast"], false);
  assert.equal(race.strategy.matrix.module, expression("fromJSON(inputs.check == 'race-all' && '[\"race-identity\",\"race-dsh\",\"race-wlt\"]' || format('[\"{0}\"]', inputs.check))"));
  assert.deepEqual(race.env, { GOTOOLCHAIN: "local", GOWORK: "off", CGO_ENABLED: "1", CC: "gcc" });
  assert.equal(race.steps[0].with.ref, expression("env.CI_SOURCE_SHA"));
  assert.equal(race.steps[0].with["persist-credentials"], false);
  assert.ok(!workflow.jobs.required_ci.needs.includes("race_diagnostic"));
  assert.ok(!workflow.jobs.sonar.needs.includes("race_diagnostic"));
  assert.equal(race.steps.filter(item => item.name === "Verify exact candidate checkout").length, 2);
  assert.ok(race.steps.every(item => !item.uses?.startsWith("actions/upload-artifact@")));
  const command = step("race_diagnostic", "Execute scoped hosted Go Race");
  // Stub the native entrypoint to verify dispatch only; never execute Race locally.
  const dispatch = scope => run('node() { printf "%s\\n" "$*"; return "$FIXTURE_EXIT"; }', command,
    { env: { ...process.env, CHECK: scope, FIXTURE_EXIT: "0" } });
  assert.equal(dispatch("race-all").output.trim(), "tools/dev/check-go.mjs --ci");
  for (const owner of ["identity", "dsh", "wlt"]) {
    const result = dispatch("race-" + owner);
    assert.equal(result.status, 0);
    assert.equal(result.output.trim(), "tools/dev/check-go.mjs --ci --module=" + owner);
  }
  for (const scope of ["race-unknown", "full", "race-dsh; echo bad"]) {
    assert.notEqual(dispatch(scope).status, 0);
    assert.equal(dispatch(scope).output, "");
  }
  assert.equal(run('node() { return 19; }', command, { env: { ...process.env, CHECK: "race-dsh" } }).status, 19);
});

test("development push stays dependency-free and lints workflow inputs only when necessary", () => {
  const workspace = workflow.jobs.workspace;
  const checkout = workspace.steps.find(item => item.name === "Checkout candidate");
  assert.equal(checkout.with["fetch-depth"], expression("github.event_name == 'push' && startsWith(github.ref, 'refs/heads/codex/') && 2 || 1"));
  assert.ok(workspace.steps.every(item => !/pnpm install|nx affected|check-go|check:coverage/.test(item.run ?? "")));
  const lint = workspace.steps.find(item => item.name === "Validate GitHub Actions definitions with checksum-pinned Actionlint");
  assert.equal(lint.env.DEV_PUSH, expression("github.event_name == 'push' && startsWith(github.ref, 'refs/heads/codex/')"));
  assert.equal(lint.env.BEFORE, expression("github.event.before"));
  const candidate = "b".repeat(40);
  const before = "a".repeat(40);
  const fixture = (development, previous, present, diff) => run(
    'git() { case "$1" in cat-file) return "$PRESENT";; diff) printf "%s\\n" "$*"; return "$DIFF";; *) return 99;; esac; }\n' +
    'mktemp() { echo LINT_REQUIRED >&2; return 73; }',
    lint.run, { env: { ...process.env, DEV_PUSH: development, BEFORE: previous,
      CI_SOURCE_SHA: candidate, PRESENT: String(present), DIFF: String(diff), RUNNER_TEMP: "/tmp" } });
  const unchanged = fixture("true", before, 0, 0);
  assert.equal(unchanged.status, 0);
  assert.match(unchanged.output, /Workflow inputs unchanged/);
  assert.match(unchanged.output, /\.github\/workflows \.github\/actions \.github\/actionlint\.yaml \.github\/actionlint\.yml/);
  for (const args of [["true", before, 0, 1], ["true", before, 0, 2], ["true", before, 1, 0],
    ["true", "0".repeat(40), 1, 0], ["true", "", 0, 0], ["false", before, 0, 0]]) {
    assert.equal(fixture(...args).status, 73);
  }
});

test("development push and manual affected scope use native Nx without merge acceptance", () => {
  const affected = workflow.jobs.affected;
  assert.equal(affected.if, expression("(github.event_name == 'push' && startsWith(github.ref, 'refs/heads/codex/')) || (github.event_name == 'workflow_dispatch' && (inputs.check == 'affected' || inputs.check == 'shared-tests'))"));
  assert.equal(affected.needs, "workspace");
  assert.equal(affected.steps[0].with.ref, expression("env.CI_SOURCE_SHA"));
  assert.equal(affected.steps[0].with["fetch-depth"], expression("github.event_name == 'workflow_dispatch' && inputs.check == 'shared-tests' && 1 || 0"));
  assert.equal(affected.steps[0].with["persist-credentials"], false);
  assert.equal(affected.steps.filter(item => item.name === "Verify exact candidate checkout").length, 2);
  assert.ok(!workflow.jobs.required_ci.needs.includes("affected"));
  assert.ok(!workflow.jobs.sonar.needs.includes("affected"));
  assert.ok(affected.steps.every(item => !item.uses?.startsWith("actions/upload-artifact@")));
  const nxCache = affected.steps.find(item => item.name === "Cache Nx deterministic task results");
  assert.ok(nxCache.uses.startsWith("actions/cache@"));
  assert.equal(nxCache.with.path, ".nx/cache");
  const nxConfig = JSON.parse(readFileSync(new URL("../../nx.json", import.meta.url), "utf8"));
  assert.equal(nxConfig.targetDefaults.test.cache, false);
  assert.equal(affected.steps.find(item => item.name === "Run native affected project checks").if, expression("github.event_name == 'push' || inputs.check == 'affected'"));
  const shared = affected.steps.find(item => item.name === "Run shared source tests");
  assert.equal(shared.if, expression("github.event_name == 'workflow_dispatch' && inputs.check == 'shared-tests'"));
  assert.equal(shared.run, "node tools/dev/run-coverage.mjs --shared");
  const command = step("affected", "Run native affected project checks");
  assert.match(command, /git merge-base refs\/remotes\/origin\/main "\$CI_SOURCE_SHA"/);
  assert.match(command, /pnpm exec nx affected -t typecheck,test --base="\$base" --head="\$CI_SOURCE_SHA" --parallel=4/);
  const fixture = (baseExit, nxExit, diffExit, testExit, requested = "", before = "") => run(
    'git() { case "$1" in merge-base) if [ "$2" = "--is-ancestor" ]; then return "$BASE_EXIT"; fi; printf "base"; return "$BASE_EXIT";; diff) return "$DIFF_EXIT";; *) return 99;; esac; }\n' +
    'pnpm() { printf "nx %s\\n" "$*"; return "$NX_EXIT"; }\n' +
    'node() { printf "tests %s\\n" "$*"; return "$TEST_EXIT"; }',
    command, { env: { ...process.env, CI_SOURCE_SHA: "head", REQUESTED_BASE: requested, BEFORE: before, BASE_EXIT: String(baseExit), NX_EXIT: String(nxExit),
      DIFF_EXIT: String(diffExit), TEST_EXIT: String(testExit) } });
  assert.equal(fixture(0, 0, 0, 0).status, 0);
  assert.doesNotMatch(fixture(0, 0, 0, 0).output, /tests tools\/dev\/run-coverage.mjs --shared/);
  assert.match(fixture(0, 0, 1, 0).output, /tests tools\/dev\/run-coverage.mjs --shared/);
  assert.equal(fixture(0, 0, 1, 0).status, 0);
  const base = "a".repeat(40);
  const before = "c".repeat(40);
  const pushIncremental = fixture(0, 0, 0, 0, "", before);
  assert.equal(pushIncremental.status, 0);
  assert.match(pushIncremental.output, new RegExp("--base=" + before));
  const pushZeroBefore = fixture(0, 0, 0, 0, "", "0".repeat(40));
  assert.equal(pushZeroBefore.status, 0);
  assert.match(pushZeroBefore.output, /--base=base/);
  const explicit = fixture(0, 0, 0, 0, base, before);
  assert.equal(explicit.status, 0);
  assert.match(explicit.output, new RegExp("--base=" + base));
  assert.notEqual(fixture(1, 0, 0, 0, base).status, 0);
  assert.notEqual(fixture(0, 0, 0, 0, "HEAD").status, 0);
  for (const failure of [[1,0,0,0],[0,1,0,0],[0,0,2,0],[0,0,1,1]]) {
    assert.notEqual(fixture(...failure).status, 0);
  }
});

test("CodeQL preserves full default-setup language coverage and exact-candidate upload", () => {
  const codeql = YAML.parse(readFileSync(new URL("../../.github/workflows/codeql.yml", import.meta.url), "utf8"));
  assert.deepEqual(codeql.on.push.branches, ["main"]);
  assert.deepEqual(codeql.on.pull_request.branches, ["main"]);
  assert.ok(codeql.on.schedule.length);
  assert.deepEqual(codeql.on.workflow_dispatch, { inputs: { expected_sha: { description: "Exact dispatch commit SHA (required on development branches)", required: false, type: "string" } } });
  assert.equal(codeql["run-name"], "CodeQL / " + expression("github.event_name") + " / " + expression("github.head_ref || github.ref_name"));
  assert.equal(codeql.concurrency.group, "codeql-" + expression("github.ref") + "-" + expression("github.event_name") + "-" + expression("startsWith(github.ref, 'refs/heads/codex/') && github.sha || 'latest'") + "-" + expression("github.event_name == 'workflow_dispatch' && (startsWith(github.ref, 'refs/heads/codex/') || inputs.expected_sha != '') && inputs.expected_sha != github.sha && 'rejected' || 'admitted'"));
  assert.equal(codeql.concurrency["cancel-in-progress"], true);
  assert.deepEqual(codeql.permissions, { contents: "read" });
  assert.equal(codeql.env.CODEQL_SOURCE_SHA, expression("github.event.pull_request.head.sha || github.sha"));
  const scan = codeql.jobs.analyze;
  assert.deepEqual(scan.permissions, { contents: "read", "security-events": "write" });
  assert.equal(scan.if, expression("(github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository) && (github.event_name != 'workflow_dispatch' || github.ref == 'refs/heads/main' || startsWith(github.ref, 'refs/heads/codex/'))"));
  assert.equal(scan.strategy["fail-fast"], false);
  assert.deepEqual(scan.strategy.matrix.include, [
    { language: "actions", "build-mode": "none" },
    { language: "go", "build-mode": "autobuild" },
    { language: "javascript-typescript", "build-mode": "none" },
    { language: "python", "build-mode": "none" },
  ]);
  const admission = scan.steps[0];
  assert.equal(admission.name, "Admit manual dispatch candidate");
  assert.equal(admission.if, expression("github.event_name == 'workflow_dispatch'"));
  assert.deepEqual(admission.env, { EXPECTED_SHA: expression("inputs.expected_sha") });
  const sha = "b".repeat(40);
  const admit = (ref, expected) => run("", admission.run, { env: { ...process.env, GITHUB_REF: ref, GITHUB_SHA: sha, EXPECTED_SHA: expected } });
  assert.equal(admit("refs/heads/codex/development", sha).status, 0);
  assert.equal(admit("refs/heads/main", "").status, 0);
  for (const invalid of ["", "HEAD", "c".repeat(40), "b".repeat(39), "x; exit 0"]) assert.notEqual(admit("refs/heads/codex/development", invalid).status, 0);
  assert.notEqual(admit("refs/heads/main", "c".repeat(40)).status, 0);
  assert.equal(scan.steps[1].with.ref, expression("env.CODEQL_SOURCE_SHA"));
  assert.equal(scan.steps[1].with["persist-credentials"], false);
  const go = scan.steps.find(item => item.name === "Set up pinned Go");
  assert.equal(go.if, expression("matrix.language == 'go'"));
  assert.equal(go.with["go-version-file"], ".go-version");
  const init = scan.steps.find(item => item.name === "Initialize CodeQL");
  const analyze = scan.steps.find(item => item.name === "Perform CodeQL analysis");
  assert.match(init.uses, /^github\/codeql-action\/init@[a-f0-9]{40}$/);
  assert.equal(analyze.uses, init.uses.replace("/init@", "/analyze@"));
  assert.deepEqual(init.with, {
    languages: expression("matrix.language"), "build-mode": expression("matrix.build-mode"), queries: "security-extended",
  });
  assert.deepEqual(analyze.with, {
    category: "/language:" + expression("matrix.language"),
    ref: expression("github.event_name == 'pull_request' && format('refs/pull/{0}/head', github.event.pull_request.number) || github.ref"),
    sha: expression("env.CODEQL_SOURCE_SHA"), "wait-for-processing": true,
  });
  assert.equal(Object.hasOwn(scan, "continue-on-error"), false);
  assert.ok(scan.steps.every(item => !Object.hasOwn(item, "continue-on-error")));
});

test("affected development preserves the canonical application source check when its inputs change", () => {
  const command = step("affected", "Run native affected project checks");
  const fixture = (appDiff, check) => run(
    'git() { case "$1" in merge-base) echo base;; diff) case " $* " in *" -- apps packages "*) return "$APP_DIFF";; *) return 0;; esac;; *) return 99;; esac; }\n' +
    'pnpm() { printf "%s\\n" "$*"; if [ "$1" = "check:apps:source" ]; then return "$APP_CHECK"; fi; }\n' +
    'node() { return 97; }', command,
    { env: { ...process.env, CI_SOURCE_SHA: "head", REQUESTED_BASE: "", APP_DIFF: String(appDiff), APP_CHECK: String(check) } });
  assert.equal(fixture(0, 0).status, 0);
  assert.doesNotMatch(fixture(0, 0).output, /check:apps:source/);
  assert.equal(fixture(1, 0).status, 0);
  assert.match(fixture(1, 0).output, /^check:apps:source$/m);
  assert.equal(fixture(2, 0).status, 2);
  const failure = fixture(1, 19);
  assert.equal(failure.status, 19);
  assert.doesNotMatch(failure.output, /exec nx affected/);
});
