#!/usr/bin/env node
// Verify immutable Git objects and actual tracked working bytes through one reader.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const gitExecutable = process.platform === "win32" ? "C:\\Program Files\\Git\\cmd\\git.exe" : "/usr/bin/git";
const maxBytes = 64 * 1024 * 1024;
const comparable = name => process.platform === "win32" ? name.toLowerCase() : name;
export const samePath = (left, right) => comparable(left) === comparable(right);

/* Canonical marker policy. All byte representations use the same predicates.
   This is a bounded marker check, not a general credential-discovery engine. */
const secretPatterns = [
  /-----BEGIN (?:(?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----/,
  /["']private_key["']\s*:/,
  /gh[pousr]_[A-Za-z0-9_]{20,}/,
  /github_pat_[A-Za-z0-9_]{20,}/,
  /sk_live_[A-Za-z0-9]{12,}/,
  /AKIA[0-9A-Z]{16}/,
];

export function forbiddenName(name) {
  const path = name.replaceAll("\\", "/");
  return /(^|\/)(credentials\.json|google-services\.json|GoogleService-Info\.plist)$|\.(jks|keystore|p12|p8|pem|key)$|(^|\/)\.env($|\.)/i.test(path) &&
    !/(^|\/)\.env\.example$/i.test(path);
}

export function containsLikelySecret(text) {
  return secretPatterns.some(pattern => pattern.test(text));
}

export function containsLikelySecretBytes(bytes) {
  if (containsLikelySecret(bytes.toString("latin1"))) return true;
  // Every supported wide representation of an ASCII marker includes NUL.
  if (!bytes.includes(0)) return false;

  // Binary containers do not guarantee a UTF-16 code-unit boundary.
  // Inspect each possible alignment and byte order, without altering the
  // verified source bytes or dropping a complete final code unit.
  for (const offset of [0, 1]) {
    const length = bytes.length - offset;
    if (length < 2) continue;
    const view = bytes.subarray(offset, offset + length - length % 2);
    if (containsLikelySecret(view.toString("utf16le")) ||
        containsLikelySecret(Buffer.from(view).swap16().toString("utf16le"))) {
      return true;
    }
  }
  return false;
}

function regularSingleLink(stat) {
  return stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1n;
}

function sameFileVersion(actual, original) {
  return regularSingleLink(actual) && actual.dev === original.dev && actual.ino === original.ino &&
    actual.size === original.size && actual.mtimeNs === original.mtimeNs && actual.ctimeNs === original.ctimeNs;
}

function nameStillIdentifiesFile(file, original) {
  try {
    // The standard Node resolver rejects redirected ancestors but preserves a
    // legitimate Windows 8.3 spelling. The native resolver expands short names;
    // comparing its spelling to the input would reject the same physical file.
    return sameFileVersion(lstatSync(file, { bigint: true }), original) &&
      samePath(realpathSync(file), resolve(file));
  } catch {
    return false;
  }
}

// Opening precedes admission. All content comes from the same descriptor;
// check the descriptor and its name before and after the bounded read.
export function readVerifiedFile(file, limit, { allowMissing = false } = {}) {
  assert.ok(Number.isSafeInteger(limit) && limit >= 0, "Invalid verified read bound");
  let fd;
  try {
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    if (allowMissing && error.code === "ENOENT" && !lstatSync(file, { throwIfNoEntry: false })) return null;
    throw error;
  }
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!regularSingleLink(stat) || stat.size > BigInt(limit) || !nameStillIdentifiesFile(file, stat))
      throw new Error("BLOCKED: unsafe file path");

    // One additional byte detects growth without relying on a second open.
    const buffer = Buffer.alloc(Number(stat.size) + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const count = readSync(fd, buffer, offset, buffer.length - offset, null);
      if (!count) break;
      offset += count;
    }
    if (BigInt(offset) !== stat.size || !sameFileVersion(fstatSync(fd, { bigint: true }), stat) ||
        !nameStillIdentifiesFile(file, stat))
      throw new Error("BLOCKED: unsafe or changed file");
    return { bytes: buffer.subarray(0, offset), stat };
  } finally {
    closeSync(fd);
  }
}

export function canonicalGitEnvironment() {
  // The caller may not choose another repository, index, object database,
  // replacement ref namespace or injected Git configuration for source proof.
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !key.toUpperCase().startsWith("GIT_")));
  return { ...env, GIT_NO_REPLACE_OBJECTS: "1", GIT_OPTIONAL_LOCKS: "0",
    GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" };
}

