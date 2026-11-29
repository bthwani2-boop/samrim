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
const build = step("containers", "Build, verify and scan canonical Compose images");

// Exercise real shell control flow, not real Docker, package installation or
// scanner evidence. The fixture functions deliberately cannot access those tools.
function run(setup, command) {
  const result = spawnSync(bash, ["--noprofile", "--norc", "-eo", "pipefail", "-c", setup + "\n" + command], {
    encoding: "utf8", windowsHide: true, timeout: 10000,
  });
  if (result.error) throw result.error;
  return { status: result.status, output: result.stdout.replaceAll("\r\n", "\n"), error: result.stderr };
}

test("workflow workspace admission preserves git status failures even when stdout is empty", () => {
  const check = step("workspace", "Check required Node and working tree");
  const fixture = (status, output = "") => run(
    'node() { :; }\ngit() { case "$2" in --short) :;; --porcelain) printf "%s" "' + output + '"; return ' + status + ';; *) return 99;; esac; }',
    check);
  assert.equal(fixture(0).status, 0);
  assert.equal(fixture(17).status, 17);
  assert.notEqual(fixture(0, "dirty").status, 0);
});

test("workflow package-store admission rejects command failure and empty output", () => {
  const check = step("quality", "Activate pinned pnpm");
  const fixture = (status, output = "") => run(
    'export GITHUB_OUTPUT=/dev/null\ncorepack() { :; }\npnpm() { case "$1" in --version) :;; store) printf "%s" "' + output + '"; return ' + status + ';; *) return 99;; esac; }',
    check);
  assert.equal(fixture(0, "/fixture/store").status, 0);
  assert.equal(fixture(19, "/fixture/store").status, 19);
  assert.notEqual(fixture(0).status, 0);
});

test("container candidate admission rejects failed Git commands before any Docker access", () => {
  const boundary = build.indexOf("\ncompose=(");
  assert.ok(boundary > 0);
  const admission = build.slice(0, boundary);
  const sha = "a".repeat(40);
  const fixture = (revision, status, dirty = "") => run(
    'export GITHUB_SHA=' + sha + '\ngit() { case "$1" in rev-parse) printf "%s" "$GITHUB_SHA"; return ' + revision +
    ';; status) printf "%s" "' + dirty + '"; return ' + status + ';; *) return 99;; esac; }',
    admission);
  assert.equal(fixture(0, 0).status, 0);
  assert.equal(fixture(17, 0).status, 17);
  assert.equal(fixture(0, 19).status, 19);
  assert.notEqual(fixture(0, 0, "dirty").status, 0);
});

test("container cleanup preserves prior failure and rejects unsuccessful cleanup", () => {
  const start = build.indexOf('\ncontainer=""');
  const end = build.indexOf("\ncurl ", start);
  assert.ok(start >= 0 && end > start);
  const cleanup = build.slice(start, end);
  const fixture = (bodyStatus, removeContainer, removeDirectory, container = "fixture") => run(
    'dir=fixture\ndocker() { [[ "$1" == rm && "$2" == fixture ]] || return 99; printf "container\\n"; return ' +
    removeContainer + '; }\nrm() { [[ "$*" == "-rf -- fixture" ]] || return 99; printf "directory\\n"; return ' + removeDirectory + '; }',
    cleanup + '\ncontainer="' + container + '"\nexit ' + bodyStatus);
  for (const [body, container, directory, expected] of [[0, 0, 0, 0], [23, 0, 0, 23], [0, 7, 0, 1], [0, 0, 8, 1], [23, 7, 8, 1]]) {
    const result = fixture(body, container, directory);
    assert.equal(result.status, expected, result.error);
    // The container command redirects stdout; directory cleanup must always run.
    assert.equal(result.output, "directory\n");
  }
  assert.equal(fixture(0, 99, 0, "").status, 0);
});
