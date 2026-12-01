import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

test("native Git hooks inspect the actual index and every outgoing commit without requiring a clean checkout", () => {
  const fixture = mkdtempSync(join(tmpdir(), "bthwani-git-hooks-"));
  const source = join(fixture, "source");
  const remote = join(fixture, "remote.git");
  const config = join(fixture, "empty-config");
  const marker = "ghp_" + "a".repeat(30);
  writeFileSync(config, "");
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("GIT_"))),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: config,
    GIT_TERMINAL_PROMPT: "0",
    LC_ALL: "C",
  };
  function git(args, expectedRejection = null) {
    const result = spawnSync("git", args, { cwd: fixture, env, encoding: "utf8", windowsHide: true, timeout: 30000 });
    assert.ifError(result.error);
    assert.ok(!(result.stdout + result.stderr).includes(marker), "secret value must never enter hook logs");
    assert.equal(typeof result.status, "number", "Git must exit normally");
    if (expectedRejection) {
      assert.notEqual(result.status, 0, "Git must reject the invalid operation");
      assert.match(result.stdout + result.stderr, expectedRejection);
    }
    else assert.equal(result.status, 0, result.stderr);
    return result.stdout.trimEnd();
  }
  const local = (args, expectedRejection = null) => git(["-C", source, ...args], expectedRejection);
  const head = () => local(["rev-parse", "HEAD"]);
  const remoteHead = () => git(["--git-dir", remote, "rev-parse", "refs/heads/fixture"]);
  const write = (name, contents) => writeFileSync(join(source, name), contents);
  function commit(contents) {
    write("main.txt", contents);
    local(["add", "--", "main.txt"]);
    local(["commit", "-qm", "synthetic fixture"]);
    return head();
  }

  try {
    git(["init", "-q", "-b", "fixture", source]);
    git(["init", "-q", "--bare", "-b", "fixture", remote]);
    local(["config", "user.name", "Synthetic fixture"]);
    local(["config", "user.email", "fixture@example.invalid"]);
    local(["config", "core.autocrlf", "false"]);
    write("main.txt", "base\n");
    write("peer.txt", "peer\n");
    local(["add", "--", "main.txt", "peer.txt"]);
    local(["commit", "-qm", "baseline"]);
    const base = head();
    local(["push", "-q", remote, `${base}:refs/heads/fixture`]);

    // Construct invalid historical objects before activating the hook in this disposable repository.
    const valid = commit("valid\n");
    commit("invalid intermediate  \n");
    const repaired = commit("repaired final tree\n");
    write("main.txt", marker + "\n");
    local(["add", "--", "main.txt"]);
    const secretTree = local(["write-tree"]);
    const badSecret = local(["commit-tree", secretTree, "-p", valid, "-m", "synthetic secret"]);
    const safeTree = local(["rev-parse", valid + "^{tree}"]);
    const repairedSecret = local(["commit-tree", safeTree, "-p", badSecret, "-m", "synthetic repair"]);
    write("main.txt", "repaired final tree\n");
    local(["add", "--", "main.txt"]);
    mkdirSync(join(source, "tools", "security"), { recursive: true });
    copyFileSync(fileURLToPath(new URL("../security/verify-secrets.mjs", import.meta.url)), join(source, "tools", "security", "verify-secrets.mjs"));
    local(["config", "core.hooksPath", fileURLToPath(new URL("./git-hooks", import.meta.url)).replaceAll("\\", "/")]);

    write("main.txt", "invalid staged  \n");
    local(["add", "--", "main.txt"]);
    write("main.txt", "repaired working bytes\n");
    local(["commit", "-qm", "reject staged bytes"], /trailing whitespace/);
    assert.equal(head(), repaired);

    write("main.txt", "<<<<<<< HEAD\nconflict\n");
    local(["add", "--", "main.txt"]);
    local(["commit", "-qm", "reject conflict marker"], /leftover conflict marker/);
    assert.equal(head(), repaired);

    write("main.txt", marker + "\n");
    local(["add", "--", "main.txt"]);
    write("main.txt", "safe working bytes\n");
    local(["commit", "-qm", "reject staged secret"], /likely secret marker in immutable bytes/);
    assert.equal(head(), repaired);

    write("main.txt", marker + "\n");
    local(["commit", "--only", "-qm", "reject alternate index secret", "--", "main.txt"], /likely secret marker in immutable bytes/);
    assert.equal(head(), repaired);

    write("main.txt", "independent valid work\n");
    write("peer.txt", marker + "\n");
    local(["add", "--", "peer.txt"]);
    const peerBlob = local(["rev-parse", ":peer.txt"]);
    local(["commit", "--only", "-qm", "owned paths only", "--", "main.txt"]);
    assert.notEqual(head(), repaired);
    assert.equal(local(["rev-parse", ":peer.txt"]), peerBlob);
    assert.match(local(["status", "--short"]), /^M {2}peer\.txt$/m);

    // The explicit outgoing object, not the moving HEAD or another writer's index, controls Push.
    local(["push", "-q", remote, `${valid}:refs/heads/fixture`]);
    assert.equal(remoteHead(), valid);
    local(["push", remote, repairedSecret + ":refs/heads/fixture"], /PRE_PUSH_REJECT: invalid outgoing secret markers/);
    assert.equal(remoteHead(), valid);
    local(["push", remote, `${repaired}:refs/heads/fixture`], /PRE_PUSH_REJECT: invalid outgoing diff/);
    assert.equal(remoteHead(), valid);
    local(["push", remote, repairedSecret + ":refs/heads/fixture-secret"], /PRE_PUSH_REJECT: invalid outgoing secret markers/);
    local(["push", remote, `${repaired}:refs/heads/fixture-diff`], /PRE_PUSH_REJECT: invalid outgoing diff/);
    assert.equal(remoteHead(), valid);
    assert.equal(git(["--git-dir", remote, "for-each-ref", "--format=%(refname)", "refs/heads"]), "refs/heads/fixture");
    local(["push", "-q", remote, `${valid}:refs/heads/fixture-copy`]);
    assert.equal(git(["--git-dir", remote, "rev-parse", "refs/heads/fixture-copy"]), valid);
    const unpublished = local(["commit-tree", safeTree, "-p", valid, "-m", "publish on new branch"]);
    local(["push", "-q", remote, `${unpublished}:refs/heads/fixture-new`]);
    assert.equal(git(["--git-dir", remote, "rev-parse", "refs/heads/fixture-new"]), unpublished);

    const emptyRemote = join(fixture, "empty-remote.git");
    git(["init", "-q", "--bare", emptyRemote]);
    local(["push", "-q", emptyRemote, `${valid}:refs/heads/first`]);
    assert.equal(git(["--git-dir", emptyRemote, "rev-parse", "refs/heads/first"]), valid);

    // Exercise the native hook protocol directly without forcing a ref update.
    const protocol = join(fixture, "protocol");
    writeFileSync(protocol, `(delete) ${"0".repeat(base.length)} refs/heads/fixture ${valid}\n`);
    local(["hook", "run", `--to-stdin=${protocol}`, "pre-push", "--", remote, remote], /PRE_PUSH_REJECT: ref deletion/);
    writeFileSync(protocol, `refs/heads/fixture ${base} refs/heads/fixture ${valid}\n`);
    local(["hook", "run", `--to-stdin=${protocol}`, "pre-push", "--", remote, remote], /PRE_PUSH_REJECT: not a proven fast-forward/);
    assert.equal(remoteHead(), valid);
    assert.equal(local(["rev-parse", ":peer.txt"]), peerBlob);

    // Multiple outgoing refs share the same three commits and one immutable tree.
    // The original Git hook must scan each distinct blob once, not each file visit.
    const same1 = local(["commit-tree", safeTree, "-p", valid, "-m", "same immutable tree"]);
    const same2 = local(["commit-tree", safeTree, "-p", same1, "-m", "same immutable tree again"]);
    writeFileSync(protocol, [
      `refs/heads/fixture ${same2} refs/heads/fixture ${base}`,
      `refs/heads/second ${same1} refs/heads/second ${base}`,
    ].join("\n") + "\n");
    const repeated = spawnSync("git", ["-C", source, "hook", "run", `--to-stdin=${protocol}`, "pre-push", "--", remote, remote],
      { cwd: fixture, env, encoding: "utf8", windowsHide: true, timeout: 30000 });
    assert.ifError(repeated.error);
    assert.equal(repeated.status, 0, repeated.stderr);
    assert.match(repeated.stdout + repeated.stderr,
      /OUTGOING_SOURCE_PASS commits=3 trees=1 files=2 unique_blobs=2\b/);

    // A previously admitted blob under a newly forbidden path must still fail.
    // Build immutable objects without mutating the other writer's staged index.
    const blob = local(["rev-parse", valid + ":main.txt"]);
    const treeResult = spawnSync("git", ["-C", source, "mktree"], {
      cwd: fixture, env, encoding: "utf8", windowsHide: true, timeout: 30000,
      input: `100644 blob ${blob}\t.env\n100644 blob ${blob}\tmain.txt\n`,
    });
    assert.ifError(treeResult.error);
    assert.equal(treeResult.status, 0, treeResult.stderr);
    const forbidden = local(["commit-tree", treeResult.stdout.trim(), "-p", valid, "-m", "forbidden historical path"]);
    const repairedPath = local(["commit-tree", safeTree, "-p", forbidden, "-m", "remove forbidden path"]);
    local(["push", remote, repairedPath + ":refs/heads/fixture"], /forbidden tracked credential filename/);
    assert.equal(remoteHead(), valid);
    assert.equal(local(["rev-parse", ":peer.txt"]), peerBlob);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});
