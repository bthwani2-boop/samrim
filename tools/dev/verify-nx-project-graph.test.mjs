import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import YAML from "yaml";

const root = fileURLToPath(new URL("../..", import.meta.url));
const require = createRequire(import.meta.url);
const manifest = require.resolve("nx/package.json");
const nx = resolve(dirname(manifest), require(manifest).bin.nx);

// Native Nx owns graph construction and invalidation. Never cache task results
// in this verification; the graph cache is not test-result evidence.
const env = { ...process.env, NX_DAEMON: "false", NX_NO_CLOUD: "true", NX_SKIP_NX_CACHE: "true" };
delete env.NX_LEGACY_AFFECTED;

const goProjects = ["dsh-backend", "identity-backend", "wlt-backend"];
const design = "@bthwani/design-system";
const surfaces = ["@bthwani/captain", "@bthwani/control-panel", "@bthwani/customer", "@bthwani/merchant"];
const mobile = surfaces.filter(name => name !== "@bthwani/control-panel");
const harnessScript = "node ../../tools/dev/run-coverage.mjs --project";

function nativeJSON(executable, args, options = {}) {
  const result = spawnSync(executable, args, {
    cwd: root, env, encoding: "utf8", shell: false, windowsHide: true,
    timeout: 60_000, maxBuffer: 4 * 1024 * 1024, ...options,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}

function projects(target) {
  const names = nativeJSON(process.execPath, [nx, "show", "projects", "--with-target=" + target, "--json"]);
  assert.ok(Array.isArray(names) && names.every(name => typeof name === "string"));
  assert.equal(new Set(names).size, names.length);
  return names.sort();
}

function affectedTasks(file, targets) {
  // Exercise Nx 24's actual task selection (the same affected command as CI),
  // not a second implementation of its project or dependency graph.
  const report = nativeJSON(process.execPath, [nx, "affected", "-t", ...targets, "--files=" + file, "--explain=stdout"]);
  assert.deepEqual(report.requested.targets, targets);
  const tasks = [...Object.keys(report.affected), ...Object.keys(report.upstream)];
  assert.equal(new Set(tasks).size, tasks.length);
  assert.ok(tasks.every(id => targets.some(target => id.endsWith(":" + target))), file);
  return tasks.sort();
}

function affected(file, target = "test") {
  return affectedTasks(file, [target]).map(id => id.slice(0, -(target.length + 1))).sort();
}

function expectAffected(cases, target = "test") {
  for (const [file, expected] of cases) {
    assert.deepEqual(affected(file, target), [...expected].sort(), file);
  }
}

// Independently enumerate authored manifests, not the Nx graph under test.
const inventory = spawnSync("git", ["ls-files", "-z", "--", "apps/*/package.json", "packages/*/package.json", "services/*/package.json"], {
  cwd: root, encoding: "utf8", shell: false, windowsHide: true, timeout: 30_000,
});
assert.ifError(inventory.error);
assert.equal(inventory.status, 0, inventory.stderr);
const manifests = inventory.stdout.split("\0").filter(file => /^(apps|packages|services)\/[^/]+\/package\.json$/u.test(file))
  .map(file => ({ file, ...JSON.parse(readFileSync(resolve(root, file), "utf8")) }));
assert.ok(manifests.length > 0);
assert.equal(new Set(manifests.map(pkg => pkg.name)).size, manifests.length);
for (const pkg of manifests) {
  assert.equal(pkg.name, "@bthwani/" + pkg.file.split("/")[1], pkg.file);
  assert.equal(pkg.scripts?.test, harnessScript, pkg.file);
}
const nodeProjects = manifests.map(pkg => pkg.name).sort();

test("native test targets retain all admitted owner and surface suites", () => {
  assert.deepEqual(projects("test"), [...goProjects, ...manifests.map(pkg => pkg.name)].sort());
});

test("owner contract, schema and serving ACL changes reach their complete native test consumer chain", () => {
  const dshConsumers = [...surfaces, "@bthwani/dsh", "@bthwani/wlt", ...goProjects];
  const groups = [
    [[...dshConsumers, "@bthwani/identity"], [
      "services/identity/contracts/openapi/paths/session.yaml",
      "services/identity/database/schema/20_sessions.sql",
      "services/identity/database/access/00_runtime.sql",
    ]],
    [dshConsumers, [
      "services/dsh/contracts/openapi/paths/stores.yaml",
      "services/dsh/contracts/openapi/paths/captain-standing.yaml",
      "services/dsh/database/schema/50_captains.sql",
      "services/dsh/database/schema/00_marketplace.sql",
      "services/dsh/database/access/00_runtime.sql",
    ]],
    [[...surfaces, "@bthwani/wlt", "wlt-backend"], [
      "services/wlt/database/schema/00_ledger.sql",
      "services/wlt/database/schema/20_permissions.sql",
      "services/wlt/database/sandbox/20_test_reversal.sql",
    ]],
  ];
  for (const [consumers, files] of groups) {
    for (const file of files) {
      assert.ok(existsSync(resolve(root, file)), "Missing canonical owner input: " + file);
      assert.deepEqual(affected(file), [...consumers].sort(), file);
    }
  }
});

test("changes to a runtime owner reach downstream Go consumer tests", () => {
  assert.deepEqual(affected("services/dsh/backend/internal/identityaccess/http.go").filter(name => goProjects.includes(name)), goProjects);
  for (const file of [
    "services/wlt/backend/internal/wallet/dsh_standing.go",
    "services/wlt/backend/internal/wallet/owner_transport.go",
  ]) {
    assert.ok(existsSync(resolve(root, file)), "Missing canonical owner source: " + file);
    assert.deepEqual(affected(file).filter(name => goProjects.includes(name)), ["wlt-backend"]);
  }
});

test("shared verification harnesses reach exactly the suites that execute them", () => {
  expectAffected([
    ["tools/dev/check-go.mjs", goProjects],
    ...["run-coverage.mjs", "source-test-discovery.mjs", "source-snapshot.mjs", "ts-resolver.mjs"].map(name => ["tools/dev/" + name, nodeProjects]),
    ["tools/security/verify-secrets.mjs", nodeProjects],
  ]);
});

test("registered dependency patch bytes reach every Node toolchain consumer", () => {
  const workspace = YAML.parse(readFileSync(resolve(root, "pnpm-workspace.yaml"), "utf8"));
  const files = [...new Set(Object.values(workspace.patchedDependencies ?? {}))].sort();
  for (const file of files) assert.ok(existsSync(resolve(root, file)), file);
  const targets = ["typecheck", "test", "theme:check", "check:config"];
  const expected = [
    ...manifests.flatMap(pkg => targets.filter(target => Object.hasOwn(pkg.scripts, target))
      .map(target => pkg.name + ":" + target)),
  ].sort();
  for (const file of [...files, "patches/deleted-dependency.patch"]) {
    assert.deepEqual(affectedTasks(file, targets), expected, file);
  }
});

test("Nx explicit workspace inputs resolve to current source", () => {
  const configuration = JSON.parse(readFileSync(resolve(root, "nx.json"), "utf8"));
  const inputSets = [
    ...Object.values(configuration.namedInputs),
    ...Object.values(configuration.targetDefaults).map(target => target.inputs ?? []),
  ];
  for (const inputs of inputSets) {
    for (const input of inputs) {
      if (typeof input !== "string" || !input.startsWith("{workspaceRoot}/")) continue;
      const path = input.slice("{workspaceRoot}/".length);
      if (/[*?{}[\]]/u.test(path)) continue;
      assert.ok(existsSync(resolve(root, path)), "Missing explicit Nx workspace input: " + path);
    }
  }
});

test("native Metro configuration changes reach their actual Expo surface, not a retired helper", () => {
  expectAffected([
    ...mobile.map(name => ["apps/" + name.slice("@bthwani/".length) + "/metro.config.cjs", [name]]),
    ["tools/mobile/create-bthwani-metro-config.cjs", []],
  ], "check:config");
});

test("shared mobile configuration inputs reach all native Expo config checks", () => {
  assert.deepEqual(projects("check:config"), mobile);
  expectAffected([
    "governance/platform.md",
    "tools/mobile/verify-app-identity.mjs",
    "tools/mobile/define-bthwani-expo-app.cjs",
    "tools/security/verify-secrets.mjs",
    "packages/design-system/theme.css",
    "apps/control-panel/package.json",
  ].map(file => [file, mobile]), "check:config");
});

test("shared HTTP JSON source selects the complete owner and application consumer chain", () => {
  // The shared deadline now has two additional direct package consumers.
  // Keep the expectation independent of Nx's affected output, including the
  // owner Go checks and excluding the unrelated design-system test target.
  const sharedConsumers = ["@bthwani/device-readiness", "@bthwani/tamagui-config"];
  expectAffected([["packages/http-json/src/index.ts", [
    ...surfaces, ...sharedConsumers, "@bthwani/dsh", "@bthwani/http-json", "@bthwani/identity", "@bthwani/wlt", ...goProjects,
  ]]]);
});

test("merchant-local feature change does not select unrelated owner or app tests", () => {
  expectAffected([["apps/merchant/app/products/quick-prices.tsx", ["@bthwani/merchant"]]]);
});

test("all Go owners expose native build and one verification target", () => {
  assert.deepEqual(projects("build").filter(name => goProjects.includes(name)), goProjects);
  assert.deepEqual(projects("vet").filter(name => goProjects.includes(name)), []);
  for (const owner of ["identity", "dsh", "wlt"]) {
    assert.deepEqual(
      affected("services/" + owner + "/backend/go.mod", "build").filter(name => goProjects.includes(name)),
      [owner + "-backend"],
    );
  }
});

test("design verification follows all direct renderer and manifest consumers", () => {
  const consumers = [
    "apps/control-panel/app/layout.tsx",
    "apps/control-panel/src/providers/operator-appearance-provider.tsx",
    "apps/control-panel/src/providers/operator-theme.ts",
    "packages/tamagui-config/src/index.ts",
    "packages/tamagui-config/src/appearance.tsx",
    "packages/tamagui-config/src/animations.ts",
    "packages/tamagui-config/src/animations.native.ts",
    "apps/customer/package.json",
    "apps/merchant/package.json",
    "apps/captain/package.json",
  ];
  for (const file of consumers) assert.ok(affected(file).includes(design), file);
  assert.ok(!affected("apps/merchant/app/products/quick-prices.tsx").includes(design));
  expectAffected([
    ["apps/control-panel/src/providers/operator-appearance-provider.tsx", []],
    ["tools/dev/ts-resolver.mjs", [design]],
  ], "theme:check");
});
