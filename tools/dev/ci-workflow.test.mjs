import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import YAML from "yaml";

const workflow = YAML.parse(readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8"));
const bash = process.platform === "win32" ? join(process.env.ProgramFiles, "Git", "bin", "bash.exe") : "bash";
const step = (job, name) => {
  const matches = workflow.jobs[job].steps.filter(item => item.name === name);
  assert.equal(matches.length, 1, name);
  assert.equal(typeof matches[0].run, "string", name);
  return matches[0].run;
};

// Exercise real shell control flow. Fixtures cannot access external tools.
function run(setup, command) {
  const result = spawnSync(bash, ["--noprofile", "--norc", "-eo", "pipefail", "-c", setup + "\n" + command], {
    encoding: "utf8", windowsHide: true, timeout: 10000,
  });
  if (result.error) throw result.error;
  return { status: result.status, output: result.stdout.replaceAll("\r\n", "\n"), error: result.stderr };
}

test("workspace admission preserves git status failures even when stdout is empty", () => {
  const check = step("workspace", "Check required Node and working tree");
  const fixture = (status, output = "") => run(
    'node() { :; }\ngit() { case "$2" in --short) :;; --porcelain) printf "%s" "' + output + '"; return ' + status + ';; *) return 99;; esac; }',
    check);
  assert.equal(fixture(0).status, 0);
  assert.equal(fixture(17).status, 17);
  assert.notEqual(fixture(0, "dirty").status, 0);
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

test("local image construction and security admission are not CI dependencies", () => {
  assert.equal(Object.hasOwn(workflow.jobs, "containers"), false);
  for (const job of Object.values(workflow.jobs)) {
    for (const entry of job.steps ?? []) {
      assert.doesNotMatch(entry.run ?? "", /payment-mock\/smoke\.mjs|\btrivy\b|\bBTHWANI_BUILD_SHA\b|\bdocker\s+(?:image\s+)?build\b|\$\{?compose\[@\]\}?"?\s+build\b/i);
    }
  }
});

test("required CI guard covers every independent CI job and rejects all non-success results", () => {
  const guard = workflow.jobs.required_ci;
  const expected = Object.keys(workflow.jobs).filter(name => name !== "required_ci").sort();
  assert.deepEqual([...guard.needs].sort(), expected);
  const check = guard.steps.find(item => item.name === "Require all integration evidence");
  assert.ok(check);
  const env = Object.entries(check.env);
  assert.deepEqual(env.map(([, value]) => value.match(/needs\.([a-z_]+)\.result/)[1]).sort(), expected);
  const shell = (failure, state) => run(env.map(([name]) => name + "=" + (name === failure ? state : "success")).join("\n"), check.run);
  assert.equal(shell().status, 0);
  for (const [name] of env) {
    for (const state of ["failure", "cancelled", "skipped", ""]) assert.notEqual(shell(name, state).status, 0, name + ":" + state);
  }
});