// Reject redirected ancestors before expanding a legitimate Windows short
// name. Compare the physical directory and its identity, not Git's spelling.
function checkoutIdentity(directory) {
  const spelling = resolve(directory);
  const stat = lstatSync(spelling, { bigint: true });
  assert.ok(stat.isDirectory() && !stat.isSymbolicLink() &&
    samePath(realpathSync(spelling), spelling), "Wrong checkout");
  return { path: realpathSync.native(spelling), dev: stat.dev, ino: stat.ino };
}

function sameCheckout(left, right) {
  return samePath(left.path, right.path) && left.dev === right.dev && left.ino === right.ino;
}

export function openRepositoryReader(checkout) {
  const requested = resolve(checkout);
  const initial = checkoutIdentity(requested);
  const env = canonicalGitEnvironment();
  const execute = (args, input) => {
    try {
      return execFileSync(gitExecutable, ["--no-replace-objects", "--no-optional-locks", ...args], {
        cwd: initial.path, env, maxBuffer: maxBytes, timeout: 30000, input,
        windowsHide: true, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      });
    } catch {
      throw new Error("Canonical Git read failed: " + args[0]);
    }
  };
  const read = (...args) => execute(args);
  read.checkout = initial.path;
  read.assertCheckout = () => {
    const actual = read("rev-parse", "--show-toplevel").toString("utf8").replace(/\r?\n$/, "");
    assert.ok(sameCheckout(checkoutIdentity(requested), initial) &&
      sameCheckout(checkoutIdentity(actual), initial), "Wrong checkout");
  };
  read.assertCheckout();
  read.batchBlobs = ids => {
    assert.ok(Array.isArray(ids) && ids.length > 0 && ids.every(id =>
      typeof id === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(id)), "Invalid Git blob identities");
    return execute(["cat-file", "--batch"], ids.join("\n") + "\n");
  };
  return read;
}

function parseInventory(inventory, format, tree = false) {
  const entries = new Map();
  const oidLength = format === "sha256" ? 64 : 40;
  const oid = "([a-f0-9]{" + oidLength + "})";
  const regular = tree
    ? new RegExp("^(100644|100755) blob " + oid + " +([0-9]+)\\t(.+)$")
    : new RegExp("^(100644|100755) " + oid + " 0\\t(.+)$");
  const records = new TextDecoder("utf-8", { fatal: true }).decode(inventory).split("\0");
  assert.equal(records.pop(), "", "Unterminated Git inventory");
  for (const record of records) {
    const match = regular.exec(record);
    assert.ok(match, "Secret guard rejects unresolved or non-regular Git entries");
    const name = match[tree ? 4 : 3];
    assert.ok(name.split("/").every(part => part && part !== "." && part !== ".." &&
      !/[\\:]/.test(part) && ![...part].some(char => char.charCodeAt(0) < 32)), "Unsafe tracked path");
    const key = comparable(name);
    assert.ok(!entries.has(key), "Ambiguous tracked path");
    const size = tree ? Number(match[3]) : undefined;
    if (tree) assert.ok(Number.isSafeInteger(size) && size >= 0 && size + 128 <= maxBytes, "Unsupported Git blob size");
    entries.set(key, { name, oid: match[2], size });
  }
  return [...entries.values()];
}

export function gitBlobIdentity(bytes, format) {
  return createHash(format).update("blob " + bytes.length + "\0").update(bytes).digest("hex");
}

export function readVerifiedGitBlob(git, oid, format) {
  const bytes = git("cat-file", "blob", oid);
  assert.equal(gitBlobIdentity(bytes, format), oid, "Index object identity mismatch");
  return bytes;
}

function admittedName(name, violations) {
  const marked = containsLikelySecret(name);
  if (forbiddenName(name) || marked) {
    violations.push((marked ? "[redacted path]" : name) + ": forbidden tracked credential filename");
    return false;
  }
  return true;
}

function scanBytes(name, bytes, version, violations) {
  if (containsLikelySecretBytes(bytes)) violations.push(name + ": likely secret marker in " + version + " bytes (value redacted)");
}

