import assert from "node:assert/strict";
import test from "node:test";
import { inspectSourceFiles } from "./source-snapshot.mjs";

test("tracked and untracked source bytes are admitted through one real-file boundary", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, linkSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "graphify-admission-"));
  const entry = name => "100644 "+"a".repeat(40)+" 0\t"+name;
  try {
    mkdirSync(join(dir,"apps"));
    const file = join(dir,"apps","new.ts");
    writeFileSync(file,"export const n=1;");
    const tracked = [entry("apps/new.ts")];
    const first = inspectSourceFiles(dir, tracked, []);
    assert.deepEqual(first.unsafeTracked, []);
    assert.deepEqual(first.unsafeUntracked, []);
    writeFileSync(file,"export const n=2;");
    assert.notEqual(inspectSourceFiles(dir,tracked,[]).digest,first.digest);
    assert.notEqual(inspectSourceFiles(dir,[],["apps/new.ts"]).digest,first.digest);
    writeFileSync(join(dir,"apps",".env"),"SYNTHETIC=1");
    assert.deepEqual(inspectSourceFiles(dir,[entry("apps/.env")],[]).unsafeTracked,["apps/.env"]);
    assert.deepEqual(inspectSourceFiles(dir,[],["apps/.env"]).unsafeUntracked,["apps/.env"]);
    writeFileSync(file,"const key = 'sk_"+"live_"+"A".repeat(16)+"';");
    assert.deepEqual(inspectSourceFiles(dir,tracked,[]).unsafeTracked,["apps/new.ts"]);
    const marker = "ghp_"+"a".repeat(30);
    for (const bytes of [Buffer.concat([Buffer.from([0]),Buffer.from(marker)]),Buffer.from(marker,"utf16le"),Buffer.from(marker,"utf16le").swap16(),Buffer.concat([Buffer.from([0x41]),Buffer.from(marker,"utf16le")]),Buffer.concat([Buffer.from([0x41]),Buffer.from(marker,"utf16le").swap16()])]) {
      writeFileSync(file,bytes);
      assert.deepEqual(inspectSourceFiles(dir,tracked,[]).unsafeTracked,["apps/new.ts"]);
    }
    writeFileSync(file,Buffer.from([0,1,2,3]));
    assert.deepEqual(inspectSourceFiles(dir,tracked,[]).unsafeTracked,[]);
    writeFileSync(file,"export const n=3;");
    linkSync(file,join(dir,"apps","alias.ts"));
    assert.deepEqual(inspectSourceFiles(dir,tracked,[]).unsafeTracked,["apps/new.ts"]);
    rmSync(join(dir,"apps","alias.ts"));
    symlinkSync(dir,join(dir,"apps","linked"),process.platform==="win32"?"junction":"dir");
    assert.deepEqual(inspectSourceFiles(dir,[entry("apps/linked/apps/new.ts")],[]).unsafeTracked,["apps/linked/apps/new.ts"]);
    assert.deepEqual(inspectSourceFiles(dir,[],["../outside.ts"]).unsafeUntracked,["../outside.ts"]);
    assert.deepEqual(inspectSourceFiles(dir,["120000 "+"a".repeat(40)+" 0\tapps/new.ts"],[]).unsafeTracked,["apps/new.ts"]);
    rmSync(file);
    const removed=inspectSourceFiles(dir,tracked,[]);
    assert.deepEqual(removed.unsafeTracked,[]);
    assert.notEqual(removed.digest,first.digest);
  } finally {rmSync(dir,{recursive:true,force:true});}
});

