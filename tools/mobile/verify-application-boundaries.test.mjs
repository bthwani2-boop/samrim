import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import ts from "typescript";
import { canonicalGitEnvironment } from "../security/verify-secrets.mjs";
import { moduleReferences, verifyApplicationBoundaries } from "./verify-application-boundaries.mjs";

test("Babel extracts actual module references, not comments, strings or JSX text", () => {
  const source = [
    'import type { A } from "@bthwani/identity";',
    'export { x } from "./x";',
    'export * from "./y";',
    'const p = import("expo-sharing");',
    'const q = require("./q");',
    'const r = require.resolve("./r");',
    'const s = import.meta.resolve("./s");',
    'type T = import("./t").T;',
    'import U = require("./u");',
    '// import x from "fake";',
    'const str = "from fake";',
  ].join("\n");
  const { references, issues } = moduleReferences(source, "x.ts");
  assert.deepEqual(references.map(x => x.specifier).sort(), ["@bthwani/identity","./x","./y","expo-sharing","./q","./r","./s","./t","./u"].sort());
  assert.deepEqual(issues, []);
});

test("compiler dependency directives cannot create a parallel source admission path", t => {
  const { root, put, check } = fixture(t);
  const entry = "apps/customer/src/features/cart/reader.ts";
  const foreign = "apps/merchant/src/features/cart/private.d.ts";
  const typePackage = "node_modules/@types/synthetic/index.d.ts";
  put(foreign, "type ForeignMarker = number;");
  put(typePackage, "type PackageMarker = number;");
  const source = [
    '/// <reference path="../../../../merchant/src/features/cart/private.d.ts" />',
    '/// <reference types="synthetic" />',
    'const value: ForeignMarker & PackageMarker = 1;',
  ].join("\n");
  put(entry, source);
  const program = ts.createProgram([join(root, entry)], { noLib: true, noEmit: true, types: [], typeRoots: [join(root, "node_modules/@types")] });
  assert.ok(program.getSourceFile(join(root, foreign)), "native compiler loaded private foreign source");
  assert.ok(program.getSourceFile(join(root, typePackage)), "native compiler loaded ambient package source");
  assert.deepEqual(program.getSemanticDiagnostics(program.getSourceFile(join(root, entry))), []);
  const issues = check().issues;
  assert.ok(issues.some(issue => issue.includes("reader.ts:") && issue.includes("reference path")));
  assert.ok(issues.some(issue => issue.includes("reader.ts:") && issue.includes("reference types")));
  put(entry, [
    '/// <reference lib="dom" />',
    'import type { PublicType } from "@bthwani/identity";',
    'export type Local = PublicType;',
    '/// <reference path="ignored-after-declaration.d.ts" />',
  ].join("\n"));
  assert.deepEqual(check().issues, []);
  assert.deepEqual(moduleReferences('const text = \'/// <reference types="synthetic" />\';', "x.ts").issues, []);
});

test("native executable hosts cannot become application runtime module authorities", t => {
  const { put, check } = fixture(t);
  const entry = "apps/customer/src/features/cart/read.ts";
  const hosts = ["vm", "worker_threads", "child_process", "cluster", "repl", "inspector", "inspector/promises"];
  for (const host of hosts) {
    for (const specifier of [host, "node:" + host]) {
      const value = JSON.stringify(specifier);
      for (const source of ["import " + value, "export * from " + value, "require(" + value + ")", "import(" + value + ")"]) {
        assert.ok(moduleReferences(source, entry).issues.some(issue => issue.includes("native execution host")), source);
      }
    }
  }
  put(entry, 'import "node:vm";');
  assert.ok(check().issues.some(issue => issue.includes("read.ts:") && issue.includes("native execution host")));
  put(entry, 'import "node:path";');
  put("apps/customer/src/features/cart/read.test.mjs", 'import { execFileSync } from "node:child_process";');
  assert.deepEqual(check().issues, []);
  assert.ok(moduleReferences('import "node:module";', "fixture.test.mjs", true).issues.length);
  assert.ok(moduleReferences('import "node:vm";', "fixture.test.mjs", true).issues.length);
});

