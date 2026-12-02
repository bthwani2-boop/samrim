// Graphify is a local analysis index, never a source of business truth.
// Sync reconciles source bytes through native extraction and verified content cache; readers never write.
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalGitEnvironment, forbiddenName, openRepositoryReader, readVerifiedFile, samePath } from "../security/verify-secrets.mjs";
import { captureSourceSnapshot, sha256 } from "./source-snapshot.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const outputDir = join(root, "graphify-out");
const graph = join(outputDir, "graph.json");
const stamp = join(outputDir, "local-index-state.json");
const lock = join(outputDir, ".local-refresh.lock");
const candidate = join(outputDir, ".candidate");
const candidateGraph = join(candidate, "graph.json");
const graphifyExe = process.platform === "win32" ? "graphify.exe" : "graphify";
const graphLimit = 512 * 1024 * 1024; // Native graph format limit.
const busyCode = "GRAPHIFY_REFRESH_LOCK_EXISTS";
// Version 2 permitted the native mtime-only manifest gate to certify stale bytes.
const stampVersion = 3;
const engineVersionPattern = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/;

// Native process transport and native command outcomes are different.
function invoke(program, args, timeout = 0, env = process.env, live = false) {
  const result = spawnSync(program, args, {
    cwd: root, env, encoding: "buffer", shell: false, windowsHide: true,
    timeout, maxBuffer: graphLimit,
    ...(live ? { stdio: ["ignore", "inherit", "inherit"] } : {}),
  });
  if (result.error || result.signal || !Number.isInteger(result.status)) {
    const failure = new Error(program + " transport failed: " + (result.error?.code ?? result.signal ?? "no exit status"));
    // A terminated native launcher may leave Python descendants behind.
    // A failure to launch (e.g. ENOENT) does not create a writer.
    if (program === graphifyExe && (result.pid > 0 || result.signal || ["ETIMEDOUT", "ENOBUFS"].includes(result.error?.code))) {
      failure.preserveRefreshLock = true;
    }
    throw failure;
  }
  return result;
}

// Version checks, extraction and writer admission require actual success.
// Exploratory commands instead preserve the native result and exit status.
function execute(program, args, timeout = 0, env = process.env, live = false) {
  const result = invoke(program, args, timeout, env, live);
  if (result.status !== 0) {
    const message = (result.stderr ?? Buffer.alloc(0)).toString("utf8").trim();
    throw new Error(program + " failed: " + (message || "exit " + result.status));
  }
  return result.stdout ?? Buffer.alloc(0);
}

function publicationFailure(stored, repository, graphHash) {
  if (stored?.version !== stampVersion || !engineVersionPattern.test(stored.engineVersion ?? ""))
    return "unverified local Graphify index; run sync";
  if (stored.repository !== repository) return "indexed repository differs";
  if (!graphHash) return "local graph file is absent";
  if (stored.graphSha256 !== graphHash) return "graph changed since last verified local stamp; revision is unverified";
  return null;
}

export function evaluateIndex(stored, current, graphHash) {
  const reason = publicationFailure(stored, current.repository, graphHash);
  if (reason) return { status: "BLOCKED", queryable: false, reason };
  const gaps = [];
  if (stored.engineVersion !== current.engineVersion) gaps.push("indexed engine differs");
  if (current.unsafeTracked || current.unsafeUntracked) gaps.push("source paths require safe admission");
  // Native Git ignore handling distinguishes tracked and untracked paths.
  // The admitted content inventory retains that distinction but not HEAD,
  // staged object IDs or dirty-state bookkeeping.
  if (!/^[a-f0-9]{64}$/.test(stored.sourceContent ?? "") || stored.sourceContent !== current.sourceContent)
    gaps.push("current source content is not proven indexed");
  return { status: gaps.length ? "INVALIDATED" : "PASS", queryable: true, reason: gaps.length ? gaps.join("; ") : null };
}

function currentState() {
  const version = execute(graphifyExe, ["--version"], 0, canonicalGitEnvironment())
    .toString("utf8").trim();
  const engineVersion = /^graphify (\S+)$/.exec(version)?.[1];
  if (!engineVersionPattern.test(engineVersion ?? "")) throw new Error("BLOCKED: unverified native Graphify engine version");
  return { ...captureSourceSnapshot(root), engineVersion };
}

function assertRealDirectory(path) {
  const info = lstatSync(path);
  if (!info.isDirectory() || info.isSymbolicLink() || !samePath(realpathSync(path), resolve(path)))
    throw new Error("BLOCKED: redirected local Graphify directory");
}

