import assert from "node:assert/strict";
import test from "node:test";
import { evaluateIndex } from "./graphify-local.mjs";

const current = {
  repository: "d:/samrim",
  branch: "codex/close-as-you-go-20261120",
  head: "8661b0602f6fdc6988075594bfb48b3c556afe7c",
  worktree: "clean-fingerprint",
  sourceContent: "a".repeat(64),
  engineVersion: "0.9.123",
};
const indexed = {
  version: 3,
  ...current,
  graphSha256: "indexed-graph",
};

test("a verified graph is queryable when repository, branch, HEAD, edits and digest match", () => {
  assert.deepEqual(evaluateIndex(indexed, current, "indexed-graph"), {
    status: "PASS",
    queryable: true,
    reason: null,
  });
});

test("missing or incompatible index provenance blocks a query", () => {
  for (const value of [null, { ...indexed, version: 0 }, { ...indexed, version: 1 }, { ...indexed, version: 2 }, { ...indexed, engineVersion: undefined }]) {
    const result = evaluateIndex(value, current, "indexed-graph");
    assert.equal(result.queryable, false);
    assert.equal(result.status, "BLOCKED");
  }
});

test("an older engine or unknown content identity is diagnostic-only; a foreign repository is blocked", async () => {
  const { planSync } = await import("./graphify-local.mjs");
  const changedEngine = { ...current, engineVersion: "0.9.124" };
  const oldRecord = { ...indexed, sourceContent: undefined };
  for (const [record, state] of [[indexed, changedEngine], [oldRecord, current]]) {
    const result = evaluateIndex(record, state, "indexed-graph");
    assert.equal(result.status, "INVALIDATED");
    assert.equal(result.queryable, true);
    assert.match(result.reason, /engine|source content/);
    assert.equal(planSync(record, state, "indexed-graph"), "refresh");
  }
  assert.equal(evaluateIndex(indexed, { ...current, repository: "d:/another-repo" }, "indexed-graph").queryable, false);
});

test("Git metadata alone never invalidates a verified unchanged source corpus", () => {
  const result = evaluateIndex(indexed, { ...current, branch: "another-dev", head: "new-commit", worktree: "new-bookkeeping" }, "indexed-graph");
  assert.equal(result.queryable, true);
  assert.equal(result.status, "PASS");
});

for (const kind of ["modified", "staged", "untracked"]) {
  test(kind + " source content changes invalidate evidence but not diagnosis", () => {
    const result = evaluateIndex(indexed, { ...current, worktree: kind + "-snapshot", sourceContent: "b".repeat(64) }, "indexed-graph");
    assert.equal(result.queryable, true);
    assert.equal(result.status, "INVALIDATED");
    assert.match(result.reason, /source content/);
  });
}

test("unverified graph bytes are blocked even if the checkout identity is unchanged", () => {
  const result = evaluateIndex(indexed, current, "foreign-graph");
  assert.equal(result.queryable, false);
  assert.equal(result.status, "BLOCKED");
  assert.match(result.reason, /graph changed/);
  assert.equal(evaluateIndex(indexed, current, null).queryable, false);
});

test("source drift retains a verified graph but never admits a mismatched graph digest", () => {
  const changed = { ...current, head: "next-commit", worktree: "dirty", sourceContent: "c".repeat(64) };
  const result = evaluateIndex(indexed, changed, "indexed-graph");
  assert.equal(result.queryable, true);
  assert.match(result.reason, /source content/);
  assert.equal(evaluateIndex(indexed, changed, "other-digest").queryable, false);
});