test("source snapshot rejects sensitive staged bytes even after working bytes are repaired or removed", async () => {
  const { captureSourceSnapshot } = await import("./source-snapshot.mjs");
  const { execFileSync } = await import("node:child_process");
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir=mkdtempSync(join(tmpdir(),"source-stage-admission-"));
  const exe=process.platform==="win32"?"C:\\Program Files\\Git\\cmd\\git.exe":"/usr/bin/git";
  const git=(...args)=>execFileSync(exe,args,{cwd:dir,stdio:"pipe"});
  try {
    git("init","-q");
    const file=join(dir,"sample.ts");
    writeFileSync(file,"export const n=1;\n");
    git("add","sample.ts");
    git("-c","user.name=Fixture","-c","user.email=fixture@example.invalid","-c","commit.gpgsign=false","-c","core.hooksPath="+dir,"commit","-qm","initial");
    writeFileSync(file,Buffer.concat([Buffer.from([0x41]),Buffer.from("ghp_"+"a".repeat(30),"utf16le")]));
    git("add","sample.ts");
    writeFileSync(file,"export const n=1;\n");
    assert.equal(captureSourceSnapshot(dir).unsafeTracked,1);
    rmSync(file);
    assert.equal(captureSourceSnapshot(dir).unsafeTracked,1);
    writeFileSync(file,"export const n=2;\n");
    git("add","sample.ts");
    assert.equal(captureSourceSnapshot(dir).unsafeTracked,0);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

test("ambiguous and non-stage-zero Git records fail closed rather than overwrite a candidate", async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "snapshot-inventory-"));
  try {
    writeFileSync(join(dir, "a.ts"), "export const n=1;");
    const entry = "100644 " + "a".repeat(40) + " 0\ta.ts";
    assert.ok(inspectSourceFiles(dir, [entry, entry], []).unsafeTracked.length > 0);
    assert.ok(inspectSourceFiles(dir, [entry.replace(" 0\t", " 1\t")], []).unsafeTracked.length > 0);
    assert.ok(inspectSourceFiles(dir, [entry], ["a.ts"]).unsafeUntracked.length > 0);
    assert.ok(inspectSourceFiles(dir, [], ["a.ts", "a.ts"]).unsafeUntracked.length > 0);
    if (process.platform === "win32") {
      const alias = entry.replace("a.ts", "A.ts");
      assert.ok(inspectSourceFiles(dir, [entry, alias], []).unsafeTracked.length > 0);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

for (const format of ["sha1", "sha256"]) {
test("actual committed bytes, tracked deletion and untracked admission bind " + format + " source identity", async () => {
  const { captureSourceSnapshot } = await import("./source-snapshot.mjs");
  const { execFileSync } = await import("node:child_process");
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "snapshot-committed-"));
  const executable = process.platform === "win32" ? "C:\\Program Files\\Git\\cmd\\git.exe" : "/usr/bin/git";
  const git = (...args) => execFileSync(executable, args, { cwd: dir, stdio: "pipe" });
  try {
    git("init", "-q", "--object-format=" + format);
    const file = join(dir, "sample.ts");
    writeFileSync(file, "export const n=1;\n");
    git("add", "sample.ts");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath="+dir, "commit", "-qm", "initial");
    const clean = captureSourceSnapshot(dir, { requireCommitted: true });
    assert.equal(clean.tree, git("rev-parse", "HEAD^{tree}").toString().trim());
    assert.deepEqual(clean.files, ["sample.ts"]);
    writeFileSync(file, "export const n=2;\n");
    const edited = captureSourceSnapshot(dir);
    assert.notEqual(edited.worktree, clean.worktree);
    assert.throws(() => captureSourceSnapshot(dir, { requireCommitted: true }), /CI_CANDIDATE_NOT_CLEAN_AND_ADMITTED/);
    rmSync(file);
    const deleted = captureSourceSnapshot(dir);
    assert.deepEqual(deleted.files, []);
    assert.equal(deleted.unsafeTracked, 0);
    assert.notEqual(deleted.worktree, edited.worktree);
    writeFileSync(join(dir,"new.ts"), "export const n=3;\n");
    assert.deepEqual(captureSourceSnapshot(dir).files, ["new.ts"]);
    writeFileSync(join(dir,"new.bin"), "not source");
    assert.equal(captureSourceSnapshot(dir).unsafeUntracked, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
}

test("source identity reports actual local bytes even when Git status omits tracked changes", async () => {
  const { captureSourceSnapshot } = await import("./source-snapshot.mjs");
  const { execFileSync } = await import("node:child_process");
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "snapshot-hidden-local-"));
  const executable = process.platform === "win32" ? "C:\\Program Files\\Git\\cmd\\git.exe" : "/usr/bin/git";
  const git = (...args) => execFileSync(executable, args, { cwd: dir, stdio: "pipe" });
  try {
    git("init", "-q");
    const file = join(dir, "sample.ts");
    writeFileSync(file, "export const n=1;\n");
    git("add", "sample.ts");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath="+dir, "commit", "-qm", "initial");
    const clean = captureSourceSnapshot(dir, { requireCommitted: true });
    assert.equal(clean.dirty, false);
    git("update-index", "--assume-unchanged", "sample.ts");
    assert.equal(captureSourceSnapshot(dir).dirty, false);
    writeFileSync(file, "export const n=2;\n");
    assert.equal(git("status", "--porcelain").length, 0);
    const edited = captureSourceSnapshot(dir);
    assert.notEqual(edited.worktree, clean.worktree);
    assert.equal(edited.dirty, true);
    assert.throws(() => captureSourceSnapshot(dir, { requireCommitted: true }), /CI_CANDIDATE_NOT_CLEAN_AND_ADMITTED/);
    writeFileSync(file, "export const n=1;\n");
    assert.equal(captureSourceSnapshot(dir).dirty, false);
    git("update-index", "--no-assume-unchanged", "sample.ts");
    git("update-index", "--skip-worktree", "sample.ts");
    rmSync(file);
    assert.equal(git("status", "--porcelain").length, 0);
    const missing = captureSourceSnapshot(dir);
    assert.deepEqual(missing.files, []);
    assert.equal(missing.dirty, true);
    assert.notEqual(missing.worktree, clean.worktree);
    assert.throws(() => captureSourceSnapshot(dir, { requireCommitted: true }), /CI_CANDIDATE_NOT_CLEAN_AND_ADMITTED/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("native untracked inventory preserves a leading U+FEFF in the first filename", async () => {
  const { captureSourceSnapshot } = await import("./source-snapshot.mjs");
  const { execFileSync } = await import("node:child_process");
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "snapshot-exact-name-"));
  const exe = process.platform === "win32" ? "C:\\Program Files\\Git\\cmd\\git.exe" : "/usr/bin/git";
  const git = (...args) => execFileSync(exe, args, { cwd: dir, stdio: "pipe" });
  try {
    git("init", "-q");
    // The similarly named ignored file must never substitute for authored bytes.
    writeFileSync(join(dir, ".gitignore"), "/source.ts\n");
    git("add", ".gitignore");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath="+dir, "commit", "-qm", "initial");
    const branch = "fixture-\uFEFF";
    git("switch", "-qc", branch);
    assert.equal(captureSourceSnapshot(dir, { requireBranch: true }).branch, branch);
    git("switch", "-qc", "archive/fixture");
    assert.throws(() => captureSourceSnapshot(dir), /source branch is not admitted/);
    git("switch", "--detach", "-q");
    assert.throws(() => captureSourceSnapshot(dir, { requireBranch: true }), /source branch is not admitted/);
    assert.equal(captureSourceSnapshot(dir).branch, "HEAD");
    git("switch", "-q", branch);
    const name = "\uFEFFsource.ts";
    writeFileSync(join(dir, "source.ts"), "ignored\n");
    writeFileSync(join(dir, name), "export const n=1;\n");
    assert.deepEqual(git("ls-files", "--others", "--exclude-standard", "-z"), Buffer.from(name + "\0"));
    const first = captureSourceSnapshot(dir);
    assert.deepEqual(first.files, [".gitignore", name]);
    assert.equal(first.unsafeUntracked, 0);
    writeFileSync(join(dir, "source.ts"), "changed ignored bytes\n");
    assert.equal(captureSourceSnapshot(dir).sourceContent, first.sourceContent);
    writeFileSync(join(dir, name), "export const n=2;\n");
    assert.notEqual(captureSourceSnapshot(dir).sourceContent, first.sourceContent);
    writeFileSync(join(dir, name), "ghp_" + "a".repeat(30));
    assert.equal(captureSourceSnapshot(dir).unsafeUntracked, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