function verifyTrackedSecrets(git, format) {
  const inventory = git("ls-files", "--stage", "-z");
  const violations = [];
  let staged = 0;
  let working = 0;
  for (const { name, oid } of parseInventory(inventory, format)) {
    if (!admittedName(name, violations)) continue;
    let actual;
    try {
      actual = readVerifiedFile(resolve(root, name), maxBytes, { allowMissing: true });
    } catch {
      violations.push(name + ": secret guard rejects redirected, changed or unsupported tracked file");
      continue;
    }
    if (actual) {
      working++;
      scanBytes(name, actual.bytes, "working", violations);
    }
    // Exact identity allows one read to cover both versions.
    if (!actual || gitBlobIdentity(actual.bytes, format) !== oid)
      scanBytes(name, readVerifiedGitBlob(git, oid, format), "staged", violations);
    staged++;
  }
  git.assertCheckout();
  assert.ok(inventory.equals(git("ls-files", "--stage", "-z")), "Index changed during secret verification");
  assert.deepEqual(violations, [], "Tracked source secret guard failed; inspect locally without printing values.");
  console.log("TRACKED_SECRET_MARKERS_PASS files=" + staged + " staged=" + staged +
    " working=" + working + " binary_markers_scanned=true full_history=NOT_SCANNED");
}

// Verify every distinct immutable tree's path policy and authenticate each
// unique blob once per invocation. No persistent cache or reused evidence.
function verifyImmutableTrees(git, format, trees) {
  const violations = [];
  const blobs = new Map();
  let files = 0;
  for (const tree of new Set(trees)) {
    const entries = parseInventory(git("ls-tree", "-r", "-l", "-z", "--full-tree", tree), format, true);
    files += entries.length;
    for (const entry of entries) {
      if (!admittedName(entry.name, violations)) continue;
      const existing = blobs.get(entry.oid);
      if (existing) assert.equal(existing.size, entry.size, "Inconsistent Git blob size");
      else blobs.set(entry.oid, entry);
    }
  }
  let batch = [];
  let bound = 0;
  function verifyBatch() {
    if (!batch.length) return;
    const bytes = git.batchBlobs(batch.map(entry => entry.oid));
    let offset = 0;
    for (const { name, oid, size } of batch) {
      const header = Buffer.from(oid + " blob " + size + "\n", "ascii");
      assert.ok(bytes.subarray(offset, offset + header.length).equals(header), "Unexpected Git batch header");
      offset += header.length;
      const body = bytes.subarray(offset, offset + size);
      offset += size;
      assert.ok(body.length === size && bytes[offset] === 10, "Truncated Git blob");
      offset++;
      assert.equal(gitBlobIdentity(body, format), oid, "Git blob identity mismatch");
      scanBytes(name, body, "immutable", violations);
    }
    assert.equal(offset, bytes.length, "Unexpected Git batch data");
    batch = [];
    bound = 0;
  }
  for (const entry of blobs.values()) {
    const cost = entry.size + 128;
    if (bound + cost > maxBytes) verifyBatch();
    batch.push(entry);
    bound += cost;
  }
  verifyBatch();
  git.assertCheckout();
  assert.deepEqual(violations, [], "Immutable source secret guard failed; inspect locally without printing values.");
  return { files, blobs: blobs.size };
}

function exactOid(format, object) {
  const length = format === "sha256" ? 64 : 40;
  return typeof object === "string" && new RegExp("^[a-f0-9]{" + length + "}$").test(object);
}

function verifyImmutableSecrets(git, format, object) {
  assert.ok(exactOid(format, object), "Exact Git object required");
  const type = git("cat-file", "-t", object).toString("ascii").trim();
  assert.ok(type === "tree" || type === "commit", "Expected Git tree or commit");
  const tree = type === "tree" ? object : git("rev-parse", object + "^{tree}").toString("ascii").trim();
  const { files, blobs } = verifyImmutableTrees(git, format, [tree]);
  console.log("IMMUTABLE_SECRET_MARKERS_PASS object=" + object + " tree=" + tree +
    " files=" + files + " unique_blobs=" + blobs + " binary_markers_scanned=true full_history=NOT_SCANNED");
}

