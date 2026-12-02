import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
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

test("candidate admission rejects a different SHA, dirty source and Git failure", () => {
  const check = step("workspace", "Verify exact candidate checkout");
  const fixture = (status, output = "", head = "candidate") => run(
    'git() { case "$1" in rev-parse) printf "%s" "$FIXTURE_HEAD";; status) printf "%s" "$FIXTURE_STATUS"; return "$FIXTURE_EXIT";; *) return 99;; esac; }',
    check, { env: { ...process.env, CI_SOURCE_SHA: "candidate", FIXTURE_HEAD: head, FIXTURE_STATUS: output, FIXTURE_EXIT: String(status) } });
  assert.equal(fixture(0).status, 0);
  assert.equal(fixture(17).status, 17);
  assert.notEqual(fixture(0, "dirty").status, 0);
  assert.notEqual(fixture(0, "", "another-commit").status, 0);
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

test("required CI guard covers every independent CI job and rejects all non-success results", () => {
  const guard = workflow.jobs.required_ci;
  assert.equal(guard.name, "fast-guard");
  assert.equal(guard.if, expression("always()"));
  const expected = Object.keys(workflow.jobs).filter(name => name !== "required_ci").sort();
  assert.deepEqual([...guard.needs].sort(), expected);
  const [check] = guard.steps;
  assert.equal(check.env.RESULTS, expression("toJSON(needs)"));
  const results = Object.fromEntries(expected.map(name => [name, { result: "success" }]));
  const shell = value => run("", check.run, { env: { ...process.env, RESULTS: JSON.stringify(value) } });
  assert.equal(shell(results).status, 0);
  assert.notEqual(shell({}).status, 0);
  assert.notEqual(shell(undefined).status, 0);
  for (const name of expected) {
    for (const result of ["failure", "cancelled", "skipped", undefined]) {
      assert.notEqual(shell({ ...results, [name]: { result } }).status, 0, name + ":" + result);
    }
  }
});

test("Sonar consumes same-run reports from the exact tested source", () => {
  assert.equal(workflow.env.CI_SOURCE_SHA, expression("github.event.pull_request.head.sha || github.sha"));
  const checkoutRef = expression("env.CI_SOURCE_SHA");
  const sonar = workflow.jobs.sonar;
  assert.equal(sonar.name, "SonarQube Cloud Quality Gate");
  assert.equal(Object.hasOwn(workflow.jobs, "windows"), false);
  assert.deepEqual(sonar.needs, ["typescript_tests", "backend", "owner_postgres"]);
  for (const job of [...sonar.needs, "sonar"]) {
    assert.equal(workflow.jobs[job].steps[0].with.ref, checkoutRef);
    step(job, "Verify exact candidate checkout");
  }
  const producers = [
    ["typescript_tests", "js", "coverage", ["coverage/lcov.info"]],
    ["backend", "go", "coverage", ["coverage/identity-go.out", "coverage/dsh-go.out", "coverage/wlt-go.out"]],
    ["owner_postgres", "postgres", "coverage/owner-postgres", ["coverage/owner-postgres/*.out", "coverage/owner-postgres/reports.sha256"]],
  ];
  const downloads = sonar.steps.filter(item => item.uses?.startsWith("actions/download-artifact@"));
  assert.deepEqual(downloads.map(item => item.with), producers.map(([, kind, path]) => ({
    name: "sonar-" + kind + "-" + checkoutRef, path,
  })));
  for (const [job, kind, , paths] of producers) {
    const upload = workflow.jobs[job].steps.at(-1);
    assert.equal(upload.with.name, "sonar-" + kind + "-" + checkoutRef);
    assert.equal(upload.with["if-no-files-found"], "error");
    assert.deepEqual(upload.with.path.trim().split(/\r?\n/), paths);
    assert.deepEqual(workflow.jobs[job].needs, "workspace", "independent producers run concurrently");
  }
  assert.match(step("backend", "Verify real Go modules with race detector and measured coverage"), /check-go\.mjs --ci --sonar-report/);
  const postgres = workflow.jobs.owner_postgres;
  assert.equal(postgres.env.GOFLAGS, "-mod=readonly");
  assert.equal(postgres.env.GOTOOLCHAIN, "local");
  assert.equal(postgres.env.GOWORK, "off");
  const dependencyCheck = step("owner_postgres", "Verify locked Go dependencies before owner compilation");
  assert.match(dependencyCheck, /go mod download && go mod verify/);
  assert.ok(postgres.steps.findIndex(item => item.run === dependencyCheck) <
    postgres.steps.findIndex(item => item.name === "Verify isolated PostgreSQL owners and measure coverage"));
  assert.match(step("owner_postgres", "Verify isolated PostgreSQL owners and measure coverage"),
    /^bash tests\/infra\/verify-owner-postgres-ci\.sh --coverage$/m);
  assert.doesNotMatch(workflow.jobs.backend.steps.map(item => item.run ?? "").join("\n"), /verify-owner-postgres-ci\.sh/);
  const postgresReports = "coverage/owner-postgres/*.out";
  const sonarProperties = readFileSync(new URL("../../sonar-project.properties", import.meta.url), "utf8");
  const goReportPaths = sonarProperties.match(/^sonar\.go\.coverage\.reportPaths=(.+)$/m);
  assert.ok(goReportPaths?.[1].split(",").includes(postgresReports));
  assert.ok(sonar.steps.every(item => !/setup-go@|check:coverage|check-go\.mjs/.test(item.uses ?? item.run ?? "")));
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
    'seal_owner_profiles . ' + names.length + ' "${receipts[@]}"', { cwd });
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

test("CI admits one route for development PRs and main pushes", () => {
  assert.deepEqual(workflow.on, {
    push: { branches: ["main"] },
    pull_request: { branches: ["main"] },
  });
  assert.deepEqual(workflow.permissions, { contents: "read" });
  assert.equal(workflow.concurrency.group, "ci-" + expression("github.ref"));
  assert.equal(workflow.concurrency["cancel-in-progress"], true);
  assert.equal(workflow.jobs.sonar.if,
    expression("github.event_name == 'push' || github.event.pull_request.head.repo.full_name == github.repository"));
});