// Only verified native state can seed a later incremental update.
function inspectCandidate() {
  if (!lstatSync(candidate, { throwIfNoEntry: false })) return null;
  const digest = createHash("sha256");
  function visit(path, prefix = "") {
    assertRealDirectory(path);
    for (const name of readdirSync(path).sort()) {
      const child = join(path, name);
      const relative = prefix + name;
      const info = lstatSync(child);
      if (info.isDirectory() && !info.isSymbolicLink()) {
        digest.update("directory\0").update(relative).update("\0");
        visit(child, relative + "/");
      } else {
        if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 ||
            !samePath(realpathSync(child), resolve(child))) {
          throw new Error("BLOCKED: non-regular candidate content");
        }
        digest.update("file\0").update(relative).update("\0")
          .update(sha256(readVerifiedFile(child, graphLimit).bytes)).update("\0");
      }
    }
  }
  visit(candidate);
  return digest.digest("hex");
}

function clearCandidate() {
  if (inspectCandidate() !== null) rmSync(candidate, { recursive: true });
}

function prepareCandidate(stored, current, graphDigest, force) {
  const nativeDigest = inspectCandidate();
  const reuse = !force && nativeDigest !== null && Boolean(graphDigest) &&
    stored?.version === stampVersion && stored.repository === current.repository &&
    stored.engineVersion === current.engineVersion &&
    stored.graphSha256 === graphDigest && stored.nativeStateSha256 === nativeDigest;
  if (!reuse) {
    clearCandidate();
    mkdirSync(candidate);
    assertRealDirectory(candidate);
  } else {
    // Our verified source fingerprint disagrees with the prior publication.
    // The native update manifest has a timestamp-only fast path (including
    // settled, deliberately preserved timestamps). Drop only generated
    // admission metadata: an absent manifest requests a full native corpus
    // reconciliation, while the AST cache still reuses content-keyed results.
    // Clear its separate stat index too so cache keys come from actual bytes.
    // Do not use --force: it also bypasses the native shrink protection.
    for (const metadata of [join(candidate, "manifest.json"), join(candidate, "cache", "stat-index.json")]) {
      try { unlinkSync(metadata); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
    }
  }
  return reuse;
}

function readPublishedGraph() {
  return readVerifiedFile(graph, graphLimit, { allowMissing: true })?.bytes ?? null;
}

function readStamp() {
  const record = readVerifiedFile(stamp, 65536, { allowMissing: true });
  if (!record) return null;
  try { return JSON.parse(record.bytes.toString("utf8")); }
  catch { return null; }
}

function validate() {
  if (lstatSync(outputDir, { throwIfNoEntry: false })) assertRealDirectory(outputDir);
  const current = currentState();
  const indexed = readStamp();
  const bytes = readPublishedGraph();
  const graphDigest = bytes ? sha256(bytes) : null;
  return { current, indexed, graphDigest, assessment: evaluateIndex(indexed, current, graphDigest) };
}

export function planSync(indexed, current, graphDigest) {
  if (indexed?.repository && indexed.repository !== current.repository) throw new Error("BLOCKED: indexed repository differs");
  if (current.unsafeTracked || current.unsafeUntracked) return "deferred";
  return evaluateIndex(indexed, current, graphDigest).status === "PASS" ? "current" : "refresh";
}

export function withRefreshLock(path, operation) {
  let descriptor;
  try { descriptor = openSync(path, "wx"); }
  catch (error) {
    if (error.code === "EEXIST") {
      throw Object.assign(new Error("BLOCKED: local Graphify refresh is already in progress or requires lock recovery"), { code: busyCode });
    }
    throw error;
  }
  let release = true;
  try {
    try {
      writeFileSync(descriptor, JSON.stringify({ version: 1, pid: process.pid, startedAt: new Date().toISOString() }) + "\n");
      fsyncSync(descriptor);
    } finally { closeSync(descriptor); }
    return operation();
  } catch (error) {
    if (error?.preserveRefreshLock) release = false;
    throw error;
  } finally { if (release) unlinkSync(path); }
}

function inspectRefreshLock(path) {
  const { bytes, stat } = readVerifiedFile(path, 4096);
  const digest = sha256(bytes);
  let owner = null;
  if (bytes.length) {
    try { owner = JSON.parse(bytes.toString("utf8")); } catch {
      throw new Error("BLOCKED: unreadable refresh lock owner");
    }
    if (owner?.version !== 1 || !Number.isSafeInteger(owner.pid) || owner.pid <= 0 ||
        !Number.isFinite(Date.parse(owner.startedAt))) {
      throw new Error("BLOCKED: invalid refresh lock owner");
    }
  }
  return { digest, owner, identity: [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.birthtimeNs].map(String) };
}

// Recovery is a verified operation by the sole local
// writer. A dead PID alone is not sufficient: a native child can survive.
export function recoverRefreshLock(path, expectedDigest, assertNoWriters) {
  const initial = inspectRefreshLock(path);
  if (!/^[a-f0-9]{64}$/.test(expectedDigest) || initial.digest !== expectedDigest) {
    throw new Error("BLOCKED: reviewed refresh lock changed");
  }
  if (initial.owner) {
    try {
      process.kill(initial.owner.pid, 0);
      throw new Error("BLOCKED: refresh lock owner is alive");
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  }
  assertNoWriters();
  const current = inspectRefreshLock(path);
  if (JSON.stringify(current) !== JSON.stringify(initial)) {
    throw new Error("BLOCKED: reviewed refresh lock changed");
  }
  // Keep the interrupted attempt's evidence rather than deleting it. All
  // regular writers still acquire the same exclusive lock.
  const saved = path + ".recovered-" + randomUUID();
  renameSync(path, saved);
  return saved;
}

// The operating system, canonical checkout, and independent native inventory
// own admission. A missing optional process environment hint is not identity.
export function assertRecoverySource({ platform, host, reportedHost, checkout }) {
  const canonical = typeof checkout === "string" && checkout.replaceAll("\\", "/").toLowerCase() === "d:/samrim";
  if (platform !== "win32" || host?.toUpperCase() !== "BTHWANI" ||
      (reportedHost && reportedHost.toUpperCase() !== "BTHWANI") || !canonical) {
    throw new Error("BLOCKED: refresh recovery requires the authorized Surface process inventory");
  }
}

function assertNoLocalGraphifyWriters() {
  assertRecoverySource({
    platform: process.platform, host: hostname(), reportedHost: process.env.COMPUTERNAME,
    checkout: realpathSync(root),
  });
  const script = [
    '$ErrorActionPreference="Stop"',
    '$hostRecord=@(Get-CimInstance Win32_ComputerSystem -ErrorAction Stop)',
    'if($hostRecord.Count -ne 1 -or $hostRecord[0].Name -ine "BTHWANI" -or [Environment]::MachineName -ine "BTHWANI"){throw "RECOVERY_HOST_UNVERIFIED"}',
    '$inventory=@(Get-CimInstance Win32_Process -ErrorAction Stop)',
    'if(@($inventory|Where-Object ProcessId -eq '+process.pid+').Count -ne 1 -or @($inventory|Where-Object ProcessId -eq $PID).Count -ne 1){throw "RECOVERY_INVENTORY_UNVERIFIED"}',
    '$writers=@($inventory|Where-Object {$_.ProcessId -ne '+process.pid+' -and ($_.Name -match "^graphify.*\\.exe$" -or ($_.Name -match "^(node|pythonw?|uv|uvx).*\\.exe$" -and (-not $_.CommandLine -or $_.CommandLine -match "graphify")))})',
    'if($writers.Count -gt 0){throw "RECOVERY_WRITERS_PRESENT"}',
  ].join("; ");
  execute("C:\\Program Files\\PowerShell\\7\\pwsh.exe", ["-NoProfile", "-NonInteractive", "-Command", script], 15000);
}

export function withSyncRefreshLock(path, operation, assertNoWriters) {
  try { return withRefreshLock(path, operation); }
  catch (error) {
    if (error.code !== busyCode) throw error;
    const reviewed = inspectRefreshLock(path);
    recoverRefreshLock(path, reviewed.digest, assertNoWriters);
    return withRefreshLock(path, operation);
  }
}

function refresh(force = false) {
  mkdirSync(outputDir, { recursive: true });
  assertRealDirectory(outputDir);
  return withSyncRefreshLock(lock, () => {
    const before = currentState();
    const stored = readStamp();
    const oldGraph = readPublishedGraph();
    const oldDigest = oldGraph ? sha256(oldGraph) : null;
    const plan = planSync(stored, before, oldDigest);
    if (plan === "deferred") throw new Error("BLOCKED: source paths require safe admission");
    if (!force && plan === "current") {
      process.stdout.write("PASS: verified graph already matches current admitted source content\n");
      return;
    }
    const reuse = prepareCandidate(stored, before, oldDigest, force);
    const env = { ...canonicalGitEnvironment(), GRAPHIFY_OUT: "graphify-out/.candidate" };
    delete env.GRAPHIFY_CHANGED;
    delete env.GRAPHIFY_FORCE;
    const rebuild = () => execute(graphifyExe, ["update", ".", "--no-cluster"], 0, env, true);
    try {
      rebuild();
    } catch (error) {
      if (!reuse || error.preserveRefreshLock) throw error;
      process.stderr.write("Native incremental update failed; retrying from clean generated state: " + error.message + "\n");
      prepareCandidate(stored, before, oldDigest, true);
      rebuild();
    }
    const after = currentState();
    if (after.unsafeTracked || after.unsafeUntracked || JSON.stringify(before) !== JSON.stringify(after)) {
      throw new Error("INVALIDATED: checkout changed during local Graphify indexing");
    }
    const graphBytes = readVerifiedFile(candidateGraph, graphLimit).bytes;
    const parsed = JSON.parse(graphBytes.toString("utf8"));
    if (!Array.isArray(parsed.nodes) || parsed.nodes.length === 0 || !Array.isArray(parsed.links))
      throw new Error("FAIL: local Graphify refresh produced an invalid graph");
    const next = { version: stampVersion, repository: after.repository, branch: after.branch,
      head: after.head, sourceContent: after.sourceContent, engineVersion: after.engineVersion,
      graphSha256: sha256(graphBytes), nativeStateSha256: inspectCandidate() };
    const tempGraph = graph + "." + process.pid + ".tmp";
    const tempStamp = stamp + "." + process.pid + ".tmp";
    const rollback = graph + "." + process.pid + ".rollback";
    let graphPublished = false;
    try {
      if (oldGraph) writeFileSync(rollback, oldGraph, { flag: "wx" });
      writeFileSync(tempGraph, graphBytes, { flag: "wx" });
      writeFileSync(tempStamp, JSON.stringify(next, null, 2) + "\n", { flag: "wx" });
      renameSync(tempGraph, graph);
      graphPublished = true;
      renameSync(tempStamp, stamp);
    } catch (error) {
      if (graphPublished) {
        if (oldGraph) renameSync(rollback, graph);
        else unlinkSync(graph);
      }
      throw error;
    } finally {
      for (const path of [tempGraph, tempStamp, rollback]) if (existsSync(path)) unlinkSync(path);
    }
    process.stdout.write("\nPASS: local index matches " + after.branch + " @ " + after.head.slice(0, 12) +
      (after.dirty ? " (including current local edits)" : "") + "\n");
  }, assertNoLocalGraphifyWriters);
}

// Exploration admits the publication, not a claim about current source.
// Explicit status/coverage remain responsible for full source verification.
function queryPublication() {
  const git = openRepositoryReader(root);
  if (git("rev-parse", "--abbrev-ref", "HEAD").toString("utf8").trim().startsWith("archive/")) {
    throw new Error("BLOCKED: source branch is not admitted");
  }
  if (lstatSync(outputDir, { throwIfNoEntry: false })) assertRealDirectory(outputDir);
  const indexed = readStamp();
  const bytes = readPublishedGraph();
  const graphDigest = bytes ? sha256(bytes) : null;
  const repository = git.checkout.replaceAll("\\", "/").toLowerCase();
  const reason = publicationFailure(indexed, repository, graphDigest);
  if (reason) throw new Error("BLOCKED: " + reason);
  return { indexed, graphDigest, repository };
}

function query(action, args) {
  if (args.some(arg => arg === "--graph" || arg.startsWith("--graph="))) {
    throw new Error("Use the local published graph; --graph is managed by the runner");
  }
  const before = queryPublication();
  const result = invoke(graphifyExe, [action, ...args, "--graph", graph], 0, canonicalGitEnvironment());
  const after = queryPublication();
  if (JSON.stringify(before) !== JSON.stringify(after)) {
    throw new Error("BLOCKED: graph publication changed during query");
  }
  process.stderr.write("DIAGNOSTIC: published local graph; source freshness not checked. Use status/coverage only when current evidence is needed.\n");
  if (result.stderr?.length) process.stderr.write(result.stderr);
  if (result.stdout?.length) process.stdout.write(result.stdout);
  process.exitCode = result.status;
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

  // The extractor may spell a Windows path differently from Git. A path
  // string (even a realpath string) is not a file identity. Reuse the source
  // admission boundary: reject redirected, linked, missing or changed files
  // and compare the volume/file identifiers from the verified open handles.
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

  const represented = [];
  const missing = [];
  const unadmitted = [];
  for (const name of paths) {
    if (!authored.has(name)) unadmitted.push(name);
    else if (representedByGraph(name)) represented.push(name);
    else missing.push(name);
  }
  return { coverage: missing.length || unadmitted.length ? "FAIL" : "PASS",
    requested: [...paths], represented, missing, unadmitted };
}

function coverage(paths) {
  assertCoverageScope(paths);
  const before = validate();
  const emit = (result) => {
    process.stdout.write(JSON.stringify({
      ...result, coverageKind: "FILE_NODE_MEMBERSHIP_ONLY",
      branch: before.current.branch, head: before.current.head,
      indexedHead: before.indexed?.head ?? null, indexedBranch: before.indexed?.branch ?? null, graphSha256: before.graphDigest,
      sourceFingerprint: before.current.sourceContent, indexedSourceFingerprint: before.indexed?.sourceContent ?? null,
      engineVersion: before.current.engineVersion,
      indexedEngineVersion: before.indexed?.engineVersion ?? null,
    }, null, 2) + "\n");
    if (result.coverage !== "PASS") process.exitCode = 2;
  };
  if (before.assessment.status !== "PASS") {
    return emit({ coverage: before.assessment.status, requested: paths, reason: before.assessment.reason });
  }
  const bytes = readPublishedGraph();
  if (!bytes || sha256(bytes) !== before.graphDigest) {
    return emit({ coverage: "INVALIDATED", requested: paths, reason: "graph changed during coverage measurement" });
  }
  const admitted = new Set(before.current.files);
  const result = measureFileCoverage(paths, admitted, JSON.parse(bytes.toString("utf8")).nodes, root);
  const after = validate();
  if (!after.assessment.queryable || JSON.stringify(before) !== JSON.stringify(after)) {
    return emit({ coverage: after.assessment.queryable ? "INVALIDATED" : "BLOCKED",
      requested: paths, reason: "source or graph changed during coverage measurement" });
  }
  return emit(result);
}


function main() {
  const [action = "sync", ...args] = process.argv.slice(2);
  if (action === "recover-lock" && args.length === 1) {
    recoverRefreshLock(lock, args[0], assertNoLocalGraphifyWriters);
    process.stdout.write("PASS: reviewed orphan lock archived; existing sync remains the index writer\n");
    return;
  }
  if (action === "refresh" && args.length === 0) return refresh(true);
  if (action === "sync" && args.length === 0) return refresh();
  if (action === "status" && args.length === 0) {
    const { current, indexed, graphDigest, assessment } = validate();
    process.stdout.write(JSON.stringify({
      status: assessment.status, queryable: assessment.queryable,
      reason: assessment.reason, branch: current.branch, head: current.head,
      indexedHead: indexed?.head ?? null, indexedBranch: indexed?.branch ?? null, dirty: current.dirty,
      engineVersion: current.engineVersion, indexedEngineVersion: indexed?.engineVersion ?? null,
      graphSha256: graphDigest, sourceFingerprint: current.sourceContent, indexedSourceFingerprint: indexed?.sourceContent ?? null,
      refreshing: existsSync(lock), unsafeTracked: current.unsafeTracked, unsafeUntracked: current.unsafeUntracked,
      lockReview: existsSync(lock) ? (() => {
        try {
          const { digest, owner } = inspectRefreshLock(lock);
          return { digest, owner };
        } catch { return null; }
      })() : null,
      coverage: assessment.status === "PASS" ? "NOT_RUN" : assessment.status,
    }, null, 2) + "\n");
    if (!assessment.queryable) process.exitCode = 2;
    return;
  }
  if (action === "coverage" && args.length > 0) return coverage(args);
  if (["query", "path", "explain", "affected", "god-nodes", "cycles"].includes(action)) return query(action, args);
  throw new Error("Usage: node tools/dev/graphify-local.mjs [sync | refresh | status | recover-lock <reviewed SHA-256> | coverage <repo-relative paths...> | query/path/explain/affected/god-nodes/cycles <native arguments>]");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(); }
  catch (error) {
    process.stderr.write(error.message + "\n");
    process.exitCode = 2;
  }
}