test("rejects computed and indirect module access without evaluating code", () => {
  for (const source of [
    "import(name)", "require(name)", "require.resolve(name)", "module.require(name)",
    "import.meta.resolve(name)", "const alias = require; alias(name)",
    "const alias = require.resolve; alias(name)", "import {createRequire} from 'node:module'",
    "require[" + JSON.stringify("resolve") + "](name)",
    "import(" + String.fromCharCode(96) + "pkg/" + "$" + "{name}" + String.fromCharCode(96) + ")",
    "import {",
  ]) {
    assert.ok(moduleReferences(source, "x.ts").issues.length, source);
  }
});

test("module identity is canonical before owner and test-role classification", t => {
  const { put, check } = fixture(t);
  const illegal = [
    "data:text/javascript,export%20const%20synthetic%3D1",
    "https://example.invalid/module.mjs",
    "file:///synthetic/fixture.mjs",
    "./cart.test.mjs?view=1",
    "./cart.test.mjs#view",
    "./cart%2etest.mjs",
    "./cart.\ttest.mjs",
    "./cart.\ntest.mjs",
    "@bthwani/identity?variant=1",
    "node:fs?variant=1",
    "node:nonexistent-owner-module",
  ];
  put("apps/customer/src/features/cart/cart.test.mjs", "export const synthetic = 1;");
  put("apps/customer/src/features/cart/cart.ts", "export const synthetic = 1;");
  const source = illegal.map(name => "import(" + JSON.stringify(name) + ");").join("\n");
  put("apps/customer/src/features/cart/read.ts", source);
  const result = check();
  assert.equal(moduleReferences(source, "read.ts").issues.length, illegal.length);
  assert.ok(result.issues.filter(issue => issue.includes("read.ts:")).length >= illegal.length);
  put("apps/customer/src/features/cart/read.ts", 'import "./cart.ts"; import "@bthwani/identity"; import "node:path";');
  assert.deepEqual(check().issues, []);
});

test("public export targets use the same canonical module identity as source references", t => {
  const { put, pkg, check } = fixture(t);
  put("packages/design-system/src/cart.test.mjs", "export const synthetic = 'fixture';");
  put("packages/design-system/src/cart%2etest.mjs", "export const synthetic = 'literal';");
  put("packages/design-system/src/cart.test.mjs#view", "export const synthetic = 'literal';");
  put("packages/design-system/src/cart.mjs", "export const synthetic = 'runtime';");
  pkg("packages/design-system", "design-system", {
    ".": "./src/index.ts",
    "./encoded": "./src/cart%2etest.mjs",
    "./fragment": { import: "./src/cart.test.mjs#view", default: "./src/cart.mjs" },
    "./valid": "./src/cart.mjs",
  });
  const result = check();
  for (const key of ["./encoded", "./fragment"]) {
    assert.ok(result.issues.some(issue => issue.includes("invalid public export " + key)), key);
  }
  pkg("packages/design-system", "design-system", { ".": "./src/index.ts", "./valid": "./src/cart.mjs" });
  assert.deepEqual(check().issues, []);
});

test("owner manifests cannot introduce a second module entrypoint", t => {
  const { put, check } = fixture(t);
  put("apps/customer/src/features/cart/cart.test.mjs", "export const value = 1;");
  put("apps/customer/src/features/cart/components/entry/package.json", JSON.stringify({ main: "../../cart.test.mjs" }));
  put("apps/customer/src/features/cart/consumer.ts", 'require("./components/entry");');
  put("packages/design-system/src/fixture.test.mjs", "export const value = 2;");
  put("packages/design-system/package.json", JSON.stringify({
    name: "@bthwani/design-system", private: true,
    main: "./src/fixture.test.mjs", exports: { ".": "./src/index.ts" },
  }));
  const { issues } = check();
  assert.ok(issues.some(issue => issue.includes("components/entry/package.json") && issue.includes("nested package manifest")));
  assert.ok(issues.some(issue => issue.includes("design-system/package.json") && issue.includes("main must match")));
  put("packages/design-system/package.json", JSON.stringify({
    name: "@bthwani/design-system", private: true,
    main: "./src/index.ts", exports: { ".": { types: "./src/index.ts", default: "./src/index.ts" } },
  }));
  assert.ok(!check().issues.some(issue => issue.includes("main must match")));
});

