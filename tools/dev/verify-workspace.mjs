#!/usr/bin/env node
// Pre-install workspace admission. pnpm owns its configuration, membership
// and frozen lock; Git owns ignore semantics. No alternate dependency parser.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { openRepositoryReader, readVerifiedFile, samePath } from "../security/verify-secrets.mjs";
import { resolvePinnedGo, sourceEnvironment } from "./check-go.mjs";

const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const owners = ["identity", "dsh", "wlt"];
const apps = ["customer", "merchant", "captain", "control-panel"];
const packages = ["design-system", "expo-experience"];
const decoder = new TextDecoder("utf-8", { fatal: true });
const stable = /^\d+\.\d+\.\d+$/;
const namedDomain = name => /^[a-z][a-z0-9]*$/.test(name) && !["misc", "legacy", "partners"].includes(name);

function requireDirectory(path) {
  const stat = lstatSync(path);
  assert.ok(stat.isDirectory() && !stat.isSymbolicLink() && samePath(realpathSync(path), resolve(path)),
    "Required real directory: " + path);
}

function sourceReader(base) {
  const observed = new Map();
  function read(name) {
    const bytes = readVerifiedFile(join(base, name), 64 * 1024 * 1024).bytes;
    if (observed.has(name)) assert.ok(bytes.equals(observed.get(name)), "Source changed: " + name);
    else observed.set(name, bytes);
    return decoder.decode(bytes);
  }
  return {
    read,
    json: name => JSON.parse(read(name)),
    verify() { for (const name of observed.keys()) read(name); },
  };
}

// The only project-specific service placement admission. Inspect actual
// directories, including untracked authored paths; never follow a link.
export function verifyServicePlacement(base) {
  const serviceRoot = join(base, "services");
  requireDirectory(serviceRoot);
  assert.deepEqual(new Set(readdirSync(serviceRoot)), new Set(owners), "Service owner inventory");
  const issues = [];
  function walk(owner, folder, parent = []) {
    for (const entry of readdirSync(folder)) {
      const full = join(folder, entry);
      const stat = lstatSync(full);
      const parts = [...parent, entry];
      const [area, section, domain, file] = parts;
      const report = reason => issues.push("services/" + owner + "/" + parts.join("/") + ": " + reason);
      if (parts.length === 1 && ["node_modules", "dist", "build", "coverage"].includes(entry) &&
          (stat.isDirectory() || (entry === "node_modules" && stat.isSymbolicLink()))) continue;
      if (stat.isSymbolicLink() || entry === ".git" || entry === "node_modules") {
        report("redirected or nested repository/dependency source");
      } else if (area === "database" && section === "migrations") {
        report("SQL-01 baseline-first; migration epoch not admitted");
      } else if (stat.isDirectory()) {
        if (area === "backend" && section === "internal" && parts.length >= 3 && !namedDomain(domain))
          report("Go internal package requires a named owner domain");
        if (area === "contracts" && section === "openapi" && domain === "path") report("OpenAPI paths/ required");
        walk(owner, full, parts);
      } else if (stat.isFile()) {
        // Classify every supported source family at its owning service boundary.
        // Native generators and compilers still own language/contract semantics.
        switch (extname(entry).toLowerCase()) {
          case ".go":
            if (!(area === "backend" &&
              ((section === "cmd" && domain === owner && parts.length === 4) ||
               (section === "internal" && parts.length >= 4 && parts.slice(2, -1).every(namedDomain)))))
              report("Go source outside owner command/domain");
            break;
          case ".sql":
            if (!(area === "database" && parts.length === 3 &&
              (section === "schema" ||
                ((owner === "identity" || owner === "dsh") && section === "access" && domain === "00_runtime.sql") ||
                (owner === "wlt" && section === "sandbox")) &&
              /^\d{2}_[a-z][a-z0-9]*(?:_[a-z0-9]+)*\.sql$/.test(domain)))
              report("SQL outside numbered owner baseline, dedicated serving access or WLT sandbox");
            break;
          case ".yaml":
          case ".yml":
            if (!(area === "contracts" && section === "openapi" &&
              ((parts.length === 3 && domain === owner + ".openapi.yaml") ||
               (parts.length === 4 && domain === "paths" && /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*\.yaml$/.test(file)))))
              report("OpenAPI outside owner entrypoint/flat domain fragments");
            break;
          case ".ts":
          case ".tsx":
          case ".mts":
          case ".cts":
          case ".js":
          case ".jsx":
          case ".mjs":
          case ".cjs":
            if (area !== "clients" || parts.length < 2) report("Client source outside owner clients");
            break;
        }
      } else report("source must be a regular file or directory");
    }
  }
  for (const owner of owners) {
    const folder = join(serviceRoot, owner);
    requireDirectory(folder);
    walk(owner, folder);
  }
  assert.deepEqual(issues, [], "Service placement violations");
}

