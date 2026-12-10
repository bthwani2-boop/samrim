#!/usr/bin/env node
// Source ownership and placement; native package resolution and runtime proof remain separate.
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse } from "@babel/parser";
import babelTraverse from "@babel/traverse";
import tsCompiler from "typescript";
import { isTestCandidate } from "../dev/source-test-discovery.mjs";
import { openRepositoryReader, readVerifiedFile, samePath } from "../security/verify-secrets.mjs";

const apps = ["customer", "merchant", "captain", "control-panel"];
const services = ["identity", "dsh", "wlt"];
const rendererPackages = ["design-system", "expo-experience"];
const sourceExtensions = new Set([".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts"]);
const appSourceRoots = new Set(["app", "src", "tests"]);
const generated = new Set(["node_modules", ".git", ".expo", ".nx", "dist", "coverage"]);
const generatedDeclarations = new Set(apps.filter(app => app !== "control-panel").map(app => "apps/" + app + "/expo-env.d.ts"));
const generic = new Set(["common", "shared", "misc", "legacy", "new", "v2", "features", "partners"]);
const featureFile = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*(?:\.(?:native|web|ios|android|test|spec|d))*\.(?:[cm]?[jt]s|[jt]sx)$/;
const serverTiers = new Set(["auth", "clients", "transport"]);
const aliases = new Set(["partner", "partners"]);
const tiers = new Set(["screens", "components", "hooks", "queries", "mappers", "state", "tests"]);
const kebab = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const decoder = new TextDecoder("utf-8", { fatal: true });

// Executable test discovery owns native test names. Explicit fixture and
// test-support roles also belong to the test boundary, whether or not a
// particular file is itself runnable. Classify the same role for source,
// relative (including extensionless/platform) imports and public exports.
const testDirectories = new Set(["test", "tests", "__tests__", "fixtures", "__fixtures__", "test-fixtures", "test-support"]);
function testOnlyPath(path) {
  const parts = path.toLowerCase().split("/");
  const candidate = sourceExtensions.has(extname(path).toLowerCase()) ? path : path + ".ts";
  if (isTestCandidate(candidate) || parts.some(part => testDirectories.has(part))) return true;
  const name = parts.at(-1);
  return /(?:^|[.-])(?:fixture|test-support)(?:[.-]|$)/.test(name);
}

function literal(node) {
  if (node?.type === "StringLiteral") return node.value;
  if (node?.type === "TemplateLiteral" && node.expressions.length === 0) return node.quasis[0].value.cooked;
  return null;
}