test("manifest resolution has no second routing authority", t => {
  const { put, check } = fixture(t);
  put("apps/customer/src/features/cart/cart-fixture.ts", "export const value = 1;");
  put("packages/design-system/src/owner-fixture.ts", "export const value = 2;");
  const app = { name: "@bthwani/customer", private: true };
  const owner = { name: "@bthwani/design-system", private: true, main: "./src/index.ts", types: "./src/index.ts", exports: { ".": "./src/index.ts" } };
  put("apps/customer/package.json", JSON.stringify({ ...app, browser: { "@bthwani/dsh": "./src/features/cart/cart-fixture.ts" } }));
  put("packages/design-system/package.json", JSON.stringify({ ...owner, "react-native": "./src/owner-fixture.ts", browser: { "./src/index.ts": "./src/owner-fixture.ts" }, module: "./src/owner-fixture.ts", "jsnext:main": "./src/owner-fixture.ts", source: "./src/owner-fixture.ts", imports: { "#private": "./src/owner-fixture.ts" }, typings: "./src/owner-fixture.ts", types: "./src/owner-fixture.ts", typesVersions: { "*": { "*": ["src/owner-fixture.ts"] } } }));
  const issues = check().issues;
  for (const field of ["react-native", "browser", "module", "jsnext:main", "source", "imports", "typings", "types", "typesVersions"]) {
    assert.ok(issues.some(issue => issue.includes("design-system/package.json:") && issue.includes(field)), field);
  }
  assert.ok(issues.some(issue => issue.includes("customer/package.json:") && issue.includes("browser")));
  put("apps/customer/package.json", JSON.stringify(app));
  put("packages/design-system/package.json", JSON.stringify(owner));
  assert.deepEqual(check().issues, []);
  put("packages/design-system/src/index.web.ts", "export const value = 3;");
  put("packages/design-system/package.json", JSON.stringify({ ...owner, exports: { ".": { browser: "./src/index.web.ts", types: "./src/index.ts", default: "./src/index.ts" } } }));
  assert.deepEqual(check().issues, []);
});

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "bthwani-boundaries-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (path, content) => {
    const file = join(root, path);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, content);
  };
  const git = (...args) => execFileSync("git", args, {cwd:root, env:canonicalGitEnvironment(), stdio:"pipe"});
  git("init", "--quiet");
  put(".gitignore", "node_modules/\nignored-output/\n");
  const pkg = (path, name, exports) => put(path + "/package.json", JSON.stringify({ name: "@bthwani/" + name, private: true, ...(exports ? { exports } : {}) }));
  for (const app of ["customer", "merchant", "captain", "control-panel"]) {
    pkg("apps/" + app, app);
    put("apps/" + app + "/app/index.tsx", "export default function Screen(){return null}");
  }
  for (const service of ["identity", "dsh", "wlt"]) {
    pkg("services/" + service, service, { ".": "./clients/index.ts" });
    put("services/" + service + "/clients/index.ts", "export const client = 1;");
  }
  pkg("packages/design-system", "design-system", { ".": "./src/index.ts" });
  put("packages/design-system/src/index.ts", "export const value = 1;");
  pkg("packages/expo-experience", "expo-experience", { "./appearance": "./src/appearance.ts" });
  put("packages/expo-experience/src/appearance.ts", "export const value = 1;");
  put("tools/mobile/define-bthwani-expo-app.cjs", "module.exports = {};");
  return { root, put, pkg, git, check: () => verifyApplicationBoundaries(root) };
}

test("admits exact public exports, native config and legal feature placement", t => {
  const { put, pkg, check } = fixture(t);
  pkg("packages/design-system", "design-system", { ".": "./src/index.ts", "./theme.css": "./theme.css" });
  put("packages/design-system/theme.css", ":root {}");
  put("apps/customer/app.config.ts", 'import "../../tools/mobile/define-bthwani-expo-app.cjs"');
  put("apps/customer/src/features/cart/screens/cart.tsx", 'import "@bthwani/identity"; import "@bthwani/expo-experience/appearance"; import "react-native";');
  put("apps/control-panel/src/features/catalog/components/list.tsx", 'import "@bthwani/design-system/theme.css"; import "react-router";');
  assert.deepEqual(check().issues, []);
});

