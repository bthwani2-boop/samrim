import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));
const require = createRequire(import.meta.url);
const manifest = require.resolve("nx/package.json");
const nx = resolve(dirname(manifest), require(manifest).bin.nx);
const env = { ...process.env, NX_DAEMON: "false", NX_NO_CLOUD: "true", NX_SKIP_NX_CACHE: "true", NX_CACHE_PROJECT_GRAPH: "false" };
delete env.NX_LEGACY_AFFECTED;

const goProjects = ["dsh-backend", "identity-backend", "wlt-backend"];
const design = "@bthwani/design-system";
const harnessScript = "node ../../tools/dev/run-coverage.mjs --project";

// Git identifies authored project manifests independently of the Nx graph
// being tested. Native workspace admission separately checks pnpm membership.
const packageFiles = spawnSync("git", ["ls-files", "-z", "--", "apps/*/package.json", "packages/*/package.json", "services/*/package.json"], {
  cwd: root, encoding: "utf8", shell: false, windowsHide: true, timeout: 30_000,
});
assert.ifError(packageFiles.error);
assert.equal(packageFiles.status, 0, packageFiles.stderr);
const manifests = packageFiles.stdout.split("\0").filter(file => /^(apps|packages|services)\/[^/]+\/package\.json$/u.test(file))
  .map(file => ({ file, ...JSON.parse(readFileSync(resolve(root, file), "utf8")) }));
assert.ok(manifests.length > 0);
assert.equal(new Set(manifests.map(pkg => pkg.name)).size, manifests.length);
for (const pkg of manifests) {
  assert.equal(pkg.name, "@bthwani/" + pkg.file.split("/")[1], pkg.file);
  assert.equal(pkg.scripts?.test, pkg.name === design ? "pnpm run theme:check && pnpm run theme:verify" : harnessScript, pkg.file);
}
const nodeProjects = manifests.filter(pkg => pkg.scripts.test === harnessScript).map(pkg => pkg.name).sort();

