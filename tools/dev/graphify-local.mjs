// Local diagnostics use Graphify's own index and writer lifecycle.
// Current evidence is a fresh native extraction in a disposable directory.
import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalGitEnvironment, forbiddenName, openRepositoryReader, readVerifiedFile, samePath } from "../security/verify-secrets.mjs";
import { captureSourceSnapshot, sha256 } from "./source-snapshot.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const graphify = process.platform === "win32" ? "graphify.exe" : "graphify";
const graphLimit = 512 * 1024 * 1024;
const readActions = new Set(["query", "path", "explain", "affected", "god-nodes", "cycles"]);

// Each physical checkout has one native diagnostic index outside its source.
// Neither a branch change nor an inherited override selects another writer.
export function diagnosticOutputFor(checkout, home) {
  const identity = realpathSync.native(checkout);
  const canonicalHome = realpathSync.native(home);
  const key = sha256(process.platform === "win32" ? identity.toLowerCase() : identity);
  const output = join(canonicalHome, ".graphify", "bthwani", key, "graphify-out");
  const inside = (parent, child) => {
    const path = relative(parent, child);
    return !path || (!isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep));
  };
  if (inside(identity, output) || inside(output, identity)) {
    throw new Error("BLOCKED: Graphify output must be outside the checkout");
  }
  return output;
}

function diagnosticOutput(create = false) {
  const home = realpathSync.native(homedir());
  const output = diagnosticOutputFor(root, home);
  let parent = home;
  for (const part of relative(home, output).split(sep)) {
    parent = join(parent, part);
    if (create) {
      try { mkdirSync(parent); }
      catch (error) { if (error.code !== "EEXIST") throw error; }
    }
    assertRealDirectory(parent);
  }
  return output;
}

function invoke(args, live = false, output) {
  const env = canonicalGitEnvironment();
  // Native analysis owns only the admitted corpus and explicit output.
  // Ignore inherited Graphify overrides; tool/skill installation is a separate
  // operation, never an implicit side effect of update, query or proof.
  for (const name of Object.keys(env)) {
    if (name.toUpperCase().startsWith("GRAPHIFY_")) delete env[name];
  }
  env.GRAPHIFY_NO_AUTO_REFRESH = "1";
  if (output) env.GRAPHIFY_OUT = output;
  const result = spawnSync(graphify, args, {
    cwd: root, env, encoding: "buffer", shell: false, windowsHide: true,
    maxBuffer: graphLimit,
    ...(live ? { stdio: ["ignore", "inherit", "inherit"] } : {}),
  });
  if (result.error || result.signal || !Number.isInteger(result.status)) {
    const error = new Error("Native Graphify transport failed: " + (result.error?.code ?? result.signal ?? "no exit status"));
    error.nativeInterrupted = result.pid > 0 || Boolean(result.signal);
    throw error;
  }
  return result;
}

function successful(args) {
  const result = invoke(args);
  if (result.status !== 0) {
    throw new Error("Native Graphify failed: " + (result.stderr?.toString("utf8").trim() || result.stdout?.toString("utf8").trim() || result.status));
  }
  return result.stdout;
}

function engineVersion() {
  const version = /^graphify (\S+)$/.exec(successful(["--version"]).toString("utf8").trim())?.[1];
  if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/.test(version ?? "")) {
    throw new Error("BLOCKED: unverified native Graphify version");
  }
  return version;
}

function admitSource() {
  const snapshot = captureSourceSnapshot(root);
  if (snapshot.unsafeTracked || snapshot.unsafeUntracked) throw new Error("BLOCKED: source paths require safe admission");
  return snapshot;
}

function assertRealDirectory(path) {
  const entry = lstatSync(path);
  if (!entry.isDirectory() || entry.isSymbolicLink() || !samePath(realpathSync.native(path), resolve(path))) {
    throw new Error("BLOCKED: redirected Graphify output directory");
  }
}

// Native atomic writes intentionally follow symlinks. Protect their target
// boundary without maintaining another index, content cache or writer lock.
function assertNativeOutput(path) {
  let entry;
  try { entry = lstatSync(path); }
  catch (error) { if (error.code === "ENOENT") return; throw error; }
  if (entry.isSymbolicLink() || !samePath(realpathSync.native(path), resolve(path))) {
    throw new Error("BLOCKED: redirected Graphify output");
  }
  if (entry.isDirectory()) {
    let entries;
    try { entries = readdirSync(path); }
    catch (error) { if (error.code === "ENOENT") return; throw error; }
    for (const name of entries) assertNativeOutput(join(path, name));
  } else if (!entry.isFile() || entry.nlink !== 1) {
    throw new Error("BLOCKED: unsafe Graphify output file");
  }
}

function graphBytes(folder) {
  assertRealDirectory(folder);
  return readVerifiedFile(join(folder, "graph.json"), graphLimit).bytes;
}

function readAction(action, args) {
  if (!readActions.has(action) || args.some(arg => arg === "--graph" || arg.startsWith("--graph="))) {
    throw new Error("Use a native read command against the selected local graph");
  }
}

function runQuery(folder, action, args, bytes = graphBytes(folder)) {
  readAction(action, args);
  const result = invoke([action, ...args, "--graph", join(folder, "graph.json")], false, folder);
  if (sha256(graphBytes(folder)) !== sha256(bytes)) {
    throw new Error("INVALIDATED: graph changed during query");
  }
  return result;
}

function emitNative(result) {
  if (result.stderr?.length) process.stderr.write(result.stderr);
  if (result.stdout?.length) process.stdout.write(result.stdout);
  process.exitCode = result.status;
}