test("admits declared package subpaths without a root and rejects alternate or missing authority", t => {
  const { put, pkg, check } = fixture(t);
  put("apps/customer/app/index.tsx", 'import "@bthwani/expo-experience/appearance";');
  assert.deepEqual(check().issues, []);
  put("apps/customer/app/index.tsx", 'import "@bthwani/expo-experience";');
  assert.ok(check().issues.some(issue => issue.includes("not a public owner export [@bthwani/expo-experience]")));
  put("apps/customer/app/index.tsx", 'import "@bthwani/expo-experience/appearance";');
  const manifest = { name: "@bthwani/expo-experience", private: true, exports: { "./appearance": "./src/appearance.ts" } };
  put("packages/expo-experience/package.json", JSON.stringify({ ...manifest, main: "./src/appearance.ts", types: "./src/appearance.ts" }));
  assert.ok(check().issues.some(issue => issue.includes("main must match")));
  assert.ok(check().issues.some(issue => issue.includes("types must match")));
  pkg("packages/expo-experience", "expo-experience", {});
  assert.ok(check().issues.some(issue => issue.includes("missing explicit public export")));
  pkg("packages/expo-experience", "expo-experience", manifest.exports);
  pkg("services/identity", "identity", { "./other": "./clients/index.ts" });
  assert.ok(check().issues.some(issue => issue.includes("services/identity/package.json: missing root public export")));
});

test("rejects all owner escapes, private subpaths, app aliases and renderer conflicts", t => {
  const { put, check } = fixture(t);
  put("apps/customer/app/index.tsx", [
    'import "@bthwani/customer";', 'import "@bthwani/merchant";',
    'import "@bthwani/identity/private";', 'import "../../../services/identity/clients/index";',
    'import "../../../tools/mobile/define-bthwani-expo-app.cjs";',
    'import "apps/merchant/app";', 'import "#private";', 'import "file:///tmp/a";',
    'import "C:/private";', 'import "/tmp/private";', 'import "antd";', 'import "next/navigation";',
  ].join("\n"));
  put("apps/control-panel/app/index.tsx", 'import "react-native"; import "@bthwani/expo-experience/appearance"; import "expo-router";');
  put("packages/design-system/src/index.ts", 'import "@bthwani/wlt"; import "react-native"; import "antd";');
  put("services/dsh/clients/index.ts", 'import "@bthwani/identity/private"; import "react-native";');
  const { issues } = check();
  for (const value of ["@bthwani/customer","@bthwani/merchant","@bthwani/identity/private","../../../services/identity/clients/index","../../../tools/mobile/define-bthwani-expo-app.cjs","apps/merchant/app","#private","file:///tmp/a","C:/private","/tmp/private","antd","next/navigation","react-native","@bthwani/expo-experience","expo-router","@bthwani/wlt"]) {
    assert.ok(issues.some(x => x.includes(value)), value);
  }
});

test("rejects duplicate route roots, generic feature buckets and misplaced source", t => {
  const { put, check } = fixture(t);
  for (const path of ["src/app/x.tsx", "src/features/common/x.ts", "src/features/Bad_Name/x.ts", "src/features/cart/features/x.ts", "src/features/cart/misc/x.ts", "src/random/x.ts", "src/features/cart/BadName.ts", "src/features/cart/partners/x.ts"]) {
    put("apps/customer/" + path, "export {};");
  }
  const { issues } = check();
  for (const value of ["src/app", "common", "Bad_Name", "cart/features", "cart/misc", "src/random", "BadName.ts", "cart/partners"]) assert.ok(issues.some(x => x.includes(value)), value);
});

test("checks shared package ownership and distinct non-test consumers", t => {
  const { put, pkg, check } = fixture(t);
  pkg("packages/money-format", "money-format", { ".": "./src/index.ts" });
  put("packages/money-format/src/index.ts", "export const fmt = 1;");
  put("apps/customer/app/index.tsx", 'import "@bthwani/money-format"');
  put("apps/merchant/src/features/catalog/consumer.test.mjs", 'import "@bthwani/money-format"');
  assert.ok(check().issues.some(x => x.includes("money-format") && x.includes("consumer")));
  put("apps/merchant/app/index.tsx", 'import "@bthwani/money-format"');
  assert.deepEqual(check().issues, []);
});

test("rejects invalid exports, malformed manifests and linked or invalid UTF-8 source", t => {
  const { root, put, pkg, check } = fixture(t);
  pkg("packages/design-system", "design-system", { ".": "../escape.ts", "./abs": "./missing.ts" });
  put("apps/captain/package.json", "{");
  put("apps/customer/src/features/cart/bad.ts", Buffer.from([0xff, 0xfe]));
  put("apps/customer/src/features/cart/target.ts", "export {};");
  linkSync(join(root, "apps/customer/src/features/cart/target.ts"), join(root, "apps/customer/src/features/cart/duplicate.ts"));
  symlinkSync(join(root, "apps/customer/src/features/cart"), join(root, "apps/merchant/src"), "junction");
  const { issues } = check();
  for (const value of ["design-system", "captain/package.json", "bad.ts", "duplicate.ts", "merchant/src"]) assert.ok(issues.some(x => x.includes(value)), value);
});

