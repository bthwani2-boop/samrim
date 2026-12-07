// Authored test discovery is independent of Graphify exclusions.
// This owner routes actual test files; no fixed general source-test list.
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { samePath } from "../security/verify-secrets.mjs";

const roots = ["apps", "services", "packages", "tests", "tools", "infra"];
const generated = new Set([
  "node_modules", ".git", ".nx", ".expo", ".next", ".next-dev",
  "coverage", "dist", "build", "graphify-out", ".cache", ".tmp", ".artifacts",
]);
const testSourceExtension = /\.(?:[cm]?[jt]s|[jt]sx)$/i;

// Node 24's default discovery also admits test-name variants and every
// JS/TS file under a singular test/ directory. Detect these at both the
// filesystem and admitted-source boundaries; only .test.mjs is executable
// in this workspace. Other candidates must be reconciled, not omitted.
export function isTestCandidate(file) {
  const stem = file.replace(testSourceExtension, "");
  if (stem === file) return false;
  const name = stem.slice(stem.lastIndexOf("/") + 1);
  return /(?:[._-]test|\.spec)$/i.test(name) ||
    /^test(?:-.*)?$/i.test(name) || /(?:^|\/)test\//i.test(file);
}
const operatorRuntimeRoot = "tests/operator-runtime/";
const localDeveloperTests = new Set(["tools/dev/graphify-local.test.mjs"]);

// The local Windows suite executes the Customer Cart owner transport, Git/source
// identity, native Web document, transport and environment isolation and secret-admission suites.
// Every owner is mandatory; local developer Graphify never enters CI.
const windowsPlatformOwners = [
  "apps/customer/src/features/cart/cart-transport.test.mjs",
  "tools/dev/git-hooks.test.mjs",
  "tools/dev/live-development.test.mjs",
  "tools/dev/operator-ssr-document.test.mjs",
  "tools/dev/source-snapshot.test.mjs",
  "tools/dev/web-document.test.mjs",
  "tools/dev/web-http.test.mjs",
  "tools/dev/web-smoke-environment.test.mjs",
  "tools/mobile/expo-spa-document.test.mjs",
  "tools/mobile/verify-expo-web-http.test.mjs",
  "tools/security/verify-secrets.test.mjs",
];

function relativeSource(root, file) {
  const name = relative(root, file);
  if (isAbsolute(name) || name === ".." || name.startsWith(".." + sep)) {
    throw new Error("SOURCE_SCOPE_OUTSIDE_CHECKOUT");
  }
  return name.replaceAll("\\", "/");
}

function discover(checkout, folders) {
  const root = resolve(checkout);
  const scopes = folders.map(folder => relativeSource(root, resolve(folder)));
  const rootStat = lstatSync(root);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new Error("UNSCANNED_SOURCE_ENTRY .");
  const physicalRoot = realpathSync.native(root);
  if (!samePath(physicalRoot, root)) throw new Error("UNSCANNED_SOURCE_LINK .");
  const files = new Set();

  function inspect(file, optional = false) {
    const name = relativeSource(root, file);
    const stat = lstatSync(file, { throwIfNoEntry: !optional });
    if (!stat) return null;
    if (stat.isSymbolicLink() || !samePath(join(physicalRoot, name), realpathSync.native(file))) {
      throw new Error("UNSCANNED_SOURCE_LINK " + (name || "."));
    }
    return stat;
  }

  function directory(file, optional = false) {
    const stat = inspect(file, optional);
    if (!stat) return false;
    if (!stat.isDirectory()) throw new Error("UNSCANNED_SOURCE_ENTRY " + (relativeSource(root, file) || "."));
    return true;
  }

  function walk(folder) {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const file = join(folder, entry.name);
      const name = relativeSource(root, file);
      if (generated.has(entry.name) && (entry.isDirectory() || entry.isSymbolicLink())) continue;
      if (entry.isSymbolicLink()) throw new Error("UNSCANNED_SOURCE_LINK " + name);
      if (entry.isDirectory()) {
        directory(file);
        walk(file);
        continue;
      }
      if (!isTestCandidate(name)) continue;
      if (!entry.name.endsWith(".test.mjs")) {
        throw new Error("UNSUPPORTED_SOURCE_TEST_FORMAT " + name);
      }
      if (!inspect(file).isFile()) throw new Error("UNSCANNED_SOURCE_ENTRY " + name);
      files.add(name);
    }
  }

  for (const scope of scopes) {
    let folder = root;
    let present = true;
    for (const part of scope.split("/").filter(Boolean)) {
      folder = join(folder, part);
      if (!directory(folder, true)) { present = false; break; }
    }
    if (present) walk(folder);
  }
  // Keep discovery order independent of the machine's locale.
  return [...files].sort((left, right) => left < right ? -1 : left > right ? 1 : 0);
}

function partitionTests(files) {
  const suites = { source: [], operatorRuntime: [], localDeveloper: [] };
  for (const file of files) {
    if (localDeveloperTests.has(file)) suites.localDeveloper.push(file);
    else if (file.startsWith(operatorRuntimeRoot)) suites.operatorRuntime.push(file);
    else suites.source.push(file);
  }
  return suites;
}

export function discoverNodeSourceTests(root, folder, suites) {
  const scope = relativeSource(resolve(root), resolve(folder));
  return (suites ?? discoverWorkspaceTestSuites(root)).source
    .filter(file => !scope || file.startsWith(scope + "/"));
}

// The same physical inventory feeds every execution mode. When supplied by
// the source owner, its admitted Git census must agree in both directions.
export function discoverWorkspaceTestSuites(root, admittedFiles) {
  const files = discover(root, roots.map(area => join(resolve(root), area)));
  if (admittedFiles !== undefined) {
    const admitted = new Set(admittedFiles.filter(isTestCandidate));
    const discovered = new Set(files);
    for (const file of files) {
      if (!admitted.has(file)) throw new Error("TEST_SOURCE_NOT_ADMITTED " + file);
    }
    for (const file of admitted) {
      if (!discovered.has(file)) throw new Error("SOURCE_TEST_NOT_DISCOVERED " + file);
    }
  }
  return partitionTests(files);
}

export function discoverWindowsPlatformTests(root, suites) {
  const source = new Set((suites ?? discoverWorkspaceTestSuites(root)).source);
  for (const file of windowsPlatformOwners) {
    if (!source.has(file)) throw new Error("WINDOWS_PLATFORM_TEST_MISSING " + file);
  }
  return [...windowsPlatformOwners];
}
