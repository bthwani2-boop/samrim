import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, fstatSync, futimesSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, unlinkSync, watch, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { diagnosticOutputFor, measureFileCoverage } from "./graphify-local.mjs";

test("coverage is exact authored file membership, not a label or relationship", () => {
  const authored = new Set(["tools/a.mjs", "tools/b.mjs"]);
  const nodes = [
    { source_file: "tools/a.mjs" }, { source_file: "tools/a.mjs" },
    { label: "tools/b.mjs" }, { source_file: "tools/deleted.mjs" },
  ];
  assert.deepEqual(measureFileCoverage(["tools/a.mjs"], authored, nodes), {
    coverage: "PASS", requested: ["tools/a.mjs"], represented: ["tools/a.mjs"], missing: [], unadmitted: [],
  });
  assert.deepEqual(measureFileCoverage(["tools/a.mjs", "tools/b.mjs", "tools/deleted.mjs"], authored, nodes), {
    coverage: "FAIL", requested: ["tools/a.mjs", "tools/b.mjs", "tools/deleted.mjs"],
    represented: ["tools/a.mjs"], missing: ["tools/b.mjs"], unadmitted: ["tools/deleted.mjs"],
  });
  for (const paths of [[], ["../outside.ts"], ["C:/outside.ts"], ["./tools/a.mjs"], ["tools\\a.mjs"],
    ["tools/a.mjs", "tools/a.mjs"], ["tools/.env"]]) {
    assert.throws(() => measureFileCoverage(paths, new Set(), []), /coverage scope/i);
  }
  assert.throws(() => measureFileCoverage(["tools/a.mjs"], new Set(), null), /graph nodes/i);
});