test("checks untracked TypeScript module variants and dangling owner links", t => {
  const { root, put, check } = fixture(t);
  put("apps/customer/src/features/cart/hidden.mts", 'import "@bthwani/wlt/private";');
  put("apps/merchant/src/features/catalog/hidden.cts", 'require("@bthwani/customer");');
  symlinkSync(join(root, "missing"), join(root, "apps/captain/src"), "junction");
  const { issues } = check();
  for (const value of ["hidden.mts", "hidden.cts", "captain/src"]) assert.ok(issues.some(x => x.includes(value)), value);
});
test("rejects dormant placement and malformed public contracts", t => {
  const {root, put, pkg, check} = fixture(t);
  mkdirSync(join(root, "apps/customer/src/features/cart/legacy"), {recursive:true});
  mkdirSync(join(root, "apps/customer/src/app"), {recursive:true});
  mkdirSync(join(root, "apps/control-panel/src/server/unknown"), {recursive:true});
  mkdirSync(join(root, "apps/merchant/app/partners"), {recursive:true});
  mkdirSync(join(root, "apps/unknown"), {recursive:true});
  rmSync(join(root, "apps/captain"), {recursive:true});
  pkg("packages/design-system", "design-system", {".": [], "./bad": {}, "./wild/*": "./src/index.ts", "./traverse": "./src/../package.json"});
  put("apps/merchant/app/index.tsx", "require('node:module'); import('@rc-component/util')");
  const {issues} = check();
  for (const value of ["legacy", "src/app", "server/unknown", "app/partners", "apps/unknown", "apps/captain", "./wild/*", "./traverse", "indirect module loader", "@rc-component/util"]) {
    assert.ok(issues.some(issue => issue.includes(value)), value);
  }
});
test("literal template, JavaScript JSX and property labels are not computed loaders", () => {
  const source = "const x = require(" + String.fromCharCode(96) + "expo" + String.fromCharCode(96) + "); const object = {require: 1}; const el = <div>import fake</div>;";
  const result = moduleReferences(source, "x.jsx");
  assert.deepEqual(result.references.map(ref => ref.specifier), ["expo"]);
  assert.deepEqual(result.issues, []);
});

test("rejects missing roots, unapproved linked owners and conditional export escapes", t => {
  const {root, put, pkg, check} = fixture(t);
  rmSync(join(root, "services"), {recursive:true});
  rmSync(join(root, "apps/merchant/package.json"));
  symlinkSync(join(root, "apps/customer"), join(root, "apps/linked"), "junction");
  pkg("packages/design-system", "design-system", {".": {".": "./src/index.ts"}});
  put("apps/control-panel/src/server/auth/legacy/a.ts", "export {};");
  put("apps/customer/src/features/cart/node_modules/hidden.ts", "import '@bthwani/merchant'");
  const {issues} = check();
  for (const value of ["services", "merchant/package.json", "apps/linked", "design-system/package.json", "auth/legacy"]) assert.ok(issues.some(issue => issue.includes(value)), value);
  assert.ok(!issues.some(issue => issue.includes("hidden.ts")));
});

test("checks authored modules in every app directory, not just canonical roots", t => {
  const { put, check } = fixture(t);
  put("apps/customer/app/index.tsx", 'import "../assets/nested/owner";');
  put("apps/customer/assets/nested/owner.ts", 'import "@bthwani/merchant";');
  put("apps/merchant/extra/nested/dormant.mts", 'import "next/navigation";');
  const {issues} = check();
  assert.ok(issues.some(issue => issue.includes("assets/nested/owner.ts") && issue.includes("@bthwani/merchant")));
  assert.ok(issues.some(issue => issue.includes("extra/nested/dormant.mts") && issue.includes("next/navigation")));
});
test("uses native ignore rules without omitting tracked app modules", t => {
  const { put, git, check } = fixture(t);
  const ignored = "apps/customer/ignored-output/generated.ts";
  const tracked = "apps/customer/ignored-output/retained.ts";
  put(ignored, 'import "@bthwani/merchant";');
  put(tracked, 'import "@bthwani/merchant";');
  git("add", "-f", "--", tracked);
  const {issues} = check();
  assert.ok(issues.some(issue => issue.includes(tracked) && issue.includes("@bthwani/merchant")));
  assert.ok(!issues.some(issue => issue.includes(ignored)));
});