export function verifyGitIgnore(base, source = sourceReader(base)) {
  const git = openRepositoryReader(base);
  const inventory = git("ls-files", "--cached", "-z");
  const rules = new Set(decoder.decode(inventory).split("\0")
    .filter(name => name === ".gitignore" || name.endsWith("/.gitignore")));
  assert.ok(rules.has(".gitignore"), "Root Git ignore must be tracked");
  for (const rule of rules) source.read(rule);
  assert.equal(git("ls-files", "--cached", "--ignored", "--exclude-standard", "-z").length, 0,
    "Ignored tracked source");
  const excluded = [
    "node_modules/fixture.js", "apps/customer/node_modules/fixture.js",
    "apps/control-panel/dist/fixture.js", "apps/merchant/.tmp/export/fixture.js",
    "coverage/lcov.info", "graphify-out/graph.json", ".bthwani-local/fixture.json",
    ".specify/feature.json", ".specify/workflows/runs/fixture.json",
    ".env", "infra/.env", "apps/customer/.env.local", "services/dsh/.env.test",
    "secrets.local.json", "infra/secrets.local.json", "infra/fixture.local.secret.json",
    "apps/customer/credentials.json", "apps/merchant/google-services.json",
    "apps/captain/GoogleService-Info.plist", "apps/customer/fixture.jks",
    "apps/customer/fixture.keystore", "infra/fixture.p12", "infra/fixture.p8",
    "infra/fixture.pem", "infra/fixture.key",
  ];
  const included = [
    ".env.example", "infra/.env.example", "package.json", "pnpm-lock.yaml",
    "pnpm-workspace.yaml", ".github/workflows/ci.yml", "governance/engineering.md", ".graphifyignore",
    ...apps.flatMap(app => ["apps/" + app + "/src/fixture.ts", "apps/" + app + "/tests/fixture.test.mjs"]),
    "packages/design-system/src/fixture.ts", "services/dsh/backend/internal/discovery/fixture.go",
    "services/identity/database/schema/00_fixture.sql", "services/wlt/contracts/openapi/paths/fixture.yaml",
    "tools/dev/fixture.test.mjs", "tests/infra/fixture.test.mjs",
  ];
  const probes = new Map([...excluded.map(name => [name, true]), ...included.map(name => [name, false])]);
  const rows = decoder.decode(git("check-ignore", "--verbose", "--non-matching", "--no-index", "--", ...probes.keys()))
    .trimEnd().split(/\r?\n/);
  for (const line of rows) {
    const match = /^([^:\t]*):([0-9]*):([^\t]*)\t([^\t]+)$/.exec(line);
    assert.ok(match && probes.has(match[4]), "Unexpected native Git ignore record");
    const [, origin, number, pattern, name] = match;
    if (origin || number || pattern)
      assert.ok(rules.has(origin) && /^[1-9][0-9]*$/.test(number) && pattern, "Unowned Git ignore rule: " + name);
    assert.equal(Boolean(pattern) && !pattern.startsWith("!"), probes.get(name), "Unexpected Git visibility: " + name);
    probes.delete(name);
  }
  assert.equal(probes.size, 0, "Incomplete native Git ignore inventory");
  source.verify();
  assert.ok(inventory.equals(git("ls-files", "--cached", "-z")), "Index changed during workspace admission");
  git.assertCheckout();
}