test("Windows spelling identifies the same physical admitted file only", { skip: process.platform !== "win32" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "graphify-coverage-case-"));
  try {
    mkdirSync(join(dir, "tools"));
    const original = "tools/Owner.ps1", alias = "tools/owner.ps1";
    writeFileSync(join(dir, original), "Write-Output 'test'\n");
    const authored = new Set([original, "tools/compose.yaml"]);
    const check = (path, source) => measureFileCoverage([path], authored, [{ source_file: source }], dir).coverage;
    const originalStat = lstatSync(join(dir, original), { bigint: true });
    const aliasStat = lstatSync(join(dir, alias), { bigint: true, throwIfNoEntry: false });
    const sameFile = aliasStat?.dev === originalStat.dev && aliasStat?.ino === originalStat.ino;
    assert.notEqual(originalStat.ino, 0n);
    assert.equal(check(original, original), "PASS");
    assert.equal(check(original, alias), sameFile ? "PASS" : "FAIL");
    if (!sameFile) {
      writeFileSync(join(dir, alias), "different physical file\n", { flag: "wx" });
      assert.equal(check(original, alias), "FAIL");
      unlinkSync(join(dir, alias));
    }
    assert.equal(check(original, "../" + alias), "FAIL");
    assert.equal(measureFileCoverage([original], new Set(), [{ source_file: original }], dir).coverage, "FAIL");
    const linked = join(dir, "other.ps1");
    linkSync(join(dir, original), linked);
    assert.equal(check(original, original), "FAIL");
    assert.equal(check(original, alias), "FAIL");
    unlinkSync(linked);
    assert.equal(check(original, original), "PASS");
    unlinkSync(join(dir, original));
    assert.equal(check(original, original), "FAIL");
    assert.equal(check(original, alias), "FAIL");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("native index, native outcomes, safe source admission and isolated current proof", { timeout: 180000 }, async () => {
  const base = mkdtempSync(join(tmpdir(), "bthwani-graphify-integration-"));
  const dir = join(base, "repo"), proofTemp = join(base, "proof-temp");
  mkdirSync(dir);
  mkdirSync(proofTemp);
  const script = "tools/dev/graphify-local.mjs";
  const native = process.platform === "win32" ? "graphify.exe" : "graphify";
  const gitExe = process.platform === "win32" ? "git.exe" : "git";
  const home = join(base, "home");
  const skill = join(home, ".codex", "skills", "graphify");
  mkdirSync(skill, { recursive: true });
  const skillFile = join(skill, "SKILL.md"), stamp = join(skill, ".graphify_version");
  writeFileSync(skillFile, "isolated old skill\n");
  writeFileSync(stamp, "0.0.1\n");
  const env = {
    ...process.env, TEMP: proofTemp, TMP: proofTemp, TMPDIR: proofTemp,
    HOME: home, USERPROFILE: home, CODEX_HOME: join(home, ".codex"),
    CLAUDE_CONFIG_DIR: join(home, ".claude"), LOCALAPPDATA: join(home, "AppData", "Local"),
  };
  for (const name of Object.keys(env)) if (name.toUpperCase().startsWith("GRAPHIFY_")) delete env[name];
  env.GRAPHIFY_NO_AUTO_REFRESH = "1";
  const options = { cwd: dir, env, encoding: "utf8", windowsHide: true, timeout: 90000 };
  const unchangedSkill = () => {
    assert.equal(readFileSync(skillFile, "utf8"), "isolated old skill\n");
    assert.equal(readFileSync(stamp, "utf8"), "0.0.1\n");
  };
  const run = (command, args, expected = 0) => {
    const result = spawnSync(command, args, options);
    assert.ifError(result.error);
    assert.equal(result.status, expected, [command, ...args, result.stdout, result.stderr].join("\n"));
    return result;
  };
  const git = (...args) => run(gitExe, args).stdout.trim();
  const cli = (args, expected = 0) => run(process.execPath, [script, ...args], expected);
  const parallelCli = args => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], { cwd: dir, env, windowsHide: true });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", value => { stdout += value; });
    child.stderr.setEncoding("utf8").on("data", value => { stderr += value; });
    child.on("error", reject);
    child.on("close", (status, signal) => resolve({ status, signal, stdout, stderr }));
  });
  const output = diagnosticOutputFor(dir, home), graph = join(output, "graph.json");
  const legacyOutput = join(dir, "graphify-out");
  const source = join(dir, "example.go");
  const evidence = result => JSON.parse(result.stderr.split(/\r?\n/).find(line => line.startsWith("{")));
  const cleanProofTemp = () => assert.deepEqual(readdirSync(proofTemp).filter(name => name.startsWith("bthwani-graphify-proof-")), []);
  // Every fixture revision belongs to one exclusively created file. Positional
  // writes preserve its identity and never reopen a mutable pathname.
  let fixture;
  const writeFixture = text => {
    const bytes = Buffer.from(text, "utf8");
    assert.equal(writeSync(fixture, bytes, 0, bytes.length, 0), bytes.length);
  };
  try {
    mkdirSync(join(dir, "tools/dev"), { recursive: true });
    mkdirSync(join(dir, "tools/security"), { recursive: true });
    mkdirSync(join(dir, "docs"));
    for (const [target, url] of [
      [script, new URL("./graphify-local.mjs", import.meta.url)],
      ["tools/dev/source-snapshot.mjs", new URL("./source-snapshot.mjs", import.meta.url)],
      ["tools/security/verify-secrets.mjs", new URL("../security/verify-secrets.mjs", import.meta.url)],
    ]) writeFileSync(join(dir, target), readFileSync(url));
    writeFileSync(join(dir, ".gitignore"), "graphify-out/\n");
    writeFileSync(join(dir, ".graphifyignore"), readFileSync(new URL("../../.graphifyignore", import.meta.url)));
    writeFileSync(join(dir, "docs/note.md"), "# Excluded evidence\n");
    const excludedFixtures = ["cart-recovery-fixture.mjs", "receipt.fixture.ts", "fixture.ts", "cart-test-support.ts", "test-cart.ts", "cart-test.ts", "cart_test.ts", "test.ts", "test/sample.ts", "fixtures/sample.ts", "__fixtures__/sample.ts", "test-support/sample.ts"];
    for (const file of excludedFixtures) {
      const path = join(dir, "apps", file);
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, "export function TestOnlyFixture() { return 1; }\n");
    }
    mkdirSync(join(dir, "services/dsh/clients/generated"), { recursive: true });
    writeFileSync(join(dir, "services/dsh/clients/generated/operations.ts"), "export function RuntimeOperationMetadata() { return 1; }\n");
    const oldSource = "package fixture\nfunc OldFixture() int { return 1 }\n";
    const newSource = "package fixture\nfunc NewFixture() int { return 1 }\n";
    const fixed = new Date("2026-01-01T00:00:00Z");
    fixture = openSync(source, "wx+", 0o600);
    writeFixture(oldSource);
    futimesSync(fixture, fixed, fixed);
    writeFileSync(join(dir, "ambiguity-a.ts"), "export function nativeAmbiguous() { return 1; }\n");
    writeFileSync(join(dir, "ambiguity-b.ts"), "export function nativeAmbiguous() { return 2; }\n");
    git("init", "-b", "fixture-a");
    git("config", "user.name", "Graphify fixture");
    git("config", "user.email", "fixture@example.invalid");
    git("config", "commit.gpgsign", "false");
    git("config", "core.autocrlf", "false");
    git("add", ".");
    git("commit", "-m", "isolated native graph fixture");

    assert.match(cli([]).stderr, /DIAGNOSTIC: native incremental index/);
    assert.equal(existsSync(legacyOutput), false, "native diagnostic output must remain outside the checkout");
    assert.throws(() => diagnosticOutputFor(dir, dir), /outside the checkout/);
    unchangedSkill();
    const initial = readFileSync(graph);
    const initialNodes = JSON.parse(initial).nodes;
    assert.ok(initialNodes.some(node => node.label === "OldFixture()"));
    const corpus = new Set(initialNodes.map(node => node.source_file?.replaceAll("\\", "/")));
    for (const file of excludedFixtures) assert.ok(!corpus.has("apps/" + file), "test-only source leaked into architecture corpus: " + file);
    assert.ok(corpus.has("services/dsh/clients/generated/operations.ts"), "runtime-consumed generated contract metadata must remain in the corpus");
    for (const [args, code] of [
      [["explain", "OldFixture"], 0],
      [["explain", "nativeAmbiguous"], 3],
      [["explain", "ZZZ_no_fixture_node_7745319"], 4],
    ]) {
      const direct = run(native, [...args, "--graph", graph], code);
      const wrapped = cli(args, code);
      assert.equal(wrapped.stdout, direct.stdout);
      assert.equal(wrapped.stderr, "DIAGNOSTIC: native local graph; current source freshness and provenance are not established.\n" + direct.stderr);
    }
    assert.deepEqual(readFileSync(graph), initial);
    cli(["query", "OldFixture", "--graph", "foreign.json"], 2);

    // Two native writers use the upstream lock; an abandoned native lock
    // file is not a permanent reservation after the actual owner exits.
    const nativeLock = join(output, ".rebuild.lock");
    writeFileSync(nativeLock, "99999999\n");
    cli(["sync"]);
    assert.equal(existsSync(nativeLock), false);
    const concurrent = await Promise.all([parallelCli(["sync"]), parallelCli(["sync"])]);
    for (const result of concurrent) assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.ok(JSON.parse(readFileSync(graph, "utf8")).nodes.length);
    assert.equal(existsSync(nativeLock), false);

    const settled = fstatSync(fixture);
    assert.equal(Buffer.byteLength(newSource), settled.size);
    writeFixture(newSource);
    futimesSync(fixture, settled.atime, settled.mtime);
    const mutated = fstatSync(fixture);
    assert.equal(mutated.size, settled.size);
    assert.equal(mutated.mtimeMs, settled.mtimeMs);
    const diagnosticBefore = readFileSync(graph);
    const proof = cli(["prove", "example.go", "--", "explain", "NewFixture"]);
    assert.match(proof.stdout, /NewFixture/);
    const actual = evidence(proof);
    assert.equal(actual.currentGraphEvidence, "PASS");
    assert.equal(actual.coverageKind, "FILE_NODE_MEMBERSHIP_ONLY");
    assert.deepEqual(actual.represented, ["example.go"]);
    assert.equal(actual.head, git("rev-parse", "HEAD"));
    assert.match(actual.sourceFingerprint, /^[a-f0-9]{64}$/);
    assert.match(actual.graphSha256, /^[a-f0-9]{64}$/);
    assert.match(actual.engineVersion, /^\d+\.\d+\.\d+/);
    assert.equal(actual.nativeQueryExit, 0);
    assert.deepEqual(readFileSync(graph), diagnosticBefore, "current proof must not write the development index");
    cleanProofTemp();
    unchangedSkill();
    const missing = evidence(cli(["prove", "example.go", "--", "explain", "OldFixture"], 4));
    assert.equal(missing.currentGraphEvidence, "NOT_ESTABLISHED");
    assert.equal(missing.nativeQueryExit, 4);
    const excluded = evidence(cli(["prove", "docs/note.md", "--", "query", "Excluded evidence"], 2));
    assert.deepEqual(excluded.missing, ["docs/note.md"]);
    assert.equal(excluded.currentGraphEvidence, "NOT_ESTABLISHED");
    cli(["prove", "../outside.go", "--", "query", "NewFixture"], 2);
    cleanProofTemp();
    unchangedSkill();

    // Source change after the explicit proof's before-snapshot, observed at
    // its native disposable output reservation, must invalidate the result.
    let changed = false;
    const observer = watch(proofTemp, (_event, name) => {
      if (!changed && String(name).startsWith("bthwani-graphify-proof-")) {
        changed = true;
        writeFixture(newSource.replace("return 1", "return 2"));
      }
    });
    let drift;
    try { drift = await parallelCli(["prove", "example.go", "--", "explain", "NewFixture"]); }
    finally { observer.close(); }
    assert.ok(changed, "actual source drift injected after before-snapshot");
    assert.equal(drift.status, 2, drift.stdout + drift.stderr);
    assert.match(drift.stderr, /INVALIDATED: source, engine or graph changed/);
    assert.doesNotMatch(drift.stderr, /"currentGraphEvidence":"PASS"/);
    assert.deepEqual(readFileSync(graph), diagnosticBefore);
    cleanProofTemp();
    unchangedSkill();

    // A native writer can follow output links; the original security owner
    // remains necessary. Do not write through or query a linked graph.
    const outside = join(base, "outside.json"), saved = readFileSync(graph);
    unlinkSync(graph);
    writeFileSync(outside, saved);
    linkSync(outside, graph);
    cli(["sync"], 2);
    cli(["query", "NewFixture"], 2);
    assert.deepEqual(readFileSync(outside), saved);
    unlinkSync(graph);
    writeFileSync(graph, saved);
    writeFileSync(join(dir, ".env"), "FIXTURE_ONLY=synthetic\n");
    assert.match(cli(["sync"], 2).stderr, /source paths require safe admission/);
    assert.match(cli(["prove", "example.go", "--", "query", "NewFixture"], 2).stderr, /source paths require safe admission/);
    unlinkSync(join(dir, ".env"));
    git("switch", "-c", "archive/fixture");
    cli(["sync"], 2);
    cli(["query", "NewFixture"], 2);
    cli(["prove", "example.go", "--", "query", "NewFixture"], 2);
    git("switch", "fixture-a");
    assert.deepEqual(readFileSync(graph), saved);
    cleanProofTemp();
    unchangedSkill();
    assert.equal(existsSync(legacyOutput), false, "proof and queries must not recreate repository output");
  } finally {
    try {
      if (fixture !== undefined) closeSync(fixture);
    } finally { rmSync(base, { recursive: true, force: true }); }
  }
});