test("authored modules cannot hide behind generated directory or declaration names", t => {
  const { put, git, check } = fixture(t);
  put(".gitignore", "node_modules/\n.expo/\napps/customer/expo-env.d.ts\n");
  const hidden = [
    "apps/customer/.expo/retained.ts",
    "apps/merchant/src/features/catalog/node_modules/retained.ts",
    "packages/design-system/src/dist/retained.mts",
    "services/dsh/clients/coverage/retained.cts",
  ];
  for (const file of hidden) put(file, "export {};");
  git("add", "-f", "--", ...hidden.slice(0, 2));
  const spoofed = [
    "apps/customer/src/features/cart/expo-env.d.ts",
    "packages/design-system/src/expo-env.d.ts",
    "services/dsh/clients/expo-env.d.ts",
  ];
  for (const file of spoofed) put(file, "import \"@bthwani/merchant\";");
  put("apps/customer/expo-env.d.ts", "import \"@bthwani/merchant\";");
  put("apps/customer/.expo/ignored.ts", "import \"@bthwani/merchant\";");
  let issues = check().issues;
  for (const file of [...hidden, ...spoofed]) assert.ok(issues.some(issue => issue.includes(file)), file);
  for (const file of ["apps/customer/expo-env.d.ts", "apps/customer/.expo/ignored.ts"])
    assert.ok(!issues.some(issue => issue.includes(file)), file);
  git("add", "-f", "--", "apps/customer/expo-env.d.ts");
  issues = check().issues;
  assert.ok(issues.some(issue => issue.includes("apps/customer/expo-env.d.ts")));
});
test("public runtime modules remain within their scanned source roots", t => {
  const { put, check } = fixture(t);
  put("services/dsh/clients/index.ts", 'import "./local.ts"; import "../backend/bridge.ts";');
  put("services/dsh/clients/local.ts", "export {};");
  put("services/dsh/backend/bridge.ts", 'import "react-native";');
  put("packages/design-system/src/index.ts", 'import "./local.ts"; import "../tools/bridge.mjs";');
  put("packages/design-system/src/local.ts", "export {};");
  put("packages/design-system/tools/bridge.mjs", 'import "@bthwani/identity";');
  const { issues } = check();
  assert.deepEqual(issues.sort(), [
    "packages/design-system/src/index.ts: line 1: relative owner escape [../tools/bridge.mjs]",
    "services/dsh/clients/index.ts: line 1: relative owner escape [../backend/bridge.ts]",
  ]);
});

test("recognizes native loader authority without treating local names as loaders", () => {
  for (const source of [
    "process.getBuiltinModule('module')",
    "globalThis.process.getBuiltinModule('node:module')",
    "const p = process; p.getBuiltinModule('module')",
    "const p = import.meta; p.resolve(name)",
    "import { getBuiltinModule as load } from 'node:process'; load(name)",
    "import proc from 'node:process'; proc.getBuiltinModule(name)",
    "const p = module; p.require(name)",
    "process[name]('module')",
  ]) assert.ok(moduleReferences(source, "x.mjs").issues.length, source);
  for (const source of [
    "const obj = { require() { return 1; } }; obj.require()",
    "function f(require) { return require(name); }",
    "const process = { getBuiltinModule() {} }; process.getBuiltinModule(name)",
    "module.exports = {}; const env = process.env; const url = import.meta.url;",
    "import proc from 'node:process'; const env = proc.env;",
  ]) assert.deepEqual(moduleReferences(source, "x.mjs").issues, [], source);
});

test("contains native process authority across import, export and CommonJS reference forms", () => {
  for (const source of [
    "import {default as p} from 'node:process'; p.getBuiltinModule(name)",
    "import * as p from 'node:process'; p.default.getBuiltinModule(name)",
    "export * from 'node:process'",
    "export * as p from 'node:process'",
    "export {default as p} from 'node:process'",
    "export {getBuiltinModule as load} from 'node:process'",
    "const p = require('node:process')",
    "const p = await import('node:process')",
    "import p = require('node:process')",
  ]) assert.ok(moduleReferences(source, "x.ts").issues.length, source);
  for (const source of [
    "import {default as p} from 'node:process'; const env = p.env;",
    "import getBuiltinModule from 'node:process'; const env = getBuiltinModule.env;",
    "import {env} from 'node:process'; export {env};",
    "export {env} from 'node:process'",
    "type P = import('node:process').Process;",
  ]) assert.deepEqual(moduleReferences(source, "x.ts").issues, [], source);
});