// Use the actual push destination. Local tracking refs can be stale or
// belong to a different destination than the remote's push URL.
function publishedBranchTips(git, format, destination) {
  const rows = git("ls-remote", "--heads", "--", destination).toString("utf8").trimEnd();
  const tips = new Set();
  for (const row of rows ? rows.split(/\r?\n/) : []) {
    const [oid, ref, extra] = row.split("\t");
    assert.ok(exactOid(format, oid) && ref?.startsWith("refs/heads/") && extra === undefined,
      "Invalid remote branch inventory");
    tips.add(oid);
  }
  return [...tips];
}

function verifyPush(git, format, destination, protocol) {
  const reject = reason => { throw new Error("PRE_PUSH_REJECT: " + reason); };
  const commits = new Map();
  const branchTrees = new Set();
  let publishedTips;
  for (const line of protocol.split(/\r?\n/)) {
    if (!line) continue;
    const fields = line.split(" ");
    if (fields.length !== 4 || fields.some(field => !field)) reject("invalid ref protocol");
    const [, local, remoteRef, remote] = fields;
    if (!remoteRef.startsWith("refs/heads/")) reject("unsupported ref; separate authorized validation required");
    if (!exactOid(format, local) || !exactOid(format, remote)) reject("invalid object identities");
    if (/^0+$/.test(local)) reject("ref deletion is outside this guard");
    const newBranch = /^0+$/.test(remote);
    const objects = newBranch ? [[local, "local"]] : [[local, "local"], [remote, "remote"]];
    for (const [oid, side] of objects) {
      try {
        if (git("cat-file", "-t", oid).toString("ascii").trim() !== "commit") reject("invalid " + side + " commit");
      } catch { reject("missing or invalid " + side + " commit"); }
    }
    let revisions;
    if (newBranch) {
      try { publishedTips ??= publishedBranchTips(git, format, destination); }
      catch { reject("cannot read existing branches at the push destination"); }
      const tree = git("rev-parse", local + "^{tree}").toString("ascii").trim();
      if (!exactOid(format, tree)) reject("invalid new branch tree");
      branchTrees.add(tree);
      // Unknown remote tips cannot exclude any local history from the scan.
      revisions = ["--ignore-missing", local, "--not", ...publishedTips];
    } else {
      try { git("merge-base", "--is-ancestor", remote, local); }
      catch { reject("not a proven fast-forward"); }
      revisions = [remote + ".." + local];
    }
    let rows;
    try {
      rows = git("rev-list", "--format=%H %T", "--no-commit-header", ...revisions, "--")
        .toString("ascii").trim();
    } catch { reject("cannot enumerate outgoing commits"); }
    for (const row of rows ? rows.split(/\r?\n/) : []) {
      const [commit, tree, extra] = row.split(" ");
      if (extra !== undefined || !exactOid(format, commit) || !exactOid(format, tree)) reject("invalid outgoing commit inventory");
      commits.set(commit, tree);
    }
  }
  for (const tree of commits.values()) branchTrees.add(tree);
  if (!branchTrees.size) return;
  // Preserve the native structural check for every commit and merge parent.
  for (const commit of commits.keys()) {
    try { git("diff-tree", "--check", "--root", "-r", "-m", commit, "--"); }
    catch { reject("invalid outgoing diff " + commit); }
  }
  let result;
  try { result = verifyImmutableTrees(git, format, branchTrees); }
  catch (error) { throw new Error("PRE_PUSH_REJECT: invalid outgoing secret markers", { cause: error }); }
  console.log("OUTGOING_SOURCE_PASS commits=" + commits.size + " trees=" + branchTrees.size +
    " files=" + result.files + " unique_blobs=" + result.blobs +
    " binary_markers_scanned=true full_history=NOT_SCANNED");
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const git = openRepositoryReader(root);
  const format = git("rev-parse", "--show-object-format").toString("ascii").trim();
  assert.ok(["sha1", "sha256"].includes(format), "Unsupported Git object format");
  const args = process.argv.slice(2);
  if (!args.length) verifyTrackedSecrets(git, format);
  else if (args.length === 2 && args[0] === "--pre-push" && args[1])
    verifyPush(git, format, args[1], readFileSync(0, "utf8"));
  else {
    assert.ok(args.length === 2 && args[0] === "--object", "Expected --object with an exact Git identity or --pre-push");
    verifyImmutableSecrets(git, format, args[1]);
  }
}
