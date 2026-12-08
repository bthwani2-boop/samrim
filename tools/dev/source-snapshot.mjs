// Source admission for the local index and exact candidate evidence.
// The security owner performs all verified file and Git object reads.
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { extname, join } from "node:path";
import {
  containsLikelySecret, containsLikelySecretBytes, forbiddenName,
  gitBlobIdentity, openRepositoryReader, readVerifiedFile, readVerifiedGitBlob,
} from "../security/verify-secrets.mjs";

const supportedSource = /^(?:\.[cm]?[jt]sx?|\.go|\.sql|\.mdx?|\.ya?ml|\.json|\.css|\.html|\.ps1|\.sh|\.py|\.toml)$/i;
const authoredRoot = /^(?:apps|services|packages|tools|infra|docs|governance|specs|tests|\.github|\.specify|\.agents)$/;
const excludedPart = /^(?:\.git|\.ssh|\.secrets|secrets|credentials|node_modules|graphify-out|\.next|\.expo|\.nx|dist|build|coverage)$/i;
const canonicalName = name => process.platform === "win32" ? name.toLowerCase() : name;
// Git emits verbatim path bytes, not a text document with a BOM.
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
export const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

function records(bytes) {
  if (!bytes.length) return [];
  const items = decoder.decode(bytes).split("\0");
  if (items.pop() !== "") throw new Error("BLOCKED: unterminated Git inventory");
  return items;
}

function readSource(root, name, untracked) {
  const parts = name.split("/");
  if (forbiddenName(name) || containsLikelySecret(name) ||
      parts.some(part => !part || part === "." || part === ".." ||
        /[\\:]/.test(part) || [...part].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) || excludedPart.test(part))) {
    throw new Error("unsafe source path");
  }
  if (untracked && (!supportedSource.test(extname(name)) ||
      (parts.length !== 1 && !authoredRoot.test(parts[0])))) {
    throw new Error("unsupported untracked source");
  }
  let directory = root;
  for (const part of parts.slice(0, -1)) {
    directory = join(directory, part);
    const stat = lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("redirected source");
  }
  const { bytes } = readVerifiedFile(join(root, ...parts), 4 * 1024 * 1024);
  if ((untracked && bytes.includes(0)) || containsLikelySecretBytes(bytes)) {
    throw new Error("sensitive source");
  }
  return bytes;
}

// One inventory for tracked and untracked paths. Reject ambiguous names rather
// than allowing a later Git record to replace an earlier candidate.
/** @param {string | null} objectFormat */
export function inspectSourceFiles(root, tracked, untracked, objectFormat = null, git = null) {
  const digest = createHash("sha256");
  const unsafeTracked = [], unsafeUntracked = [], files = [], differentFromIndex = [];
  const candidates = new Map();
  const seen = new Set();
  const oidLength = objectFormat === "sha256" ? 64 : objectFormat === "sha1" ? 40 : null;
  function admit(name, oid, unsafe) {
    const key = canonicalName(name);
    if (seen.has(key)) { unsafe.push(name); return; }
    seen.add(key);
    candidates.set(name, oid);
  }
  for (const entry of tracked) {
    const match = /^(100644|100755) ([0-9a-f]{40}|[0-9a-f]{64}) 0\t(.+)$/.exec(entry);
    if (!match || (oidLength && match[2].length !== oidLength)) {
      unsafeTracked.push(entry.split("\t").at(-1)); continue;
    }
    admit(match[3], match[2], unsafeTracked);
  }
  for (const name of untracked) admit(name, null, unsafeUntracked);
  for (const [name, oid] of [...candidates].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
    const isNew = oid === null;
    digest.update(name).update("\0").update(isNew ? "untracked\0" : "tracked\0");
    try {
      let bytes;
      try { bytes = readSource(root, name, isNew); }
      catch (error) {
        if (isNew || error.code !== "ENOENT") throw error;
        bytes = null;
      }
      const changed = objectFormat && (isNew || bytes === null || gitBlobIdentity(bytes, objectFormat) !== oid);
      if (changed) differentFromIndex.push(name);
      if (!isNew && changed && git && containsLikelySecretBytes(readVerifiedGitBlob(git, oid, objectFormat))) {
        throw new Error("sensitive staged source");
      }
      digest.update(bytes === null ? "deleted" : sha256(bytes)).update("\0");
      if (bytes !== null) files.push(name);
    } catch {
      (isNew ? unsafeUntracked : unsafeTracked).push(name);
      digest.update("unsafe\0");
    }
  }
  return { digest: digest.digest("hex"), unsafeTracked, unsafeUntracked, files, differentFromIndex };
}