test("router roots cannot contain authored test entrypoints or test support", t => {
  const { put, check } = fixture(t);
  const paths = [
    "apps/customer/app/cart/cart.test.mjs",
    "apps/customer/app/cart/test-cart.tsx",
    "apps/captain/app/(tabs)/tests/support.ts",
    "apps/control-panel/app/(workspace)/catalog/route.spec.ts",
    "apps/merchant/app/cart-test-support.mjs",
  ];
  for (const path of paths) put(path, "export {};");
  const { issues } = check();
  for (const path of paths) assert.ok(issues.some(issue => issue.includes(path) && issue.includes("test source in route root")), path);
});

test("runtime imports and public exports cannot depend on explicitly test-only source", t => {
  const { put, pkg, check } = fixture(t);
  put("apps/customer/app/index.tsx", [
    'import "../tests/fixture";',
    'import "../src/features/cart/cart.test";',
    'export { fixture } from "../src/features/cart/cart-test-support.mjs";',
  ].join("\n"));
  put("apps/customer/tests/fixture.ts", "export const fixture = 1;");
  put("apps/customer/src/features/cart/cart.test.mjs", "export {};");
  put("apps/customer/src/features/cart/cart-test-support.mjs", "export const fixture = 1;");
  put("apps/customer/src/features/cart/cart.ts", "export const cart = 1;");
  put("apps/customer/tests/cart.test.mjs", 'import "../src/features/cart/cart.ts"; import "../src/features/cart/cart-test-support.mjs";');
  put("services/dsh/clients/index.ts", 'import "./private.test.mjs";');
  put("services/dsh/clients/private.test.mjs", "export {};");
  pkg("packages/design-system", "design-system", { ".": "./src/index.ts", "./test": "./src/fixture.test.mjs" });
  put("packages/design-system/src/fixture.test.mjs", "export {};");
  const { issues } = check();
  for (const ref of ["../tests/fixture", "../src/features/cart/cart.test", "../src/features/cart/cart-test-support.mjs", "./private.test.mjs"]) {
    assert.ok(issues.some(issue => issue.includes(ref) && issue.includes("runtime dependency on test source")), ref);
  }
  assert.ok(issues.some(issue => issue.includes("./test") && issue.includes("invalid public export")));
  assert.ok(!issues.some(issue => issue.startsWith("apps/customer/tests/cart.test.mjs:")));
});

test("contains opaque global authority and admits explicit native fixture properties", () => {
  for (const source of [
    "const g = globalThis; g.process.getBuiltinModule(name)",
    "const {process: p} = globalThis; p.getBuiltinModule(name)",
    "globalThis['pro' + 'cess'].getBuiltinModule(name)",
    "globalThis.globalThis.process.getBuiltinModule(name)",
    "globalThis.global.require(name)",
    "const {env, ...rest} = process",
    "const {getBuiltinModule: load} = process",
    "const p = Object.getOwnPropertyDescriptor(globalThis, 'process')",
    "Object.defineProperty(globalThis, key, descriptor)",
    "const p = process.binding(name)",
  ]) {
    assert.ok(moduleReferences(source, "x.mjs").issues.length, source);
    assert.ok(moduleReferences(source, "x.test.mjs", true).issues.length, source);
  }
  assert.ok(moduleReferences("Object.defineProperty(globalThis, 'location', descriptor)", "x.mjs").issues.length);
  for (const source of [
    "const {env: config, argv} = process; const e = config.NODE_ENV;",
    "globalThis.location?.origin",
    "const globalThis = {process: {name: 'local'}}; const g = globalThis;",
    "import {env} from 'node:process'; export {env};",
  ]) assert.deepEqual(moduleReferences(source, "x.mjs").issues, [], source);
  for (const source of [
    "Object.getOwnPropertyDescriptor(globalThis, 'location')",
    "Object.defineProperty(globalThis, 'window', descriptor)",
    "Reflect.deleteProperty(globalThis, 'document')",
    "import {test} from 'node:test'; function fixture(t) { t.mock.method(globalThis, 'fetch', () => {}); } test('fixture', t => fixture(t));",
  ]) assert.deepEqual(moduleReferences(source, "x.test.mjs", true).issues, [], source);
});

