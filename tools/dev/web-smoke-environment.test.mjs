import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertIsolatedWebEnvironment, assertNoWebEnvironmentFiles, isolatedWebEnvironment } from "./web-smoke-environment.mjs";


test("isolated host environment admits system essentials, never owner activation or Node injection", () => {
  const input = { PATH: "synthetic-path", SystemRoot: "synthetic-root", BTHWANI_ISOLATED_TEST_MODE: "true",
    OPERATOR_ENABLE_ISOLATED_PASSKEY_BFF: "true", EXPO_PUBLIC_DSH_API_URL: "https://example.invalid",
    NODE_OPTIONS: "--require synthetic-preload", HTTPS_PROXY: "https://example.invalid", NODE_V8_COVERAGE: "synthetic-coverage", NODE_ENV: "test" };
  const admitted = isolatedWebEnvironment(input);
  assert.equal(admitted.PATH, "synthetic-path");
  assert.equal(admitted.SystemRoot, "synthetic-root");
  assert.equal(admitted.NODE_ENV, "production");
  assert.equal(admitted.NODE_V8_COVERAGE, "");
  assert.throws(() => assertIsolatedWebEnvironment({ ...admitted, NODE_V8_COVERAGE: "synthetic-coverage" }));
  assert.doesNotThrow(() => assertIsolatedWebEnvironment(admitted));
  for (const name of ["BTHWANI_ISOLATED_TEST_MODE", "OPERATOR_ENABLE_ISOLATED_PASSKEY_BFF",
    "EXPO_PUBLIC_DSH_API_URL", "NODE_OPTIONS", "HTTPS_PROXY"]) {
    assert.equal(Object.hasOwn(admitted, name), false);
    assert.throws(() => assertIsolatedWebEnvironment({ ...admitted, [name]: input[name] }), /not isolated/);
  }
  assert.throws(() => assertIsolatedWebEnvironment({ ...admitted, NODE_ENV: "test" }), /Invalid isolated/);
  assert.throws(() => isolatedWebEnvironment(input, "test"), /Unknown Web smoke mode/);
});

test("actual spawned Web smoke worker cannot inherit Windows account metadata or owner settings", () => {
  const shared = new URL("./web-smoke-environment.mjs", import.meta.url).href;
  const names = ["HOMEDRIVE", "HOMEPATH", "LOGONSERVER", "USERDOMAIN", "USERNAME"];
  const blocked = ["BTHWANI_SYNTHETIC_SECRET", "EXPO_PUBLIC_DSH_API_URL", "NODE_OPTIONS", "HTTPS_PROXY"];
  const probe = [
    'import assert from "node:assert/strict";',
    `import { assertIsolatedWebEnvironment } from ${JSON.stringify(shared)};`,
    `const names = ${JSON.stringify(names)};`,
    `const blocked = ${JSON.stringify(blocked)};`,
    "assertIsolatedWebEnvironment(process.env);",
    'assert.equal(process.env.NODE_V8_COVERAGE, "");',
    'for (const name of blocked) assert.equal(process.env[name], undefined, name);',
    'for (const name of names) {',
    '  assert.equal(process.env[name], process.platform === "win32" ? "" : undefined, name);',
    '  assert.throws(() => assertIsolatedWebEnvironment({ ...process.env, [name]: "SYNTHETIC" }));',
    '}',
  ].join("\n");
  const parent = [
    'import assert from "node:assert/strict";',
    'import { spawnSync } from "node:child_process";',
    `import { isolatedWebEnvironment } from ${JSON.stringify(shared)};`,
    `for (const name of ${JSON.stringify([...names, ...blocked])}) process.env[name] = "SYNTHETIC";`,
    `const result = spawnSync(process.execPath, ["--input-type=module", "-e", ${JSON.stringify(probe)}], {`,
    '  env: isolatedWebEnvironment(), encoding: "utf8", timeout: 10000, windowsHide: true,',
    '});',
    "assert.equal(result.error, undefined, result.error?.message);",
    "assert.equal(result.status, 0, result.stderr);",
  ].join("\n");
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", parent], {
    env: isolatedWebEnvironment(), encoding: "utf8", timeout: 15000, windowsHide: true,
  });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, result.stderr);
});

test("isolated Web smoke admits only an inspectable directory with no environment entries", t => {
  const root = mkdtempSync(join(tmpdir(), "bthwani-web-smoke-fixture-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const app = join(root, "app");
  assert.throws(() => assertNoWebEnvironmentFiles(app));
  mkdirSync(app);
  writeFileSync(join(app, ".env.example"), "FIXTURE_ONLY=1");
  assert.doesNotThrow(() => assertNoWebEnvironmentFiles(app));
  assert.throws(() => assertNoWebEnvironmentFiles(join(app, ".env.example")));
  for (const name of [".env", ".env.local", ".env.production", ".env.production.local",
    ".env.development", ".env.development.local", ".env.test", ".env.test.local"]) {
    const file = join(app, name);
    writeFileSync(file, "FIXTURE_ONLY=1");
    assert.throws(() => assertNoWebEnvironmentFiles(app), /environment file is not admitted/);
    rmSync(file);
  }
  const directory = join(app, ".env.local");
  mkdirSync(directory);
  assert.throws(() => assertNoWebEnvironmentFiles(app), /environment file is not admitted/);
  rmSync(directory, { recursive: true });
  // A dangling directory link is still a forbidden entry, not evidence of absence.
  symlinkSync(join(root, "missing-target"), directory, "junction");
  assert.throws(() => assertNoWebEnvironmentFiles(app), /environment file is not admitted/);
});