export function captureSourceSnapshot(checkout, { requireBranch = false, requireCommitted = false } = {}) {
  const git = openRepositoryReader(checkout);
  const gitText = (...args) => decoder.decode(git(...args)).replace(/\r?\n$/, "");
  function identity() {
    git.assertCheckout();
    const branch = gitText("rev-parse", "--abbrev-ref", "HEAD");
    if (branch.startsWith("archive/") || (requireBranch && branch === "HEAD")) {
      throw new Error("BLOCKED: source branch is not admitted");
    }
    return { branch, head: gitText("rev-parse", "HEAD") };
  }
  const before = identity();
  const status = git("status", "--porcelain=v1", "-z", "--untracked-files=all");
  const index = git("ls-files", "--stage", "-z");
  const untracked = git("ls-files", "--others", "--exclude-standard", "-z");
  const trackedNames = records(index);
  const untrackedNames = records(untracked);
  const objectFormat = gitText("rev-parse", "--show-object-format");
  if (!["sha1", "sha256"].includes(objectFormat)) throw new Error("SOURCE_OBJECT_FORMAT_UNSUPPORTED");
  let treeId;
  if (requireCommitted) {
    treeId = gitText("rev-parse", before.head + "^{tree}");
    const expected = records(git("ls-tree", "-r", "-z", treeId))
      .map(entry => entry.replace(/^([0-7]{6}) blob ([0-9a-f]+)\t/, "$1 $2 0\t"));
    if (status.length || untracked.length || expected.length !== trackedNames.length ||
        expected.some((entry, i) => entry !== trackedNames[i])) {
      throw new Error("CI_CANDIDATE_NOT_CLEAN_AND_ADMITTED");
    }
  }
  const admission = inspectSourceFiles(git.checkout, trackedNames, untrackedNames, objectFormat, requireCommitted ? null : git);
  // Git status is advisory for working bytes: assume-unchanged and
  // skip-worktree can omit real edits or deletions. Use the same verified
  // admission for both local classification and committed-source rejection.
  const dirty = status.length !== 0 || admission.differentFromIndex.length !== 0;
  const unsafe = admission.unsafeTracked.length !== 0 || admission.unsafeUntracked.length !== 0;
  if (requireCommitted && (dirty || unsafe)) {
    throw new Error("CI_CANDIDATE_NOT_CLEAN_AND_ADMITTED: actual bytes differ from committed source or are unsafe");
  }
  const worktree = createHash("sha256").update("graph-source-v2\0").update(index)
    .update(status).update(admission.digest).digest("hex");
  const after = identity();
  if (before.branch !== after.branch || before.head !== after.head ||
      !index.equals(git("ls-files", "--stage", "-z")) ||
      !status.equals(git("status", "--porcelain=v1", "-z", "--untracked-files=all")) ||
      !untracked.equals(git("ls-files", "--others", "--exclude-standard", "-z"))) {
    throw new Error("INVALIDATED: checkout changed during fingerprinting");
  }
  return {
    repository: git.checkout.replaceAll("\\", "/").toLowerCase(),
    ...before, ...(requireCommitted ? { tree: treeId } : {}),
    worktree, dirty, sourceContent: admission.digest,
    unsafeTracked: admission.unsafeTracked.length,
    unsafeUntracked: admission.unsafeUntracked.length, files: admission.files,
  };
}