test("native fixture authority distinguishes browser state and timer methods from module loaders", () => {
  const file = "fixture.test.mjs";
  const native = 'import {test} from "node:test";';
  const direct = body => native + 'test("fixture", t => {' + body + '});';
  const admitted = [
    ...["fetch","setTimeout","clearTimeout","setInterval","clearInterval","setImmediate","clearImmediate"]
      .map(property => direct('t.mock.method(globalThis, ' + JSON.stringify(property) + ', () => {});')),
    direct('t.test("child", child => {child.mock.method(globalThis,"clearTimeout",()=>{});});'),
    native + 'function fixture(t){t.mock.method(globalThis,"fetch",()=>{});} test("fixture",t=>fixture(t));',
    'import * as native from "node:test"; native.test("fixture", t=>t.mock.method(globalThis,"clearTimeout",()=>{}));',
    'Object.getOwnPropertyDescriptor(globalThis,"location");',
    'Object.defineProperty(globalThis,"fetch",descriptor);',
    'Reflect.deleteProperty(globalThis,"document");',
  ];
  for (const source of admitted) {
    assert.deepEqual(moduleReferences(source,file,true).issues,[],source);
    assert.ok(moduleReferences(source,"runtime.mjs",false).issues.length,source);
  }
  const refused = [
    'const fake={mock:{method(target){return target;}}};fake.mock.method(globalThis,"fetch",()=>{});',
    'function fixture(t){t.mock.method(globalThis,"fetch",()=>{});} fixture(fake);',
    native + 'function fixture(t){t.mock.method(globalThis,"fetch",()=>{});} test("valid",t=>fixture(t));fixture(fake);',
    native + 'export function fixture(t){t.mock.method(globalThis,"fetch",()=>{});}',
    'function test(name,fn){fn(fake)}test("fixture",t=>t.mock.method(globalThis,"clearTimeout",()=>{}));',
    direct('t=fake;t.mock.method(globalThis,"fetch",()=>{});'),
    direct('t.mock.method(globalThis,"require",()=>{});'),
    direct('t.mock.method(globalThis,"module",()=>{});'),
    direct('t.mock.method(globalThis,key,()=>{});'),
    direct('t.mock.method(globalThis,"location",()=>{});'),
    'Object.defineProperty(globalThis,"clearTimeout",descriptor);',
    'Object.getOwnPropertyDescriptor(globalThis,"process");',
    'Object.defineProperty(globalThis,"location",descriptor,other);',
  ];
  for (const source of refused) assert.ok(moduleReferences(source,file,true).issues.length,source);
});

test("explicit fixture roles never become runtime modules, exports or native routes", t => {
  const { put, pkg, check } = fixture(t);
  const refs = ["cart-recovery-fixture.mjs", "cart-recovery-fixture", "fixture.ts", "receipt.fixture.web.ts", "fixtures/sample.ts"];
  for (const name of refs.filter(name => name !== "cart-recovery-fixture")) {
    put("apps/customer/src/features/cart/" + name, "export const sample = 1;");
  }
  put("apps/customer/app/index.tsx", refs.map(name => 'import "../src/features/cart/' + name + '";').join("\n"));
  put("apps/customer/app/cart-fixture.tsx", "export default function Fixture(){return null}");
  put("apps/customer/src/features/cart/cart.test.mjs", 'import "./cart-recovery-fixture.mjs";');
  put("services/dsh/clients/owner-fixture.ts", "export const sample = 1;");
  put("services/dsh/clients/index.ts", 'export {sample} from "./owner-fixture";');
  pkg("packages/design-system", "design-system", { ".": "./src/index.ts", "./sample": "./src/theme-fixture.ts" });
  put("packages/design-system/src/theme-fixture.ts", "export const sample = 1;");
  const { issues } = check();
  for (const name of refs) assert.ok(issues.some(issue => issue.includes("[" + "../src/features/cart/" + name + "]") &&
    issue.includes("runtime dependency on test source")), name);
  assert.ok(issues.some(issue => issue.includes("cart-fixture.tsx") && issue.includes("test source in route root")));
  assert.ok(issues.some(issue => issue.includes("./owner-fixture") && issue.includes("runtime dependency on test source")));
  assert.ok(issues.some(issue => issue.includes("./sample") && issue.includes("invalid public export")));
  assert.ok(!issues.some(issue => issue.startsWith("apps/customer/src/features/cart/cart.test.mjs:")));
});