// One module identity rule for literal references and manifest targets.
// Native URL loading can decode escapes, discard control characters and
// select query/fragment instances. Authored paths and package exports do
// not use those representations. Only recognized node: builtins use a scheme.
function canonicalModuleSpecifier(value) {
  return !/[\\%?#\s\p{Cc}\p{Cf}]/u.test(value) &&
    (!value.includes(":") || (value.startsWith("node:") && isBuiltin(value)));
}

const traverse = babelTraverse.default;
// Native modules that can acquire opaque executable code or another process
// authority are not application dependencies. The actual test boundary may
// invoke native child processes for isolated contract proof, but cannot load
// code through a separate evaluator. Native Node identifies builtin names.
const nativeExecutionHosts = new Set(["vm", "worker_threads", "child_process", "cluster", "repl", "inspector"]);
function nativeHostIssue(specifier, testOnly) {
  if (!isBuiltin(specifier)) return null;
  const host = specifier.replace(/^node:/, "").split("/")[0];
  if (host === "module") return "indirect module loader is not admitted";
  if (nativeExecutionHosts.has(host) && !(testOnly && host === "child_process")) return "native execution host is not admitted: " + specifier;
  return null;
}
const processModules = new Set(["node:process", "process"]);
const globals = new Set(["global", "globalThis"]);
const loaderHosts = new Set(["require", "module", "process"]);
const processData = new Set(["argv", "env", "execPath"]);
const metaData = new Set(["url", "dirname", "filename", "main"]);
// A fixture may replace a named browser property or mock a native callable,
// but it must not transfer the global namespace to an authored lookalike.
const fixtureBrowserProperties = new Set(["document", "fetch", "location", "navigator", "window"]);
const fixtureCallableProperties = new Set([
  "fetch", "setTimeout", "clearTimeout", "setInterval", "clearInterval", "setImmediate", "clearImmediate",
]);
const members = new Set(["MemberExpression", "OptionalMemberExpression"]);
const calls = new Set(["CallExpression", "OptionalCallExpression"]);
function memberName(node) {
  return node.computed ? literal(node.property) : node.property.name;
}
function identifierName(node) {
  return node.name ?? node.value;
}
function unbound(path, name) {
  return path.isIdentifier({ name }) && !path.scope.getBinding(name);
}

// Native loader authority retains lexical provenance, including nested global
// member access. A local variable with the same name is not a loader host.
function authority(path) {
  const node = path.node;
  if (path.isIdentifier()) {
    const binding = path.scope.getBinding(node.name)?.path;
    if (!binding) {
      if (globals.has(node.name)) return "global";
      if (loaderHosts.has(node.name)) return node.name;
    }
    if (processModules.has(binding?.parent?.source?.value) &&
        (binding.isImportDefaultSpecifier() || binding.isImportNamespaceSpecifier() ||
          (binding.isImportSpecifier() && identifierName(binding.node.imported) === "default"))) return "process";
  }
  if (path.isMetaProperty() && node.meta.name === "import" && node.property.name === "meta") return "import.meta";
  if (members.has(node.type) && authority(path.get("object")) === "global") {
    const name = memberName(node);
    if (globals.has(name)) return "global";
    if (loaderHosts.has(name)) return name;
  }
  return null;
}

function processReferenceAllowed(at) {
  if (at.type === "TSImportType") return true;
  if (at.type === "ImportDeclaration") return at.specifiers.every(s =>
    s.type !== "ImportSpecifier" || identifierName(s.imported) === "default" || processData.has(identifierName(s.imported)));
  if (at.type === "ExportNamedDeclaration") return at.specifiers.every(s =>
    s.type === "ExportSpecifier" && processData.has(identifierName(s.local)));
  return false;
}
function processDestructure(path) {
  const parent = path.parent;
  const pattern = parent.type === "VariableDeclarator" && parent.init === path.node ? parent.id :
    parent.type === "AssignmentExpression" && parent.operator === "=" && parent.right === path.node ? parent.left : null;
  return pattern?.type === "ObjectPattern" && pattern.properties.every(p =>
    p.type === "ObjectProperty" && processData.has(p.computed ? literal(p.key) : identifierName(p.key)));
}

// Native test context is established by a direct node:test callback or by
// a local helper whose every reference is a direct call with that context.
// Exported fixture helpers use explicit native property operations instead
// of receiving opaque global access through an external caller.
function nativeTestImport(path, named) {
  if (!path.isIdentifier()) return false;
  const binding = path.scope.getBinding(path.node.name);
  if (!binding?.constant || binding.path.parent?.source?.value !== "node:test") return false;
  if (named === "namespace") return binding.path.isImportNamespaceSpecifier();
  return binding.path.isImportDefaultSpecifier() ||
    (binding.path.isImportSpecifier() && ["test", "it"].includes(identifierName(binding.path.node.imported)));
}

function nativeTestCallee(path, seen) {
  if (nativeTestImport(path, "test")) return true;
  if (!members.has(path.node.type) || memberName(path.node) !== "test") return false;
  const receiver = path.get("object");
  return nativeTestImport(receiver, "namespace") || nativeTestContext(receiver, seen);
}

function nativeTestContext(path, seen = new Set()) {
  if (!path.isIdentifier()) return false;
  const binding = path.scope.getBinding(path.node.name);
  if (binding?.kind !== "param" || !binding.constant || seen.has(binding)) return false;
  const fn = binding.path.getFunctionParent();
  if (!fn || fn.node.params[0] !== binding.identifier) return false;
  const next = new Set(seen).add(binding);
  const parent = fn.parentPath;
  if (parent?.isCallExpression() && parent.node.arguments.at(-1) === fn.node) {
    return nativeTestCallee(parent.get("callee"), next);
  }
  if (!fn.isFunctionDeclaration() || !fn.node.id || parent?.isExportNamedDeclaration() ||
      parent?.isExportDefaultDeclaration()) return false;
  const helper = fn.scope.parent?.getBinding(fn.node.id.name);
  return Boolean(helper?.constant && helper.referencePaths.length && helper.referencePaths.every(reference => {
    const call = reference.parentPath;
    return call.isCallExpression() && call.node.callee === reference.node &&
      call.node.arguments.length > 0 && nativeTestContext(call.get("arguments")[0], next);
  }));
}

// Only explicit native operations on the admitted property domain are
// permitted. This is source admission, not a JavaScript execution sandbox.
function fixtureGlobalUse(path) {
  const parent = path.parent;
  if (!calls.has(parent.type) || parent.arguments[0] !== path.node) return false;
  const property = literal(parent.arguments[1]);
  const callee = path.parentPath.get("callee");
  if (!members.has(callee.node.type)) return false;
  const receiver = callee.get("object");
  const name = memberName(callee.node);
  const count = parent.arguments.length;
  if (unbound(receiver, "Object")) {
    return fixtureBrowserProperties.has(property) &&
      ((name === "defineProperty" && count === 3) || (name === "getOwnPropertyDescriptor" && count === 2));
  }
  if (unbound(receiver, "Reflect")) {
    return fixtureBrowserProperties.has(property) && name === "deleteProperty" && count === 2;
  }
  return fixtureCallableProperties.has(property) && name === "method" && count >= 2 && count <= 4 &&
    members.has(receiver.node.type) && memberName(receiver.node) === "mock" &&
    nativeTestContext(receiver.get("object"));
}

export function moduleReferences(source, filename, testOnly = false) {
  const references = [];
  const issues = [];
  const extension = extname(filename).toLowerCase();
  const ts = [".ts", ".tsx", ".mts", ".cts"].includes(extension);
  const plugins = ts ? ["typescript"] : [];
  if (!ts || extension === ".tsx") plugins.push("jsx");
  let tree;
  try {
    tree = parse(source, { sourceType: "unambiguous", plugins, createImportExpressions: true });
  } catch (error) {
    return { references, issues: ["invalid syntax: " + error.message] };
  }
  // The compiler also admits dependencies before AST import analysis. Keep
  // authored dependency admission on explicit imports and owner configuration;
  // built-in compiler lib directives are not a cross-owner source reference.
  const directives = tsCompiler.preProcessFile(source, false);
  for (const [kind, entries] of [["path", directives.referencedFiles], ["types", directives.typeReferenceDirectives]]) {
    for (const entry of entries) {
      const line = source.slice(0, entry.pos).split(/\r\n|[\r\n\u2028\u2029]/).length;
      issues.push("line " + line + ": compiler reference " + kind + " is not admitted; use explicit imports or owner compiler configuration [" + JSON.stringify(entry.fileName) + "]");
    }
  }
  function reject(node) {
    issues.push("line " + node.loc.start.line + ": indirect module loader");
  }
  function record(node, at) {
    const specifier = literal(node);
    const line = at.loc.start.line;
    if (typeof specifier !== "string" || !specifier.length) {
      issues.push("line " + line + ": computed or empty module reference");
      return;
    }
    if (!canonicalModuleSpecifier(specifier)) {
      issues.push("line " + line + ": noncanonical module reference [" + JSON.stringify(specifier) + "]");
      return;
    }
    references.push({ specifier, line });
    const hostIssue = nativeHostIssue(specifier, testOnly);
    if (hostIssue) issues.push(hostIssue);
    if (processModules.has(specifier) && !processReferenceAllowed(at)) reject(at);
  }
  function direct(path) {
    const parent = path.parent;
    if (calls.has(parent.type) && parent.callee === path.node) record(parent.arguments[0], parent);
    else reject(path.node);
  }
  function inspect(path, kind) {
    const node = path.node;
    const parent = path.parent;
    if (members.has(parent.type) && parent.object === node) {
      const key = memberName(parent);
      if (kind === "global") {
        if (!key || ["constructor", "prototype", "__proto__"].includes(key)) reject(parent);
      } else if (((kind === "require" || kind === "import.meta") && key === "resolve") ||
                 (kind === "module" && key === "require")) {
        direct(path.parentPath);
      } else if (!((kind === "module" && key === "exports") ||
                   (kind === "process" && processData.has(key)) ||
                   (kind === "import.meta" && metaData.has(key)))) reject(parent);
      return;
    }
    if (kind === "require") direct(path);
    else if (!(kind === "process" && processDestructure(path)) &&
             !(kind === "global" && testOnly && fixtureGlobalUse(path))) reject(node);
  }
  traverse(tree, {
    enter(path) {
      const node = path.node;
      if (["ImportDeclaration", "ExportNamedDeclaration", "ExportAllDeclaration"].includes(node.type) && node.source) record(node.source, node);
      else if (node.type === "ImportExpression") record(node.source, node);
      else if (node.type === "TSImportType") record(node.argument ?? node.source, node);
      else if (node.type === "TSExternalModuleReference") record(node.expression, node);
      if (path.isIdentifier() && !path.isReferencedIdentifier()) return;
      const kind = authority(path);
      if (kind) inspect(path, kind);
    },
  });
  return { references, issues };
}

const inside = (base, target) => {
  const rel = relative(base, target);
  return rel !== ".." && !rel.startsWith(".." + (process.platform === "win32" ? "\\" : "/")) && !isAbsolute(rel);
};
const nativeRenderer = /^(?:react-native(?:[/-]|$)|expo(?:[/-]|$)|@expo\/|@react-native\/)/;
const retiredRenderer = /^(?:@tamagui\/|tamagui(?:\/|$)|antd(?:\/|$)|@ant-design\/|@rc-component\/|@next\/|next(?:\/|$))/;
const webRenderer = /^(?:vite(?:\/|$)|@vitejs\/|react-router(?:\/|$))/;

export function verifyApplicationBoundaries(checkout) {
  const root = resolve(checkout);
  const issues = [];
  const owners = new Map();
  const consumers = new Map();
  let scanned = 0;
  const label = path => relative(root, path).replaceAll("\\", "/");
  const report = (path, reason) => issues.push(label(path) + ": " + reason);

  // Native Git owns authored membership across every source owner. A name
  // reserved for generated output never exempts tracked or unignored source.
  // Check these paths before pruning generated directories; do not traverse
  // ignored dependency/build trees or classify their contents as authored.
  const git = openRepositoryReader(root);
  const names = decoder.decode(git("ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "apps", "services", "packages")).split("\0");
  if (names.pop() !== "") throw new Error("Unterminated owner source inventory");
  const authoredFiles = new Set(names);
  const appFolders = new Set();
  const nestedManifests = new Set();
  function admitManifestPath(name) {
    const parts = name.split("/");
    if (parts.length > 3 && parts.at(-1).toLowerCase() === "package.json") nestedManifests.add(name);
  }
  for (const name of authoredFiles) {
    admitManifestPath(name);
    const parts = name.split("/");
    if (sourceExtensions.has(extname(name).toLowerCase())) {
      if (parts.slice(2, -1).some(part => generated.has(part)))
        report(join(root, name), "authored source in generated output directory");
      if (generatedDeclarations.has(name))
        report(join(root, name), "authored framework-generated declaration");
    }
    if (parts[0] !== "apps") continue;
    for (let length = 3; length < parts.length; length++) {
      appFolders.add(parts.slice(0, length).join("/"));
    }
  }
  function directory(path) {
    try {
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (!stat?.isDirectory() || stat.isSymbolicLink() || !samePath(realpathSync(path), resolve(path))) throw new Error("unsafe or missing directory");
      return true;
    } catch (error) {
      report(path, error.message);
      return false;
    }
  }
  function text(path) {
    try {
      return decoder.decode(readVerifiedFile(path, 16 * 1024 * 1024).bytes);
    } catch (error) {
      report(path, "unsafe or unreadable source: " + error.message);
      return null;
    }
  }
  function manifest(path) {
    const raw = text(path);
    if (raw === null) return null;
    try {
      const pkg = JSON.parse(raw);
      if (!pkg || typeof pkg !== "object" || Array.isArray(pkg)) throw new Error("expected manifest object");
      // Native resolver main fields and private maps can redirect even a valid
      // public import. Authored owners use explicit exports and native platform
      // variants instead; Expo application main is owned by app identity.
      for (const field of ["browser", "react-native", "module", "jsnext:main", "source", "imports", "typesVersions", "typings"]) {
        if (Object.hasOwn(pkg, field)) report(path, "alternate module routing field is not admitted: " + field);
      }
      return pkg;
    } catch (error) {
      report(path, "invalid manifest: " + error.message);
      return null;
    }
  }
  function exportsOf(owner, pkg) {
    const value = pkg.exports;
    const keys = new Set();
    const file = join(owner.path, "package.json");
    function target(value, key) {
      if (typeof value === "string") {
        const full = resolve(owner.path, value);
        const local = canonicalModuleSpecifier(value) && value.startsWith("./") && !value.includes("*") &&
          !value.slice(2).split("/").some(part => !part || part === "." || part === ".." || generated.has(part)) && inside(owner.path, full);
        const allowed = owner.kind === "services"
          ? key === "." && value === "./clients/index.ts"
          : value.startsWith("./src/") || (owner.name === "design-system" && value === "./theme.css");
        if (!local || !allowed || testOnlyPath(value.slice(2)) || text(full) === null) {
          report(file, "invalid public export " + key + " -> " + value);
          return false;
        }
        return true;
      }
      if (!value || typeof value !== "object" || Array.isArray(value)) return false;
      const conditions = Object.entries(value);
      return conditions.length > 0 && conditions.every(([name, child]) => !name.startsWith(".") && target(child, key));
    }
    if (value && typeof value === "object" && !Array.isArray(value)) {
      for (const [key, dest] of Object.entries(value)) {
        if ((key === "." || /^\.[/][a-z0-9][a-z0-9./-]*$/.test(key)) && !key.includes("..") && target(dest, key)) keys.add(key);
        else report(file, "invalid explicit public export " + key);
      }
    }
    if (owner.kind === "services") {
      if (!keys.has(".")) report(file, "missing root public export");
    } else if (keys.size === 0) {
      report(file, "missing explicit public export");
    }
    // Native legacy entry fields may only project an already validated root
    // export. TypeScript's fallback follows the explicit types condition (if
    // present), while native directory loading follows the default condition.
    function rootTarget(condition) {
      let entry = value?.["."];
      while (entry && typeof entry === "object" && !Array.isArray(entry)) {
        entry = Object.hasOwn(entry, condition) ? entry[condition] : entry.default;
      }
      return typeof entry === "string" ? entry : undefined;
    }
    for (const [field, condition] of [["main", "default"], ["types", "types"]]) {
      if (Object.hasOwn(pkg, field) && (!keys.has(".") || typeof pkg[field] !== "string" || pkg[field] !== rootTarget(condition))) {
        report(file, field + " must match the " + condition + " root public export");
      }
    }
    return keys;
  }
  for (const [kind, required] of [["apps", apps], ["services", services], ["packages", rendererPackages]]) {
    const base = join(root, kind);
    if (!directory(base)) continue;
    const entries = readdirSync(base, { withFileTypes: true });
    for (const name of required) if (!entries.some(entry => entry.name === name)) report(join(base, name), "missing owner");
    for (const entry of entries) {
      const path = join(base, entry.name);
      if (!directory(path)) continue;
      const name = entry.name;
      if (!required.includes(name) && (kind !== "packages" || !kebab.test(name) || generic.has(name) || apps.includes(name) || services.includes(name))) {
        report(path, "unapproved owner");
        continue;
      }
      const pkg = manifest(join(path, "package.json"));
      if (!pkg || pkg.name !== "@bthwani/" + name || pkg.private !== true) {
        report(path, "owner requires matching private manifest");
        continue;
      }
      // Use the same canonical source boundary for both scanning and imports.
      // Developer tools remain independent consumers, never runtime dependencies.
      const sourceRoot = kind === "apps" ? path : join(path, kind === "services" ? "clients" : "src");
      const owner = { kind, name, path, sourceRoot, exports: new Set() };
      if (kind !== "apps") owner.exports = exportsOf(owner, pkg);
      owners.set(pkg.name, owner);
      if (kind === "packages" && !rendererPackages.includes(name)) consumers.set(pkg.name, new Set());
    }
  }
  function checkReference(owner, path, specifier, line, testOnly) {
    const fail = why => report(path, "line " + line + ": " + why + " [" + specifier + "]");
    if (specifier.startsWith(".")) {
      const dest = resolve(dirname(path), specifier);
      const config = owner.kind === "apps" && owner.name !== "control-panel" &&
        samePath(path, join(owner.path, "app.config.ts")) &&
        samePath(dest, join(root, "tools/mobile/define-bthwani-expo-app.cjs"));
      if ((!inside(owner.sourceRoot, dest) && !config) || relative(owner.path, dest).split(/[\\/]/).some(part => generated.has(part))) fail("relative owner escape");
      else if (!testOnly && testOnlyPath(relative(owner.path, dest).replaceAll("\\", "/"))) fail("runtime dependency on test source");
      return;
    }
    if (/^(?:\/|(?:apps|services|packages)\/|@apps\/)/.test(specifier)) {
      fail("private or absolute module path");
      return;
    }
    if (specifier.startsWith("@bthwani/")) {
      const [, name, ...sub] = specifier.split("/");
      const key = "@bthwani/" + name;
      const target = owners.get(key);
      const exported = sub.length ? "./" + sub.join("/") : ".";
      if (!target || target.kind === "apps" || !target.exports.has(exported)) {
        fail("not a public owner export");
        return;
      }
      if (owner.kind === "packages" && target.kind === "services") fail("shared source cannot consume a business owner");
      if (name === "expo-experience" && (owner.kind !== "apps" || owner.name === "control-panel")) fail("private native renderer boundary");
      if (!testOnly && owner.path !== target.path) consumers.get(key)?.add(owner.path);
    }
    if (retiredRenderer.test(specifier)) fail("retired renderer");
    const native = nativeRenderer.test(specifier);
    const web = webRenderer.test(specifier);
    const expo = owner.kind === "apps" && owner.name !== "control-panel";
    if ((expo && web) || (owner.kind === "apps" && !expo && native) ||
      (owner.kind === "services" && (native || web)) ||
      (owner.kind === "packages" && ((native && owner.name !== "expo-experience") || web))) fail("incompatible renderer");
  }
  function scan(owner, folder) {
    if (!directory(folder)) return;
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name);
      if (generated.has(entry.name)) continue;
      if (entry.isSymbolicLink()) { report(path, "linked source entry"); continue; }
      if (entry.isDirectory()) {
        const parts = relative(owner.path, path).replaceAll("\\", "/").split("/");
        if (owner.kind === "apps" && ["app", "src"].includes(parts[0])) {
          if (aliases.has(entry.name.toLowerCase())) report(path, "use Merchant/merchants naming, not Partner");
          if (parts[0] === "src") {
            const [, area, feature, tier] = parts;
            if (parts.length === 2 && !["features", "components", "providers", ...(owner.name === "control-panel" ? ["server"] : [])].includes(area)) report(path, "unapproved presentation root");
            if (area === "features" && parts.length >= 3 && (!kebab.test(entry.name) || generic.has(entry.name) || aliases.has(entry.name) || (parts.length === 4 && !tiers.has(tier)))) report(path, "invalid feature directory");
            if (area === "server" && parts.length >= 3 && (parts.length === 3 ? !serverTiers.has(feature) : !kebab.test(entry.name) || generic.has(entry.name))) report(path, "invalid Operator server directory");
          }
        }
        if (owner.kind !== "apps" || appSourceRoots.has(parts[0]) || appFolders.has(label(path))) scan(owner, path);
        continue;
      }
      admitManifestPath(label(path));
      if (!sourceExtensions.has(extname(entry.name).toLowerCase()) || generatedDeclarations.has(label(path))) continue;
      const rel = label(path).split("/").slice(2);
      if (owner.kind === "apps" && rel.length > 1 && !appSourceRoots.has(rel[0]) && !authoredFiles.has(label(path))) continue;
      if (owner.kind === "apps" && rel[0] === "src") {
        const [, area, feature, ...rest] = rel;
        if (!["features", "components", "providers", ...(owner.name === "control-panel" ? ["server"] : [])].includes(area)) report(path, "misplaced app source");
        else if (area === "features") {
          if (!featureFile.test(entry.name)) report(path, "feature filename must be lowercase-kebab-case");
          if (!rest.length || !kebab.test(feature) || generic.has(feature)) report(path, "invalid feature owner");
          const folders = rest.slice(0, -1);
          if (folders.some(part => !kebab.test(part) || generic.has(part)) || (folders.length && !tiers.has(folders[0]))) report(path, "invalid feature placement");
        }
      }
      const raw = text(path);
      if (raw === null) continue;
      scanned++;
      const testOnly = testOnlyPath(rel.join("/"));
      const { references, issues: syntaxIssues } = moduleReferences(raw, path, testOnly);
      for (const issue of syntaxIssues) report(path, issue);
      if (owner.kind === "apps" && rel[0] === "app" && testOnly) report(path, "test source in route root");
      for (const { specifier, line } of references) checkReference(owner, path, specifier, line, testOnly);
    }
  }
  for (const owner of owners.values()) {
    if (owner.kind === "apps") {
      directory(join(owner.path, "app"));
    }
    scan(owner, owner.sourceRoot);
  }
  for (const name of nestedManifests) report(join(root, name), "nested package manifest creates an unapproved module boundary");
  for (const [name, set] of consumers) if (set.size < 2) report(owners.get(name).path, "shared package requires two actual source-owner consumers");
  return { scanned, issues };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const result = verifyApplicationBoundaries(fileURLToPath(new URL("../..", import.meta.url)));
  for (const issue of result.issues) console.error(issue);
  console.log("Application boundaries: " + result.scanned + " source files; " + result.issues.length + " findings");
  if (result.issues.length) process.exitCode = 1;
}