function projects(...args) {
  const result = spawnSync(process.execPath, [nx, "show", "projects", ...args, "--json"], {
    cwd: root,
    env,
    encoding: "utf8",
    shell: false,
    windowsHide: true,
    timeout: 60_000,
    maxBuffer: 1024 * 1024,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const names = JSON.parse(result.stdout);
  assert.ok(Array.isArray(names) && names.every(name => typeof name === "string"));
  assert.equal(new Set(names).size, names.length);
  return names.sort();
}

function affected(file, target = "test") {
  return projects("--affected", `--with-target=${target}`, `--files=${file}`);
}

test("native test targets retain all admitted owner and surface suites", () => {
  assert.deepEqual(projects("--with-target=test"), [...goProjects, ...manifests.map(pkg => pkg.name)].sort());
});

test("owner contract, schema and serving ACL changes reach their complete native test consumer chain", () => {
  // Identity is consumed by all four surfaces, DSH and WLT. DSH also
  // supplies Identity's Captain standing and WLT's current Store authority.
  // WLT has no Captain consumer; do not invent one to broaden selection.
  const commonSurfaces = ["@bthwani/control-panel", "@bthwani/customer", "@bthwani/merchant"];
  const dshConsumers = [...commonSurfaces, "@bthwani/captain", "@bthwani/dsh", "@bthwani/wlt", ...goProjects].sort();
  const identityConsumers = [...dshConsumers, "@bthwani/identity"].sort();
  const wltConsumers = [...commonSurfaces, "@bthwani/wlt", "wlt-backend"].sort();
  const cases = [
    ["services/identity/contracts/openapi/paths/session.yaml", identityConsumers],
    ["services/identity/database/schema/20_sessions.sql", identityConsumers],
    ["services/identity/database/access/00_runtime.sql", identityConsumers],
    ["services/dsh/contracts/openapi/paths/stores.yaml", dshConsumers],
    ["services/dsh/contracts/openapi/paths/captain-standing.yaml", dshConsumers],
    ["services/dsh/database/schema/50_captains.sql", dshConsumers],
    ["services/dsh/database/schema/00_marketplace.sql", dshConsumers],
    ["services/dsh/database/access/00_runtime.sql", dshConsumers],
    ["services/wlt/database/schema/00_ledger.sql", wltConsumers],
    ["services/wlt/database/schema/20_permissions.sql", wltConsumers],
    ["services/wlt/database/sandbox/20_test_reversal.sql", wltConsumers],
  ];
  for (const [file, expected] of cases) {
    assert.ok(existsSync(resolve(root, file)), "Missing canonical owner input: " + file);
    assert.deepEqual(affected(file), expected, file);
  }
});

test("changes to a runtime owner reach downstream Go consumer tests", () => {
  assert.deepEqual(affected("services/dsh/backend/internal/identityaccess/http.go").filter(name => goProjects.includes(name)), goProjects);
  assert.deepEqual(affected("services/wlt/backend/internal/wallet/merchant_agreement.go").filter(name => goProjects.includes(name)), ["wlt-backend"]);
});

test("shared verification harnesses reach exactly the suites that execute them", () => {
  assert.deepEqual(affected("tools/dev/check-go.mjs"), goProjects);
  for (const file of [
    "tools/dev/run-coverage.mjs",
    "tools/dev/source-test-discovery.mjs",
    "tools/dev/source-snapshot.mjs",
    "tools/security/verify-secrets.mjs",
  ]) {
    assert.deepEqual(affected(file), nodeProjects, file);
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
      assert.ok(existsSync(resolve(root, path)), `Missing explicit Nx workspace input: ${path}`);
    }
  }
});

test("native Metro configuration changes reach their actual Expo surface, not a retired helper", () => {
  for (const app of ["captain", "customer", "merchant"]) {
    assert.deepEqual(affected(`apps/${app}/metro.config.cjs`, "check:config"), [`@bthwani/${app}`]);
  }
  assert.deepEqual(affected("tools/mobile/create-bthwani-metro-config.cjs", "check:config"), []);
});
test("shared mobile configuration inputs reach all native Expo config checks", () => {
  const mobile = ["@bthwani/captain", "@bthwani/customer", "@bthwani/merchant"];
  assert.deepEqual(projects("--with-target=check:config"), mobile);
  for (const file of [
    "governance/platform.md",
    "tools/mobile/verify-app-identity.mjs",
    "tools/mobile/define-bthwani-expo-app.cjs",
    "tools/security/verify-secrets.mjs",
    "packages/design-system/theme.css",
    "apps/control-panel/package.json",
  ]) {
    assert.deepEqual(affected(file, "check:config"), mobile, file);
  }
});

test("shared HTTP JSON source selects the complete owner and application consumer chain", () => {
  // The package is shared by Identity, DSH and WLT SDKs as well as the
  // browser consumers. Captain reaches it transitively through its SDKs.
  // Native owner projects explicitly depend on their respective SDKs.
  assert.deepEqual(affected("packages/http-json/src/index.ts"), [
    "@bthwani/captain", "@bthwani/control-panel", "@bthwani/customer",
    "@bthwani/dsh", "@bthwani/http-json", "@bthwani/identity",
    "@bthwani/merchant", "@bthwani/wlt", ...goProjects,
  ].sort());
});

test("merchant-local feature change does not select unrelated owner or app tests", () => {
  assert.deepEqual(affected("apps/merchant/app/products/quick-prices.tsx"), ["@bthwani/merchant"]);
});

test("all Go owners expose native build and one verification target", () => {
  assert.deepEqual(projects("--with-target=build").filter(name => goProjects.includes(name)), goProjects);
  assert.deepEqual(projects("--with-target=vet").filter(name => goProjects.includes(name)), []);
  for (const owner of ["identity", "dsh", "wlt"]) {
    assert.deepEqual(
      affected(`services/${owner}/backend/go.mod`, "build").filter(name => goProjects.includes(name)),
      [`${owner}-backend`],
    );
  }
});

test("design verification follows all direct renderer and manifest consumers", () => {
  const design = "@bthwani/design-system";
  for (const file of [
    "apps/control-panel/app/layout.tsx",
    "apps/control-panel/app/providers.tsx",
    "packages/tamagui-config/src/index.ts",
    "packages/tamagui-config/src/appearance.tsx",
    "packages/tamagui-config/src/animations.ts",
    "packages/tamagui-config/src/animations.native.ts",
    "apps/customer/package.json",
    "apps/merchant/package.json",
    "apps/captain/package.json",
  ]) {
    assert.ok(affected(file).includes(design), file);
    assert.deepEqual(affected(file, "theme:verify"), [design], file);
  }
  assert.deepEqual(affected("apps/merchant/app/products/quick-prices.tsx", "theme:verify"), []);
  assert.deepEqual(affected("apps/control-panel/app/providers.tsx", "theme:check"), []);
});