function nativePnpm(base, pin, args) {
  const bin = dirname(process.execPath);
  const corepack = process.platform === "win32" ? join(bin, "node_modules", "corepack", "dist", "corepack.js") : join(bin, "corepack");
  try {
    return execFileSync(process.execPath, [corepack, "pnpm@" + pin, ...args], {
      cwd: base, encoding: "utf8", timeout: 120000, maxBuffer: 8 * 1024 * 1024, windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    throw new Error("Pinned pnpm failed: " + args.join(" "));
  }
}

// Pre-install policy admission, not a TypeScript resolver. Keep the single
// inherited compiler configuration and native package exports authoritative.
// A project may select its own source roots, not another owner's inputs.
function verifyCompilerConfiguration(config, name, shared = false) {
  const reject = field => "Compiler configuration " + name + ": " + field;
  assert.ok(config && typeof config === "object" && !Array.isArray(config), reject("object required"));
  assert.ok(shared ? !Object.hasOwn(config, "extends") : config.extends === "../../tsconfig.base.json", reject("extends must select the canonical base"));
  const options = config.compilerOptions;
  assert.ok(options && typeof options === "object" && !Array.isArray(options), reject("compilerOptions required"));
  for (const field of ["paths", "baseUrl", "rootDirs", "typeRoots", "moduleSuffixes"]) {
    assert.ok(!Object.hasOwn(options, field), reject(field + " creates alternate resolution"));
  }
  for (const [field, value] of [["moduleResolution", "Bundler"], ["module", "ESNext"], ["resolvePackageJsonExports", true]]) {
    if (Object.hasOwn(options, field) || (shared && field !== "resolvePackageJsonExports")) {
      assert.equal(options[field], value, reject(field + " must preserve native package exports"));
    }
  }
  function localPath(value) {
    if (typeof value !== "string") return false;
    const path = value.replace(/^\.\//, "");
    return /^[a-zA-Z0-9_.*?/-]+$/.test(path) &&
      path.split("/").every(part => part && !part.endsWith("."));
  }
  for (const field of ["files", "include", "exclude"]) {
    if (Object.hasOwn(config, field)) assert.ok(!shared && Array.isArray(config[field]) && config[field].every(localPath), reject(field + " must stay within the project"));
  }
  // This workspace builds projects directly via their own configuration.
  // References to additional compilation projects are not an admitted input.
  assert.ok(!Object.hasOwn(config, "references"), reject("references create additional compilation projects"));
}

export function verifyWorkspace(base = root, { strict = false } = {}) {
  base = resolve(base);
  const source = sourceReader(base);
  const node = source.read(".node-version").trim();
  const go = source.read(".go-version").trim();
  assert.ok(stable.test(node) && stable.test(go), "Exact runtime pins required");
  assert.equal(process.version, "v" + node, "Active Node pin mismatch");
  const manifest = source.json("package.json");
  assert.equal(manifest.private, true);
  assert.equal(manifest.type, "module");
  const pnpm = /^pnpm@(\d+\.\d+\.\d+)$/.exec(manifest.packageManager ?? "")?.[1];
  assert.ok(pnpm, "Exact pnpm pin required");
  assert.equal(manifest.engines.pnpm, pnpm);
  assert.equal(manifest.engines.node, ">=24.17.0 <25");
  // Root tooling needs the TypeScript 6 JavaScript compiler API; actual
  // workspace projects own their exact native compiler declarations.
  assert.match(manifest.devDependencies.typescript, /^npm:@typescript\/typescript6@6\.\d+\.\d+$/, "Root compiler API boundary");
  for (const [name, version] of Object.entries(manifest.devDependencies))
    assert.ok(name === "typescript" || stable.test(version), "Unpinned root tool: " + name);
  assert.ok(!Object.hasOwn(manifest.scripts, "dev"), "Root development launcher is not admitted");
  assert.equal(manifest.scripts["knip:report"], "knip --no-progress", "Full native Knip inventory required");
  assert.ok(!manifest.dependencies?.nx, "Nx is a development tool");
  for (const name of ["knip.jsonc", ".editorconfig", ".gitattributes", "tools/mobile/define-bthwani-expo-app.cjs",
    "docs/README.md", "pnpm-workspace.yaml", "pnpm-lock.yaml"]) source.read(name);
  for (const name of [".nvmrc", "docs/journeys", "docs/reference/README.md", "contracts", "go.work",
    "apps/app-client", "apps/app-partner", "apps/app-captain", "tools/mobile/create-bthwani-metro-config.cjs"])
    assert.ok(!lstatSync(join(base, name), { throwIfNoEntry: false }), "Retired path: " + name);
  const ts = source.json("tsconfig.base.json");
  verifyCompilerConfiguration(ts, "tsconfig.base.json", true);
  assert.ok(ts.compilerOptions.strict === true && ts.compilerOptions.noEmit === true, "Strict TypeScript source required");
  const biome = source.json("biome.json");
  assert.ok(biome.linter.enabled === true && biome.formatter.enabled === false, "Biome policy mismatch");
  const nx = source.json("nx.json");
  assert.equal(nx.defaultBase, "main");
  for (const target of ["typecheck", "theme:check"])
    assert.ok(nx.targetDefaults[target].cache === true && nx.targetDefaults[target].inputs.includes("nodeToolchain"), "Nx target input: " + target);
  for (const input of ["pnpm-lock.yaml", "pnpm-workspace.yaml", "tsconfig.base.json", ".node-version"])
    assert.ok(nx.namedInputs.nodeToolchain.includes("{workspaceRoot}/" + input), "Nx input: " + input);
  assert.equal(nx.analytics, false, "Nx usage telemetry must be disabled");
  assert.equal(nx.neverConnectToCloud, true, "Nx Cloud connection must be disabled");
  for (const key of ["nxCloudId", "nxCloudAccessToken", "nxCloudUrl", "nxCloudEncryptionKey", "tasksRunnerOptions"])
    assert.ok(!Object.hasOwn(nx, key), "Unexpected Nx cloud or custom runner configuration: " + key);

  verifyServicePlacement(base);
  const expected = new Map([["", manifest.name]]);
  const compilerPins = new Set();
  for (const [scope, required] of [["apps", apps], ["services", owners], ["packages", packages]]) {
    requireDirectory(join(base, scope));
    for (const name of required) requireDirectory(join(base, scope, name));
    for (const entry of readdirSync(join(base, scope), { withFileTypes: true })) {
      assert.ok(entry.isDirectory() && !entry.isSymbolicLink(), "Non-directory workspace entry: " + scope + "/" + entry.name);
      const project = scope + "/" + entry.name;
      requireDirectory(join(base, project));
      const pkg = source.json(project + "/package.json");
      assert.equal(pkg.private, true);
      assert.equal(pkg.name, "@bthwani/" + entry.name);
      assert.match(pkg.devDependencies.typescript, /^7\.\d+\.\d+$/, "Native compiler pin: " + project);
      compilerPins.add(pkg.devDependencies.typescript);
      verifyCompilerConfiguration(source.json(project + "/tsconfig.json"), project + "/tsconfig.json");
      expected.set(project, pkg.name);
    }
    if (scope !== "packages")
      assert.deepEqual(new Set(readdirSync(join(base, scope))), new Set(required), "Actor/service inventory");
  }
  assert.equal(compilerPins.size, 1, "Native compiler pins differ");
  for (const owner of owners) {
    const project = "services/" + owner;
    const pkg = source.json(project + "/package.json");
    assert.equal(pkg.type, "module");
    assert.equal(pkg.types, "./clients/index.ts");
    assert.equal(pkg.scripts.typecheck, "tsc --noEmit -p tsconfig.json");
    const cfg = source.json(project + "/tsconfig.json");
    assert.equal(cfg.extends, "../../tsconfig.base.json");
    assert.equal(cfg.compilerOptions.noEmit, true);
    for (const glob of ["clients/**/*.ts", "clients/**/*.tsx"]) assert.ok(cfg.include.includes(glob), "Client source omitted");
    for (const file of ["README.md", "clients/index.ts", "clients/README.md",
      "contracts/openapi/" + owner + ".openapi.yaml"]) source.read(project + "/" + file);
    assert.match(source.read(project + "/backend/go.mod"), new RegExp("^go " + RegExp.escape(go) + "$", "m"), "Owner Go pin");
  }
  verifyGitIgnore(base, source);
  assert.equal(nativePnpm(base, pnpm, ["--version"]).trim(), pnpm, "Active pnpm pin mismatch");
  const config = JSON.parse(nativePnpm(base, pnpm, ["config", "list", "--json"]));
  for (const [key, value] of Object.entries({autoInstallPeers: false, engineStrict: true, frozenLockfile: true,
    minimumReleaseAge: 1440, minimumReleaseAgeStrict: true,
    nodeLinker: "isolated", saveExact: true, sharedWorkspaceLockfile: true, strictPeerDependencies: true}))
    assert.equal(config[key], value, "Effective pnpm setting: " + key);
  assert.deepEqual(config.minimumReleaseAgeExclude ?? [], [], "Unapproved pnpm release-age exclusions");
  for (const key of ["nxCloudId", "nxCloudAccessToken", "nxCloudUrl"])
    assert.ok(!Object.hasOwn(config, key), "Nx settings do not belong to pnpm");
  const rows = JSON.parse(nativePnpm(base, pnpm, ["list", "-r", "--depth", "0", "--lockfile-only", "--json"]));
  const actual = new Map();
  for (const row of rows) {
    const rel = relative(base, row.path).replaceAll("\\", "/");
    assert.ok(expected.has(rel) && samePath(realpathSync(row.path), resolve(base, rel)) && !actual.has(rel), "Unexpected native workspace");
    actual.set(rel, row.name);
  }
  assert.deepEqual(actual, expected, "Native pnpm membership");
  // A frozen lock may admit sparse workspaces. Every native local edge must
  // terminate at a real admitted owner, not just a lockfile link target.
  for (const row of rows) {
    for (const group of ["dependencies", "devDependencies", "optionalDependencies"]) {
      for (const [name, dependency] of Object.entries(row[group] ?? {})) {
        const linked = dependency.version.startsWith("link:");
        if (!linked && !name.startsWith("@bthwani/")) continue;
        assert.ok(linked && expected.get(relative(base, dependency.path).replaceAll("\\", "/")) === name && dependency.from === name,
          "Missing or mismatched native workspace dependency: " + row.name + " -> " + name);
      }
    }
  }
  requireDirectory(join(base, "patches"));
  const patches = new Set();
  for (const file of Object.values(config.patchedDependencies ?? {})) {
    const name = relative(join(base, "patches"), file);
    assert.match(name, /^[^/\\:]+\.patch$/);
    assert.ok(source.read("patches/" + name).trim(), "Empty patch");
    patches.add(name);
  }
  assert.deepEqual(new Set(readdirSync(join(base, "patches"))), patches, "Native patch inventory");
  // No lock schema parser: ask the actual pinned resolver, with lifecycle scripts disabled.
  nativePnpm(base, pnpm, ["install", "--lockfile-only", "--frozen-lockfile", "--ignore-scripts"]);
  source.verify();
  if (strict) resolvePinnedGo(go, sourceEnvironment());
  return { node, pnpm, go, projects: actual.size, lock: "NATIVE_FROZEN_LOCK_ONLY", localGoVerified: strict };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const args = process.argv.slice(2);
  assert.ok(args.length === 0 || (args.length === 1 && args[0] === "--require-exact-toolchain"), "Unsupported workspace option");
  console.log("WORKSPACE_SOURCE_PASS " + JSON.stringify(verifyWorkspace(root, { strict: args.length === 1 })));
}
