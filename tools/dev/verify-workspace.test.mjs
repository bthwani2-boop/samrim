import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { verifyGitIgnore, verifyServicePlacement, verifyWorkspace } from "./verify-workspace.mjs";

const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const gitExecutable = process.platform === "win32" ? "C:\\Program Files\\Git\\cmd\\git.exe" : "/usr/bin/git";
function fixture(t) {
  const base = mkdtempSync(join(tmpdir(), "bthwani-workspace-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return base;
}
function put(base, name, content = "") {
  const path = join(base, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}
function serviceFixture(t) {
  const base = fixture(t);
  for (const owner of ["identity", "dsh", "wlt"]) {
    put(base, "services/" + owner + "/backend/cmd/" + owner + "/main.go", "package main\n");
    put(base, "services/" + owner + "/backend/internal/domain/handler.go", "package domain\n");
    put(base, "services/" + owner + "/database/schema/00_owner.sql", "SELECT 1;\n");
    put(base, "services/" + owner + "/contracts/openapi/" + owner + ".openapi.yaml", "openapi: 3.1.0\n");
    put(base, "services/" + owner + "/contracts/openapi/paths/runtime.yaml", "{}\n");
  }
  put(base, "services/wlt/database/sandbox/10_demo.sql", "SELECT 1;\n");
  put(base, "services/dsh/database/access/00_runtime.sql", "SELECT 1;\n");
  put(base, "services/identity/database/access/00_runtime.sql", "SELECT 1;\n");
  return base;
}
function git(base, ...args) {
  return execFileSync(gitExecutable, args, { cwd: base, stdio: "pipe" });
}

test("native workspace admission verifies current repository and frozen lock", () => {
  const result = verifyWorkspace(root);
  assert.ok(result.projects >= 10);
  assert.equal(result.lock, "NATIVE_FROZEN_LOCK_ONLY");
  assert.equal(result.localGoVerified, false);
});

test("workspace admission rejects a root development launcher, even if empty", t => {
  const base = fixture(t);
  for (const name of [".node-version", ".go-version"]) {
    copyFileSync(join(root, name), join(base, name));
  }
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  for (const dev of ["", "node launcher.mjs"]) {
    put(base, "package.json", JSON.stringify({ ...manifest, scripts: { ...manifest.scripts, dev } }));
    assert.throws(() => verifyWorkspace(base), /Root development launcher is not admitted/);
  }
});
test("native workspace CLI admits exact toolchain and rejects unsupported options", () => {
  const cli = join(root, "tools/dev/verify-workspace.mjs");
  const strict = spawnSync(process.execPath, [cli, "--require-exact-toolchain"], { cwd: root, encoding: "utf8" });
  assert.equal(strict.status, 0, strict.stderr);
  assert.equal(JSON.parse(strict.stdout.trim().slice("WORKSPACE_SOURCE_PASS ".length)).localGoVerified, true);
  const invalid = spawnSync(process.execPath, [cli, "--unsupported"], { cwd: root, encoding: "utf8" });
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /Unsupported workspace option/);
});

test("exact Go toolchain admission rejects PATH-resolved command names", () => {
  const cli = join(root, "tools/dev/verify-workspace.mjs");
  const relative = spawnSync(process.execPath, [cli, "--require-exact-toolchain"], {
    cwd: root, encoding: "utf8", env: { ...process.env, GO_EXECUTABLE: "go" },
  });
  assert.notEqual(relative.status, 0);
  assert.match(relative.stderr, /Exact Go executable must be an absolute path/);
});

test("owner placement admits command, domain, baseline, sandbox and OpenAPI sources", t => {
  const base = serviceFixture(t);
  put(base, "services/wlt/database/schema/50_additional_domain.sql", "SELECT 1;\n");
  put(base, "services/identity/clients/index.ts", "export {};\n");
  put(base, "services/dsh/clients/generated/dsh-operations.ts", "export {};\n");
  put(base, "services/wlt/clients/owner.test.mjs", "export {};\n");
  verifyServicePlacement(base);
});

for (const [name, error] of [
  ["services/hr/backend/cmd/hr/main.go", /Service owner inventory/],
  ["services/dsh/backend/main.go", /Go source outside/],
  ["services/dsh/backend/owner.ts", /Client source outside/],
  ["services/identity/database/owner.mjs", /Client source outside/],
  ["services/wlt/contracts/owner.cjs", /Client source outside/],
  ["services/dsh/owner.tsx", /Client source outside/],
  ["services/identity/backend/owner.mts", /Client source outside/],
  ["services/wlt/backend/owner.cts", /Client source outside/],
  ["services/dsh/backend/owner.js", /Client source outside/],
  ["services/identity/contracts/owner.jsx", /Client source outside/],
  ["services/wlt/Clients/owner.ts", /Client source outside/],
  ["services/dsh/backend/internal/misc/handler.go", /named owner domain/],
  ["services/identity/database/migrations/01_old.sql", /baseline-first/],
  ["services/dsh/database/migrations/01_new.sql", /baseline-first/],
  ["services/wlt/database/migrations/01_agreement_runtime.sql", /baseline-first/],
  ["services/wlt/database/migrations/01_agreement_runtime_rollback.sql", /baseline-first/],
  ["services/dsh/database/sandbox/10_demo.sql", /SQL outside/],
  ["services/dsh/database/access/10_extra.sql", /SQL outside/],
  ["services/identity/database/access/10_extra.sql", /SQL outside/],
  ["services/wlt/database/access/00_runtime.sql", /SQL outside/],
  ["services/wlt/contracts/openapi/path/runtime.yaml", /OpenAPI paths/],
]) {
  test("reject misplaced source: " + name, t => {
    const base = serviceFixture(t);
    put(base, name);
    assert.throws(() => verifyServicePlacement(base), error);
  });
}

test("reject redirected authored service domain", t => {
  const base = serviceFixture(t);
  const external = fixture(t);
  symlinkSync(external, join(base, "services/dsh/backend/internal/redirected"), process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => verifyServicePlacement(base), /redirected/);
});

test("native Git admission preserves tests and source while excluding credentials", t => {
  const base = fixture(t);
  copyFileSync(join(root, ".gitignore"), join(base, ".gitignore"));
  git(base, "init", "-q");
  git(base, "add", ".gitignore");
  verifyGitIgnore(base);
  put(base, ".gitignore", "node_modules/\n.env\n");
  assert.throws(() => verifyGitIgnore(base), /Unexpected Git visibility|Canonical Git read failed/);
});

test("native Git admission rejects an ignored tracked file", t => {
  const base = fixture(t);
  copyFileSync(join(root, ".gitignore"), join(base, ".gitignore"));
  git(base, "init", "-q");
  put(base, "coverage/result.json", "{}");
  git(base, "add", ".gitignore");
  git(base, "add", "-f", "coverage/result.json");
  assert.throws(() => verifyGitIgnore(base), /Ignored tracked source/);
});

function workspaceFixture(t, omitted = "") {
  const base = serviceFixture(t);
  function copy(name) {
    mkdirSync(dirname(join(base, name)), { recursive: true });
    copyFileSync(join(root, name), join(base, name));
  }
  for (const name of [".node-version", ".go-version", ".gitignore", ".editorconfig", ".gitattributes",
    "package.json", "pnpm-workspace.yaml", "pnpm-lock.yaml", "nx.json", "tsconfig.base.json", "biome.json", "knip.jsonc",
    "tools/mobile/define-bthwani-expo-app.cjs", "docs/README.md"]) copy(name);
  for (const name of readdirSync(join(root, "patches"))) copy("patches/" + name);
  for (const scope of ["apps", "packages", "services"]) {
    for (const name of readdirSync(join(root, scope))) {
      const project = scope + "/" + name;
      if (project !== omitted) {
        copy(project + "/package.json");
        copy(project + "/tsconfig.json");
      }
    }
  }
  for (const owner of ["identity", "dsh", "wlt"]) {
    for (const name of ["README.md", "clients/index.ts", "clients/README.md", "backend/go.mod", "tsconfig.json",
      "contracts/openapi/" + owner + ".openapi.yaml"]) copy("services/" + owner + "/" + name);
  }
  git(base, "init", "-q");
  git(base, "add", ".gitignore");
  return base;
}

test("exact Node pin rejects a recreated duplicate version source", t => {
  const base = workspaceFixture(t);
  put(base, ".nvmrc", readFileSync(join(base, ".node-version")));
  assert.throws(() => verifyWorkspace(base), /Retired path: .nvmrc/);
});

test("local Nx admission rejects telemetry, cloud connection and custom runner configuration", t => {
  const base = workspaceFixture(t);
  const nx = JSON.parse(readFileSync(join(base, "nx.json"), "utf8"));
  for (const [overrides, expected] of [
    [{ analytics: true }, /usage telemetry/],
    [{ neverConnectToCloud: false }, /Cloud connection/],
    [{ nxCloudId: "0123456789abcdef01234567" }, /configuration: nxCloudId/],
    [{ nxCloudAccessToken: "" }, /configuration: nxCloudAccessToken/],
    [{ nxCloudUrl: "https://example.invalid" }, /configuration: nxCloudUrl/],
    [{ nxCloudEncryptionKey: "" }, /configuration: nxCloudEncryptionKey/],
    [{ tasksRunnerOptions: { default: { runner: "nx-cloud" } } }, /configuration: tasksRunnerOptions/],
  ]) {
    put(base, "nx.json", JSON.stringify({ ...nx, ...overrides }));
    assert.throws(() => verifyWorkspace(base), expected);
  }
});

test("native workspace admission rejects weakened release-age settings and exemptions", t => {
  const base = workspaceFixture(t);
  const path = "pnpm-workspace.yaml";
  const original = readFileSync(join(base, path), "utf8");
  for (const [changed, expected] of [
    [original.replace("minimumReleaseAge: 1440", "minimumReleaseAge: 0"), /Effective pnpm setting: minimumReleaseAge/],
    [original.replace("minimumReleaseAgeStrict: true", "minimumReleaseAgeStrict: false"), /Effective pnpm setting: minimumReleaseAgeStrict/],
    [original + "\nminimumReleaseAgeExclude:\n  - expo@58.1.2\n", /Unapproved pnpm release-age exclusions/],
  ]) {
    assert.notEqual(changed, original);
    put(base, path, changed);
    assert.throws(() => verifyWorkspace(base), expected);
  }
});

test("native workspace admission rejects missing local dependency owners", t => {
  const base = workspaceFixture(t, "packages/http-json");
  assert.throws(() => verifyWorkspace(base), /Missing or mismatched native workspace dependency: .*@bthwani\/http-json/);
});

test("native workspace admission rejects misdirected local dependency links", t => {
  const base = workspaceFixture(t);
  const lock = readFileSync(join(base, "pnpm-lock.yaml"), "utf8");
  const changed = lock.replace("link:../../packages/http-json", "link:../../packages/expo-experience");
  assert.notEqual(changed, lock);
  put(base, "pnpm-lock.yaml", changed);
  assert.throws(() => verifyWorkspace(base), /Missing or mismatched native workspace dependency: .*@bthwani\/http-json/);
});

test("native frozen resolution rejects actual manifest and lock divergence", t => {
  const base = workspaceFixture(t);
  const manifest = JSON.parse(readFileSync(join(base, "package.json"), "utf8"));
  assert.equal(verifyWorkspace(base).lock, "NATIVE_FROZEN_LOCK_ONLY");
  manifest.devDependencies.nx = "24.0.8";
  put(base, "package.json", JSON.stringify(manifest));
  const originalLock = readFileSync(join(base, "pnpm-lock.yaml"));
  assert.throws(() => verifyWorkspace(base), /Pinned pnpm failed: install --lockfile-only --frozen-lockfile --ignore-scripts/);
  assert.ok(originalLock.equals(readFileSync(join(base, "pnpm-lock.yaml"))));
});

test("compiler configuration cannot redirect canonical owner resolution", t => {
  const base = workspaceFixture(t);
  const configs = ["tsconfig.base.json", "apps/customer/tsconfig.json", "packages/http-json/tsconfig.json", "services/identity/tsconfig.json"];
  for (const name of configs) {
    const original = JSON.parse(readFileSync(join(base, name), "utf8"));
    for (const [field, value] of Object.entries({
      paths: { "@bthwani/identity": ["../merchant/src/private.ts"] },
      baseUrl: "../merchant", rootDirs: ["src", "../merchant/src"],
      typeRoots: ["../merchant/src"], moduleSuffixes: [".private", ""],
      resolvePackageJsonExports: false, moduleResolution: "node10",
    })) {
      put(base, name, JSON.stringify({ ...original, compilerOptions: { ...original.compilerOptions, [field]: value } }));
      assert.throws(() => verifyWorkspace(base), new RegExp("Compiler configuration.*" + field), name + " " + field);
    }
    put(base, name, JSON.stringify(original));
    put(base, name, JSON.stringify({ ...original, extends: "../merchant/tsconfig.json" }));
    assert.throws(() => verifyWorkspace(base), /Compiler configuration.*extends/, name);
    put(base, name, JSON.stringify(original));
    for (const field of ["files", "include", "references"]) {
      const value = field === "references" ? [{ path: "../merchant" }] : ["../merchant/src/private.ts"];
      put(base, name, JSON.stringify({ ...original, [field]: value }));
      assert.throws(() => verifyWorkspace(base), new RegExp("Compiler configuration.*" + field), name + " " + field);
    }
    put(base, name, JSON.stringify(original));
  }
});

test("compiler admission rejects obsolete root compiler aliases and mismatched project pins", t => {
  const base = workspaceFixture(t);
  const rootManifest = JSON.parse(readFileSync(join(base, "package.json"), "utf8"));
  const merchant = JSON.parse(readFileSync(join(base, "apps/merchant/package.json"), "utf8"));
  put(base, "package.json", JSON.stringify({
    ...rootManifest, devDependencies: { ...rootManifest.devDependencies, "@typescript/native": "npm:typescript@7.0.2" },
  }));
  assert.throws(() => verifyWorkspace(base), /Unpinned root tool/);
  put(base, "package.json", JSON.stringify(rootManifest));
  merchant.devDependencies.typescript = "7.0.3";
  put(base, "apps/merchant/package.json", JSON.stringify(merchant));
  assert.throws(() => verifyWorkspace(base), /Native compiler pins differ/);
});