function sync() {
  admitSource();
  const outputDir = diagnosticOutput(true);
  assertNativeOutput(outputDir);
  // The native update serializes its own writers and publishes its own files.
  // No pre/post mutation of its manifest, cache, graph or lock.
  const result = invoke(["update", ".", "--no-cluster"], true, outputDir);
  process.stderr.write("DIAGNOSTIC: native incremental index; current source evidence is not established.\n");
  process.exitCode = result.status;
}

function query(action, args) {
  readAction(action, args);
  const git = openRepositoryReader(root);
  if (git("rev-parse", "--abbrev-ref", "HEAD").toString("utf8").trim().startsWith("archive/")) {
    throw new Error("BLOCKED: source branch is not admitted");
  }
  const result = runQuery(diagnosticOutput(), action, args);
  process.stderr.write("DIAGNOSTIC: native local graph; current source freshness and provenance are not established.\n");
  emitNative(result);
}

function assertCoverageScope(paths) {
  if (!Array.isArray(paths) || paths.length === 0 || new Set(paths).size !== paths.length ||
      paths.some(name => typeof name !== "string" || /[\\:]/.test(name) || [...name].some(char => char.charCodeAt(0) < 32) ||
        name.split("/").some(part => !part || part === "." || part === "..") || forbiddenName(name))) {
    throw new Error("BLOCKED: invalid coverage scope; use unique repository-relative authored paths");
  }
}

export function measureFileCoverage(paths, authored, nodes, checkout) {
  assertCoverageScope(paths);
  if (!Array.isArray(nodes)) throw new Error("BLOCKED: invalid graph nodes");
  const indexed = new Set(nodes.map(node => node?.source_file).filter(name => typeof name === "string"));

  function identity(name) {
    try {
      const { stat } = readVerifiedFile(resolve(checkout, name), 4 * 1024 * 1024);
      return stat.ino !== 0n ? stat : null;
    } catch {
      return null;
    }
  }
  function representedByGraph(name) {
    if (indexed.has(name)) return !checkout || identity(name) !== null;
    if (!checkout || process.platform !== "win32") return false;
    const expected = identity(name);
    if (!expected) return false;
    for (const source of indexed) {
      if (source.toLowerCase() !== name.toLowerCase()) continue;
      const actual = identity(source);
      if (actual && expected.dev === actual.dev && expected.ino === actual.ino) return true;
    }
    return false;
  }

  const represented = [], missing = [], unadmitted = [];
  for (const name of paths) {
    if (!authored.has(name)) unadmitted.push(name);
    else if (representedByGraph(name)) represented.push(name);
    else missing.push(name);
  }
  return { coverage: missing.length || unadmitted.length ? "FAIL" : "PASS",
    requested: [...paths], represented, missing, unadmitted };
}

function prove(paths, action, args) {
  assertCoverageScope(paths);
  readAction(action, args);
  const before = admitSource();
  const version = engineVersion();
  const temp = mkdtempSync(join(realpathSync.native(tmpdir()), "bthwani-graphify-proof-"));
  let result, evidence;
  try {
    // A new native output has no inherited timestamp or stat cache. It is not
    // another permanent index and cannot contend with a live index writer.
    successful(["extract", ".", "--code-only", "--no-cluster", "--out", temp]);
    const folder = join(temp, "graphify-out");
    const bytes = graphBytes(folder);
    const graph = JSON.parse(bytes.toString("utf8"));
    // Native extraction and incremental update have different edge formats.
    // Only native queries interpret relationships; this adapter measures paths.
    const coverage = measureFileCoverage(paths, new Set(before.files), graph.nodes, root);
    if (coverage.coverage === "PASS") result = runQuery(folder, action, args, bytes);
    if (JSON.stringify(admitSource()) !== JSON.stringify(before) || engineVersion() !== version ||
        sha256(graphBytes(folder)) !== sha256(bytes)) {
      throw new Error("INVALIDATED: source, engine or graph changed during current evidence");
    }
    evidence = {
      ...coverage, coverageKind: "FILE_NODE_MEMBERSHIP_ONLY",
      currentGraphEvidence: coverage.coverage === "PASS" && result?.status === 0 ? "PASS" : "NOT_ESTABLISHED",
      repository: before.repository, branch: before.branch, head: before.head,
      sourceFingerprint: before.sourceContent, engineVersion: version, graphSha256: sha256(bytes),
      nativeQueryExit: result?.status ?? null,
    };
  } catch (error) {
    if (error.nativeInterrupted) {
      // A surviving native child may still own its disposable output. Do not
      // delete an unknown writer's files; nothing here blocks the live index.
      throw new Error(error.message + "; isolated output retained at " + temp);
    }
    rmSync(temp, { recursive: true });
    throw error;
  }
  rmSync(temp, { recursive: true });
  process.stderr.write(JSON.stringify(evidence) + "\n");
  if (result) emitNative(result);
  else process.exitCode = 2;
}

function main() {
  const [action = "sync", ...args] = process.argv.slice(2);
  if (action === "sync" && args.length === 0) return sync();
  if (action === "prove") {
    const boundary = args.indexOf("--");
    if (boundary > 0 && boundary < args.length - 1) {
      return prove(args.slice(0, boundary), args[boundary + 1], args.slice(boundary + 2));
    }
  }
  if (readActions.has(action)) return query(action, args);
  throw new Error("Usage: node tools/dev/graphify-local.mjs [sync | native read command | prove <repo-relative paths> -- <native read command>]");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(); }
  catch (error) {
    process.stderr.write(error.message + "\n");
    process.exitCode = 2;
  }
}