test("ambiguous native interruption retains ownership until reviewed recovery", async () => {
  const runner = await import("./graphify-local.mjs");
  const { mkdtempSync, existsSync, readFileSync, rmSync, readdirSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "graphify-ambiguous-native-"));
  const lock = join(dir, "refresh.lock");
  try {
    const interruption = Object.assign(new Error("native timeout"), { preserveRefreshLock: true });
    assert.throws(() => runner.withRefreshLock(lock, () => { throw interruption; }), /native timeout/);
    assert.equal(existsSync(lock), true);
    const bytes = readFileSync(lock);
    assert.equal(JSON.parse(bytes).pid, process.pid);
    assert.throws(() => runner.withSyncRefreshLock(lock, () => assert.fail("second writer"), () => assert.fail("live owner must block")), /BLOCKED.*owner/);
    assert.deepEqual(readFileSync(lock), bytes);
    assert.deepEqual(readdirSync(dir), ["refresh.lock"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("explicit sync reuses matching admitted content across Git metadata and refreshes actual source drift", async () => {
  const runner = await import("./graphify-local.mjs");
  assert.equal(typeof runner.planSync, "function");
  assert.equal(runner.planSync(indexed, { ...current, dirty: false }, "indexed-graph"), "current");
  assert.equal(runner.planSync(indexed, { ...current, dirty: false, head: "next" }, "indexed-graph"), "current");
  assert.equal(runner.planSync(indexed, { ...current, dirty: false, branch: "other-dev" }, "indexed-graph"), "current");
  assert.equal(runner.planSync(indexed, { ...current, dirty: false }, "changed"), "refresh");
  assert.equal(runner.planSync(indexed, { ...current, dirty: true, worktree: "dirty" }, "indexed-graph"), "current");
  assert.equal(runner.planSync(indexed, { ...current, sourceContent: "b".repeat(64) }, "indexed-graph"), "refresh");
  assert.throws(() => runner.planSync(indexed, { ...current, dirty: false, repository: "d:/foreign" }, "indexed-graph"), /repository differs/);
  assert.equal(runner.planSync(null, current, "indexed-graph"), "refresh");
  assert.equal(runner.planSync({ ...indexed, version: 1 }, current, "indexed-graph"), "refresh");
  assert.equal(runner.planSync(null, { ...current, unsafeUntracked: 1 }, null), "deferred");
});

test("one exclusive lock covers the complete sync and is released on failure", async () => {
  const runner = await import("./graphify-local.mjs");
  const { mkdtempSync, existsSync, readFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "graphify-lock-test-"));
  const lock = join(dir, "refresh.lock");
  try {
    assert.equal(typeof runner.withRefreshLock, "function");
    assert.throws(() => runner.withRefreshLock(lock, () => {
      assert.equal(existsSync(lock), true);
      const owner = JSON.parse(readFileSync(lock, "utf8"));
      assert.equal(owner.pid, process.pid);
      assert.equal(owner.version, 1);
      assert.ok(Number.isFinite(Date.parse(owner.startedAt)));
      assert.throws(() => runner.withRefreshLock(lock, () => assert.fail("second writer")), /BLOCKED.*refresh/);
      assert.deepEqual(JSON.parse(readFileSync(lock, "utf8")), owner);
      throw new Error("simulated rebuild error");
    }), /simulated rebuild error/);
    assert.equal(existsSync(lock), false);
    assert.equal(runner.withRefreshLock(lock, () => "ok"), "ok");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reviewed lock recovery preserves evidence and refuses a live or changed lock", async () => {
  const runner = await import("./graphify-local.mjs");
  const { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { createHash } = await import("node:crypto");
  const dir = mkdtempSync(join(tmpdir(), "graphify-recover-test-"));
  const lock = join(dir, "refresh.lock");
  const digest = bytes => createHash("sha256").update(bytes).digest("hex");
  try {
    runner.withRefreshLock(lock, () => {
      const hash = digest(readFileSync(lock));
      assert.throws(() => runner.recoverRefreshLock(lock, hash, () => {}), /BLOCKED.*owner/);
      assert.equal(existsSync(lock), true);
    });
    writeFileSync(lock, "");
    const legacy = digest(readFileSync(lock));
    assert.throws(() => runner.recoverRefreshLock(lock, "0".repeat(64), () => {}), /BLOCKED.*changed/);
    assert.throws(() => runner.recoverRefreshLock(lock, legacy, () => { throw new Error("BLOCKED: native writer"); }), /native writer/);
    assert.equal(existsSync(lock), true);
    const saved = runner.recoverRefreshLock(lock, legacy, () => {});
    assert.equal(existsSync(lock), false);
    assert.equal(readFileSync(saved, "utf8"), "");
    assert.equal(runner.withRefreshLock(lock, () => "ok"), "ok");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a terminated lock owner leaves durable recovery evidence, without authorizing a concurrent writer", { timeout: 15000 }, async () => {
  const runner = await import("./graphify-local.mjs");
  const { mkdtempSync, readFileSync, existsSync, rmSync, readdirSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { createHash } = await import("node:crypto");
  const { spawn } = await import("node:child_process");
  const { once } = await import("node:events");
  const dir = mkdtempSync(join(tmpdir(), "graphify-crashed-owner-"));
  const lock = join(dir, "refresh.lock");
  const script = `import { withRefreshLock } from ${JSON.stringify(new URL("./graphify-local.mjs", import.meta.url).href)};
    withRefreshLock(process.argv[1], () => { process.stdout.write("locked"); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,30000); });`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script, lock], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  const closed = once(child, "exit");
  try {
    const [chunk] = await once(child.stdout, "data");
    assert.equal(chunk.toString(), "locked");
    const bytes = readFileSync(lock);
    assert.equal(JSON.parse(bytes).pid, child.pid);
    const hash = createHash("sha256").update(bytes).digest("hex");
    assert.throws(() => runner.recoverRefreshLock(lock, hash, () => {}), /BLOCKED.*owner/);
    assert.throws(() => runner.withRefreshLock(lock, () => assert.fail("concurrent refresh")), /BLOCKED.*refresh/);
    child.kill("SIGKILL");
    await closed;
    assert.equal(existsSync(lock), true);
    assert.throws(() => runner.withSyncRefreshLock(lock, () => assert.fail("unverified native writer"), () => { throw new Error("BLOCKED: native writer"); }), /native writer/);
    assert.deepEqual(readFileSync(lock), bytes);
    assert.equal(runner.withSyncRefreshLock(lock, () => "recovered", () => assert.ok(child.exitCode !== null || child.signalCode !== null)), "recovered");
    assert.equal(existsSync(lock), false);
    const saved = readdirSync(dir).find(name => name.startsWith("refresh.lock.recovered-"));
    assert.deepEqual(readFileSync(join(dir, saved)), bytes);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await closed;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Git events never write the local index; the sole sync path reconciles changes", {
  skip: process.env.BTHWANI_GRAPHIFY_INTEGRATION !== "1",
  timeout: 600000,
}, async () => {
  const { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, openSync, closeSync, fstatSync, futimesSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { spawnSync } = await import("node:child_process");
  const dir = mkdtempSync(join(tmpdir(), "bthwani-graphify-integration-"));
  const script = "tools/dev/graphify-local.mjs";
  const stamp = join(dir, "graphify-out", "local-index-state.json");
  const gitExe = process.platform === "win32" ? "git.exe" : "git";
  const run = (command, args, expected = 0) => {
    const result = spawnSync(command, args, { cwd: dir, encoding: "utf8", timeout: 180000, windowsHide: true });
    assert.equal(result.status, expected, [command, ...args, result.stdout, result.stderr, result.error].join("\n"));
    return result.stdout.trim();
  };
  const git = (...args) => run(gitExe, args);
  const cli = (args, expected = 0) => run(process.execPath, [script, ...args], expected);
  const proof = () => {
    const status = JSON.parse(cli(["status"]));
    assert.equal(status.status, "PASS");
    assert.equal(status.queryable, true);
    assert.equal(status.head, git("rev-parse", "HEAD"));
    assert.equal(status.indexedSourceFingerprint, status.sourceFingerprint);
    assert.equal(status.branch, git("branch", "--show-current"));
    assert.match(status.engineVersion, /^\d+\.\d+\.\d+/);
    assert.equal(status.indexedEngineVersion, status.engineVersion);
    assert.match(status.graphSha256, /^[a-f0-9]{64}$/);
    assert.match(status.sourceFingerprint, /^[a-f0-9]{64}$/);
    return status;
  };
  try {
    mkdirSync(join(dir, "tools", "dev"), { recursive: true });
    // Default sync admits an initially absent output directory.
    writeFileSync(join(dir, script), readFileSync(new URL("./graphify-local.mjs", import.meta.url)));
    writeFileSync(join(dir,"tools/dev/source-snapshot.mjs"),readFileSync(new URL("./source-snapshot.mjs",import.meta.url)));
    mkdirSync(join(dir, "tools", "security"), { recursive: true });
    writeFileSync(join(dir, "tools", "security", "verify-secrets.mjs"), readFileSync(new URL("../security/verify-secrets.mjs", import.meta.url)));
    writeFileSync(join(dir, ".gitignore"), "graphify-out/\n");
    writeFileSync(join(dir, "example.ts"), "export function example() { return 1; }\n");
    writeFileSync(join(dir, "ambiguity-a.ts"), "export function nativeAmbiguous() { return 1; }\n");
    writeFileSync(join(dir, "ambiguity-b.ts"), "export function nativeAmbiguous() { return 2; }\n");
    git("init", "-b", "fixture-a");
    git("config", "user.name", "Graphify fixture");
    git("config", "user.email", "graphify-fixture@example.invalid");
    git("config", "commit.gpgsign", "false");
    git("config", "core.autocrlf", "false");
    git("add", ".gitignore", script, "example.ts", "ambiguity-a.ts", "ambiguity-b.ts");
    git("commit", "-m", "fixture initial");
    cli([]);
    const first = proof();
    const initialStamp = readFileSync(stamp, "utf8");
    assert.equal(JSON.parse(initialStamp).version, 3);
    assert.match(JSON.parse(initialStamp).nativeStateSha256, /^[a-f0-9]{64}$/);
    // The adapter must preserve native answers and diagnostic alternatives,
    // including the distinct non-success outcomes, without touching publication.
    const nativeGraphify = process.platform === "win32" ? "graphify.exe" : "graphify";
    const fixtureGraph = join(dir, "graphify-out", "graph.json");
    const queryCases = [
      [["explain", "example_example"], 0],
      [["explain", "nativeAmbiguous"], 3],
      [["explain", "ZZZ_no_fixture_node_7745319"], 4],
    ];
    for (const [args, expected] of queryCases) {
      const native = spawnSync(nativeGraphify, [...args, "--graph", fixtureGraph], { cwd: dir, encoding: "utf8", windowsHide: true });
      const wrapped = spawnSync(process.execPath, [script, ...args], { cwd: dir, encoding: "utf8", windowsHide: true });
      assert.equal(native.status, expected, native.stdout + native.stderr);
      assert.equal(wrapped.status, expected, wrapped.stdout + wrapped.stderr);
      assert.equal(wrapped.stdout, native.stdout);
      assert.equal(wrapped.stderr, "DIAGNOSTIC: published local graph; source freshness not checked. Use status/coverage only when current evidence is needed.\n" + native.stderr);
    }
    assert.equal(readFileSync(stamp, "utf8"), initialStamp);
    cli(["sync"]);
    assert.equal(readFileSync(stamp, "utf8"), initialStamp, "an exact current graph is reused without a build");
    writeFileSync(stamp, JSON.stringify({ ...JSON.parse(initialStamp), engineVersion: "0.0.0" }));
    assert.equal(JSON.parse(cli(["status"])).status, "INVALIDATED");
    cli(["query", "example_example", "--budget", "3000"]);
    const { existsSync } = await import("node:fs");
    assert.equal(existsSync(join(dir, "graphify-out", ".candidate")), true);
    writeFileSync(join(dir, "graphify-out", ".candidate", "graph.json"), JSON.stringify({
      nodes: [{ id: "previousEngineOnly", label: "previousEngineOnly", source_file: "example.ts" }],
      links: [],
    }));
    cli(["sync"]);
    proof();
    assert.equal(existsSync(join(dir, "graphify-out", ".candidate")), true);
    assert.ok(!JSON.parse(readFileSync(join(dir, "graphify-out", "graph.json"), "utf8")).nodes.some(n => n.id === "previousEngineOnly"));
    const previousIndex = process.env.GIT_INDEX_FILE;
    try {
      process.env.GIT_INDEX_FILE = join(dir, ".git", "alternate-index");
      assert.equal(JSON.parse(cli(["status"])).status, "PASS");
      assert.equal(JSON.parse(cli(["coverage", "example.ts"])).coverage, "PASS");
    } finally {
      if (previousIndex === undefined) delete process.env.GIT_INDEX_FILE;
      else process.env.GIT_INDEX_FILE = previousIndex;
    }
    const publishedGraph = join(dir, "graphify-out", "graph.json");
    const originalGraph = JSON.parse(readFileSync(publishedGraph, "utf8"));
    originalGraph.nodes.push({ id: "foreignGraphFixture", label: "foreignGraphFixture", source_file: "foreign.ts" });
    writeFileSync(publishedGraph, JSON.stringify(originalGraph));
    assert.equal(JSON.parse(cli(["status"], 2)).status, "BLOCKED");
    cli(["query", "foreignGraphFixture"], 2);
    cli(["sync"]);
    assert.ok(!JSON.parse(readFileSync(publishedGraph, "utf8")).nodes.some(n => n.id === "foreignGraphFixture"));
    proof();
    const measured = JSON.parse(cli(["coverage", "example.ts"]));
    assert.equal(measured.coverage, "PASS");
    assert.equal(measured.coverageKind, "FILE_NODE_MEMBERSHIP_ONLY");
    assert.deepEqual(measured.represented, ["example.ts"]);
    assert.equal(measured.head, first.head);
    assert.equal(measured.indexedHead, first.head);
    assert.match(measured.graphSha256, /^[a-f0-9]{64}$/);
    assert.match(measured.sourceFingerprint, /^[a-f0-9]{64}$/);
    assert.deepEqual(JSON.parse(cli(["coverage", "missing.ts"], 2)).unadmitted, ["missing.ts"]);
    cli(["coverage", "../outside.ts"], 2);
    const { linkSync } = await import("node:fs");
    cli(["install-hooks"], 2);
    git("switch", "-c", "fixture-b");
    const stale = JSON.parse(cli(["status"]));
    assert.equal(stale.status, "PASS");
    assert.equal(stale.indexedBranch, "fixture-a");
    assert.equal(stale.queryable, true);
    const staleQuery = spawnSync(process.execPath, [script, "query", "example_example"], { cwd: dir, encoding: "utf8", windowsHide: true });
    assert.equal(staleQuery.status, 0);
    assert.match(staleQuery.stderr, /DIAGNOSTIC: published local graph; source freshness not checked/);
    // Exploration must not implicitly perform full source admission.
    const indexPath = join(dir, ".git", "index");
    const indexBytes = readFileSync(indexPath);
    try {
      writeFileSync(indexPath, "fixture invalid index");
      cli(["status"], 2);
      cli(["query", "example_example"]);
    } finally {
      writeFileSync(indexPath, indexBytes);
    }
    assert.equal(JSON.parse(cli(["coverage", "example.ts"])).coverage, "PASS");
    const unchangedBranchStamp = readFileSync(stamp, "utf8");
    cli(["sync"]);
    assert.equal(readFileSync(stamp, "utf8"), unchangedBranchStamp);
    assert.equal(proof().head, first.head);
    writeFileSync(join(dir, "example.ts"), "export function example() { return 2; }\n");
    const seedPath = join(dir, "graphify-out", ".candidate", "graph.json");
    const outsideSeed = join(dir, "graphify-out", "unrelated-seed");
    writeFileSync(outsideSeed, "must not overwrite");
    rmSync(seedPath);
    linkSync(outsideSeed, seedPath);
    cli(["sync"], 2);
    assert.equal(readFileSync(outsideSeed, "utf8"), "must not overwrite");
    rmSync(seedPath);
    cli(["sync"]);
    assert.equal(proof().dirty, true);
    git("update-index", "--assume-unchanged", "example.ts");
    cli(["sync"]);
    proof();
    const assumed=JSON.parse(cli(["coverage","example.ts"]));
    writeFileSync(join(dir,"example.ts"),"export function example() { return 3; }\n");
    assert.equal(git("status","--porcelain","--","example.ts"),"");
    assert.equal(JSON.parse(cli(["status"])).status,"INVALIDATED");
    assert.notEqual(JSON.parse(cli(["coverage","example.ts"],2)).sourceFingerprint,assumed.sourceFingerprint);
    git("update-index","--no-assume-unchanged","example.ts");
    cli(["sync"]);
    mkdirSync(join(dir, "apps"));
    const added = join(dir, "apps", "new.ts");
    // Exercise both the native manifest gate and the native content cache.
    // Graphify 0.9.123 deliberately bypasses AST cache for JS/TS; Go provides
    // a cacheable changed source and an independently unchanged cache hit.
    const fixtureTime = new Date("2026-01-01T00:00:00Z");
    const fixtures = [
      [added, "export function newGraphFixture() { return 1; }\n", "export function oldGraphFixture() { return 1; }\n"],
      [join(dir, "apps", "mutable.go"), "package fixture\nfunc NewCacheFixture() int { return 1 }\n", "package fixture\nfunc OldCacheFixture() int { return 1 }\n"],
    ];
    writeFileSync(join(dir, "apps", "stable.go"), "package fixture\nfunc StableCacheFixture() int { return 1 }\n", { flag: "wx" });
    for (const [path, original] of fixtures) {
      const descriptor = openSync(path, "wx");
      try {
        writeFileSync(descriptor, original);
        futimesSync(descriptor, fixtureTime, fixtureTime);
      } finally {
        closeSync(descriptor);
      }
    }
    cli(["sync"]);
    const initialNodes = JSON.parse(readFileSync(publishedGraph, "utf8")).nodes;
    for (const label of ["newGraphFixture", "NewCacheFixture", "StableCacheFixture"]) {
      assert.ok(initialNodes.some(n => String(n.label).includes(label)), label);
    }
    assert.equal(JSON.parse(cli(["coverage", "apps/new.ts", "apps/mutable.go", "apps/stable.go"])).coverage, "PASS");
    for (const [path, , changed] of fixtures) {
      // Preserve size, identity and settled mtime on the same opened file.
      const descriptor = openSync(path, "r+");
      try {
        const before = fstatSync(descriptor);
        assert.equal(Buffer.byteLength(changed), before.size);
        assert.equal(before.mtimeMs, fixtureTime.getTime());
        writeFileSync(descriptor, changed);
        futimesSync(descriptor, before.atime, before.mtime);
        const after = fstatSync(descriptor);
        assert.equal(after.size, before.size);
        assert.equal(after.mtimeMs, before.mtimeMs);
        assert.equal(after.ino, before.ino);
        assert.equal(after.dev, before.dev);
      } finally {
        closeSync(descriptor);
      }
    }
    assert.equal(JSON.parse(cli(["status"])).status, "INVALIDATED");
    const warm = cli(["sync"]);
    assert.match(warm, /AST cache: [1-9][0-9]*\//, "the unchanged cacheable Go source must be reused");
    const warmNodes = JSON.parse(readFileSync(publishedGraph, "utf8")).nodes;
    for (const label of ["oldGraphFixture", "OldCacheFixture", "StableCacheFixture"]) {
      assert.ok(warmNodes.some(n => String(n.label).includes(label)), label);
    }
    for (const label of ["newGraphFixture", "NewCacheFixture"]) {
      assert.ok(!warmNodes.some(n => String(n.label).includes(label)), label);
    }
    proof();
    writeFileSync(added, "export function changedNewGraphFixture() { return 2; }\n");
    assert.equal(JSON.parse(cli(["status"])).status,"INVALIDATED");
    assert.equal(JSON.parse(cli(["coverage", "apps/new.ts"], 2)).coverage, "INVALIDATED");
    cli(["sync"]);
    proof();
    rmSync(added);
    cli(["sync"]);
    assert.ok(!JSON.parse(readFileSync(join(dir,"graphify-out","graph.json"),"utf8")).nodes.some(n=>String(n.label).includes("changedNewGraphFixture")));
    assert.deepEqual(JSON.parse(cli(["coverage", "apps/new.ts"], 2)).unadmitted, ["apps/new.ts"]);
    git("add", "example.ts");
    const beforeCommit = readFileSync(stamp, "utf8");
    git("commit", "-m", "fixture update");
    assert.equal(readFileSync(stamp, "utf8"), beforeCommit);
    assert.equal(JSON.parse(cli(["status"])).status, "PASS");
    cli(["sync"]);
    assert.equal(readFileSync(stamp, "utf8"), beforeCommit, "commit metadata cannot trigger extraction");
    assert.notEqual(proof().head, first.head);
    cli(["query", "example_example", "--budget", "3000", "--depth", "1"]);
    cli(["god-nodes", "--top", "2", "--json"]);
    cli(["cycles", "--json"]);
    cli(["query", "example_example", "--graph", "foreign.json"], 2);
    writeFileSync(stamp, "{");
    assert.equal(JSON.parse(cli(["status"], 2)).status, "BLOCKED");
    cli(["sync"]);
    proof();
    const verified = readFileSync(stamp, "utf8");
    const wrong = { ...JSON.parse(verified), repository: "foreign" };
    writeFileSync(stamp, JSON.stringify(wrong));
    cli(["sync"], 2);
    cli(["status"], 2);
    assert.equal(JSON.parse(cli(["coverage", "example.ts"], 2)).coverage, "BLOCKED");
    assert.equal(JSON.parse(readFileSync(stamp, "utf8")).repository, "foreign");
    writeFileSync(stamp, verified);
    proof();
    const lock = join(dir, "graphify-out", ".local-refresh.lock");
    writeFileSync(lock, "");
    cli(["sync"], 2);
    cli(["query", "example_example"]);
    rmSync(lock);
    proof();
    // The production ignore file is the only architectural corpus policy.
    const kept = "services/identity/clients/generated/identity-operations.ts";
    const excluded = "apps/example.test.ts";
    const schema = "services/identity/database/schema/00_identity.sql";
    for (const [name, content] of [
      [kept, "export function contractOperation() { return 1; }\n"],
      [excluded, "export function testOnlyOperation() { return 1; }\n"],
      [schema, "CREATE TABLE architecture_fixture (id integer PRIMARY KEY);\n"],
    ]) {
      mkdirSync(join(dir, name, ".."), { recursive: true });
      writeFileSync(join(dir, name), content);
    }
    git("add", kept, excluded, schema);
    cli(["sync"]);
    proof();
    assert.equal(JSON.parse(cli(["coverage", kept, excluded, schema])).coverage, "PASS");
    writeFileSync(join(dir, ".graphifyignore"), readFileSync(new URL("../../.graphifyignore", import.meta.url)));
    git("add", ".graphifyignore");
    assert.equal(JSON.parse(cli(["status"])).status, "INVALIDATED");
    cli(["sync"]);
    proof();
    assert.equal(JSON.parse(cli(["coverage", kept, schema])).coverage, "PASS");
    const removed = JSON.parse(cli(["coverage", excluded], 2));
    assert.deepEqual(removed.missing, [excluded]);
    assert.deepEqual(removed.unadmitted, []);
    assert.ok(!JSON.parse(readFileSync(publishedGraph, "utf8")).nodes.some(n => n.source_file === excluded));
    writeFileSync(join(dir, excluded), "const value = 'ghp_" + "a".repeat(30) + "';\n");
    assert.equal(JSON.parse(cli(["status"])).unsafeTracked, 1);
    cli(["refresh"], 2);
    git("restore", "--worktree", "--", excluded);
    proof();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("explicit graph coverage reports exact authored paths, not labels or duplicate nodes", async () => {
  const { measureFileCoverage } = await import("./graphify-local.mjs");
  assert.equal(typeof measureFileCoverage, "function", "missing scoped graph coverage");
  const authored = new Set(["tools/a.mjs", "tools/b.mjs"]);
  const nodes = [
    { source_file: "tools/a.mjs" },
    { source_file: "tools/a.mjs" },
    { label: "tools/b.mjs" },
    { source_file: "tools/deleted.mjs" },
  ];
  assert.deepEqual(measureFileCoverage(["tools/a.mjs"], authored, nodes), {
    coverage: "PASS", requested: ["tools/a.mjs"], represented: ["tools/a.mjs"],
    missing: [], unadmitted: [],
  });
  assert.deepEqual(measureFileCoverage(["tools/a.mjs", "tools/b.mjs", "tools/deleted.mjs"], authored, nodes), {
    coverage: "FAIL", requested: ["tools/a.mjs", "tools/b.mjs", "tools/deleted.mjs"],
    represented: ["tools/a.mjs"], missing: ["tools/b.mjs"], unadmitted: ["tools/deleted.mjs"],
  });
});

test("explicit graph coverage rejects ambiguous or unsafe path scopes and malformed graphs", async () => {
  const { measureFileCoverage } = await import("./graphify-local.mjs");
  assert.equal(typeof measureFileCoverage, "function", "missing scoped graph coverage");
  for (const paths of [[], ["../outside.ts"], ["C:/outside.ts"], ["./tools/a.mjs"], ["tools\\a.mjs"],
    ["tools/a.mjs", "tools/a.mjs"], ["tools/.env"]]) {
    assert.throws(() => measureFileCoverage(paths, new Set(), []), /coverage scope/i);
  }
  assert.throws(() => measureFileCoverage(["tools/a.mjs"], new Set(["tools/a.mjs"]), null), /graph nodes/i);
});

test("reviewed recovery refuses a hard-linked lock before inspecting ownership", async () => {
  const { recoverRefreshLock } = await import("./graphify-local.mjs");
  const { mkdtempSync, writeFileSync, linkSync, existsSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { createHash } = await import("node:crypto");
  const dir = mkdtempSync(join(tmpdir(), "graphify-linked-lock-"));
  try {
    const original = join(dir, "original"), lock = join(dir, "refresh.lock");
    writeFileSync(original, "");
    linkSync(original, lock);
    const digest = createHash("sha256").update("").digest("hex");
    assert.throws(() => recoverRefreshLock(lock, digest, () => assert.fail("unsafe lock")), /BLOCKED.*unsafe/);
    assert.equal(existsSync(lock), true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("native Windows spelling resolves only to the same authored physical file", { skip: process.platform !== "win32" }, async () => {
  const { measureFileCoverage } = await import("./graphify-local.mjs");
  const { mkdtempSync, mkdirSync, writeFileSync, lstatSync, linkSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "graphify-coverage-case-"));
  try {
    mkdirSync(join(dir, "tools"));
    const original = "tools/Start-AppTunnel.ps1";
    const alias = "tools/start-apptunnel.ps1";
    writeFileSync(join(dir, original), "Write-Output 'test'\n");
    const authored = new Set([original, "tools/compose.yaml"]);
    const check = (path, source) => measureFileCoverage([path], authored, [{ source_file: source }], dir).coverage;

    // Establish actual file identity rather than assuming that every Windows
    // volume/directory uses case-insensitive lookup.
    const originalStat = lstatSync(join(dir, original), { bigint: true });
    const aliasStat = lstatSync(join(dir, alias), { bigint: true, throwIfNoEntry: false });
    const sameFile = aliasStat?.dev === originalStat.dev && aliasStat?.ino === originalStat.ino;
    assert.notEqual(originalStat.ino, 0n);
    assert.equal(check(original, original), "PASS");
    assert.equal(check(original, alias), sameFile ? "PASS" : "FAIL");
    if (!sameFile) {
      writeFileSync(join(dir, alias), "different physical file\n", { flag: "wx" });
      assert.equal(check(original, alias), "FAIL");
      rmSync(join(dir, alias));
    }

    const result = measureFileCoverage([...authored], authored,
      [{ source_file: alias }, { label: "tools/compose.yaml" }], dir);
    assert.deepEqual(result.represented, sameFile ? [original] : []);
    assert.deepEqual(result.missing, sameFile ? ["tools/compose.yaml"] : [...authored]);
    assert.equal(result.coverage, "FAIL");
    assert.equal(check(original, "../" + alias), "FAIL");
    assert.equal(measureFileCoverage([original], new Set(), [{ source_file: original }], dir).coverage, "FAIL");

    const linked = join(dir, "other.ps1");
    linkSync(join(dir, original), linked);
    assert.equal(check(original, original), "FAIL", "Hard-linked source is not admitted");
    assert.equal(check(original, alias), "FAIL");
    rmSync(linked);
    assert.equal(check(original, original), "PASS");
    rmSync(join(dir, original));
    assert.equal(check(original, original), "FAIL");
    assert.equal(check(original, alias), "FAIL");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Graphify recovery admits verified Surface identity without environment metadata but rejects spoofed or foreign identity", async () => {
  const { assertRecoverySource } = await import("./graphify-local.mjs");
  const base = { platform: "win32", host: "Bthwani", reportedHost: undefined, checkout: "D:\\samrim" };
  assert.doesNotThrow(() => assertRecoverySource(base));
  assert.doesNotThrow(() => assertRecoverySource({ ...base, reportedHost: "BTHWANI" }));
  for (const foreign of [
    { platform: "linux" },
    { host: "BTHWANI-DOCKER", reportedHost: "BTHWANI" },
    { reportedHost: "BTHWANI-DOCKER" },
    { checkout: "D:\\samrim-copy" },
    { checkout: "C:\\samrim" },
  ]) assert.throws(() => assertRecoverySource({ ...base, ...foreign }), /authorized Surface/);
});
