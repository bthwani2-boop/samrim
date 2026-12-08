import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { easBuildIssues, resolvedConfigIssues, verifyApplicationIdentities } from "./verify-app-identity.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const app = "apps/customer/";
const inputs = [
  "governance/platform.md",
  "packages/design-system/package.json",
  "packages/expo-experience/package.json",
  "apps/control-panel/package.json",
  "apps/control-panel/next.config.mjs",
  ...["mobile.config.json", "package.json", "app.config.ts", ".easignore", "metro.config.cjs", "app/_layout.tsx",
    "assets/icon.png", "assets/adaptive-icon.png", "assets/splash-icon.png", "app/(tabs)/index.tsx", "app/(tabs)/_layout.tsx"].map(path => app + path),
];

// Exercise the original source guard with isolated copies of admitted inputs.
function withFixture(run, extra = []) {
  const base = mkdtempSync(join(tmpdir(), "bthwani-mobile-admission-"));
  try {
    for (const path of [...inputs, ...extra]) {
      const target = join(base, path);
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(join(root, path), target);
    }
    return run(base);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}
function rejects(change, expected) {
  withFixture(base => {
    change(base);
    assert.throws(() => verifyApplicationIdentities(["customer"], base), expected);
  });
}
function replace(old, next) {
  return text => {
    assert.ok(text.includes(old), "Missing regression fixture input: " + old);
    return text.replace(old, next);
  };
}
function mutate(path, change, expected) {
  rejects(base => {
    const target = join(base, path);
    writeFileSync(target, change(readFileSync(target, "utf8")));
  }, expected);
}
function json(path, change, expected) {
  mutate(path, text => {
    const value = JSON.parse(text);
    change(value);
    return JSON.stringify(value);
  }, expected);
}
test("native guard rejects invalid selections and CLI arguments", () => {
  for (const selected of [[], ["unknown"], ["customer", "customer"]])
    assert.throws(() => verifyApplicationIdentities(selected), /Unknown or duplicate mobile surface/);
  for (const args of [["--app"], ["--wrong", "customer"], ["--app", "unknown"]]) {
    const result = spawnSync(process.execPath, ["tools/mobile/verify-app-identity.mjs", ...args],
      { cwd: root, encoding: "utf8", timeout: 30000 });
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Usage: node tools\/mobile\/verify-app-identity/);
  }
});
test("Expo Router entry is admitted from the native package main", () => {
  for (const main of [undefined, null, "", "index.js", "./index.js", "expo/AppEntry", "./unrelated.js"])
    json(app + "package.json", pkg => {
      if (main === undefined) delete pkg.main;
      else pkg.main = main;
    }, /must use direct Expo Router entry/);
});
test("retired entry wrappers cannot be reintroduced", () => {
  rejects(base => writeFileSync(join(base, app, "index.js"), 'import "expo-router/entry";'), /retired Expo entry wrapper/);
});
test("app config delegates all renderer configuration to its registered owner", () => {
  for (const [change, expected] of [
    [text => "/*\n" + text + "\n*/\nexport default {};", /app config must contain only its owner import and default export/],
    [text => text + "\nconst unexpected = true;", /app config must contain only its owner import and default export/],
    [replace('defineBthwaniExpoApp("customer", { locationMode: "foreground", maps: true, web: true })', 'defineBthwaniExpoApp("customer")'), /native config must use its registered owner/],
    [replace("../../tools/mobile/define-bthwani-expo-app.cjs", "./foreign-config"), /native config must/],
    [replace("import { defineBthwaniExpoApp }", "import type { defineBthwaniExpoApp }"), /native config must/],
    [replace("import { defineBthwaniExpoApp }", "import { type defineBthwaniExpoApp }"), /native config must/],
    [replace("import { defineBthwaniExpoApp }", "import { unrelated as defineBthwaniExpoApp }"), /native config must/],
    [replace('defineBthwaniExpoApp("customer"', 'defineBthwaniExpoApp("merchant"'), /native config must/],
    [replace('{ locationMode: "foreground", maps: true, web: true }', "null"), /native config must/],
    [replace("export default defineBthwaniExpoApp", "export default otherFactory"), /native config must/],
    [replace('export default defineBthwaniExpoApp("customer", { locationMode: "foreground", maps: true, web: true });',
      'export default { ...defineBthwaniExpoApp("customer", { locationMode: "foreground", maps: true, web: true }), web: { bundler: "metro", output: "server" } };'), /native config must use its registered owner/],
    [replace('locationMode: "foreground"', 'locationMode: "background"'), /protected native configuration options changed/],
    [replace("maps: true", "maps: false"), /protected native configuration options changed/],
    [replace("maps: true", "maps: true, maps: true"), /unadmitted app option/],
    [replace("web: true", "web: false"), /protected native configuration options changed/],
  ]) mutate(app + "app.config.ts", change, expected);
});
test("Metro preserves native defaults and watches only application dependencies", () => {
  const valid = readFileSync(join(root, app, "metro.config.cjs"), "utf8");
  for (const invalid of [
    "", "module.exports = {};", valid.replace("module.exports =", "// module.exports ="),
    valid.replace("const ", "let "),
    valid.replace("{ getDefaultConfig }", "{ getDefaultConfig, other }"),
    valid.replace('require("expo/metro-config")', 'load("expo/metro-config")'),
    valid.replace('require("node:path")', 'require("other")'),
    valid.replace("module.exports =", "module.exports +="),
    valid.replace("module.exports", 'module["exports"]'),
    valid.replace("getDefaultConfig(__dirname)", "other(__dirname)"),
    valid.replace("getDefaultConfig(__dirname)", "getDefaultConfig()"),
    valid.replace("getDefaultConfig(__dirname)", 'getDefaultConfig("dir")'),
    valid.replace("watchFolders:", "other:"),
    valid.replace("../../packages", "../../node_modules"),
    valid.replace("../../services/dsh/clients", "../../services/dsh"),
    valid.replace('    resolve(__dirname, "../../services/wlt/clients"),', ""),
  ]) mutate(app + "metro.config.cjs", () => invalid, /must preserve native Expo Metro defaults and scoped watch roots/);
});
test("Operator Next config cannot install a second resolver or forwarding authority", () => {
  const name = "apps/control-panel/next.config.mjs";
  const valid = readFileSync(join(root, name), "utf8");
  const req = createRequire(join(root, "apps/control-panel/package.json"));
  const { configSchema } = req("next/dist/server/config-schema");
  assert.equal(configSchema.safeParse({ turbopack: { resolveAlias: { "@bthwani/identity": "./synthetic" } } }).success, true);
  for (const entry of [
    'turbopack: { resolveAlias: { "@bthwani/identity": "./synthetic" } },',
    'webpack(config) { return config; },',
    'async rewrites() { return []; },',
    '...{},',
    '["turbopack"]: {},',
    'poweredByHeader: false,',
  ]) mutate(name, () => valid.replace("poweredByHeader: false,", entry + "\n  poweredByHeader: false,"), /Operator must preserve native Next configuration/);
  for (const invalid of [
    valid + "\nnextConfig.turbopack = {};",
    valid.replace("return [", "const alternate = []; return ["),
    valid.replace("export default nextConfig;", "export default {};"),
  ]) mutate(name, () => invalid, /Operator must preserve native Next configuration/);
});

test("native renderer selection cannot shadow the admitted configuration file", () => {
  const nextRequire = createRequire(join(root, "apps/control-panel/package.json"));
  const { CONFIG_FILES } = nextRequire("next/dist/shared/lib/constants");
  const base = mkdtempSync(join(tmpdir(), "bthwani-renderer-selection-"));
  try {
    // Native Next config loading installs process-level hooks. Use a child
    // with disposable source and no inherited owner or credential variables.
    const source = `
      import assert from "node:assert/strict";
      import { createRequire } from "node:module";
      import { mkdirSync, writeFileSync } from "node:fs";
      import { join } from "node:path";
      const base = process.argv[1];
      const metroRequire = createRequire(createRequire(join(process.cwd(), "apps/customer/package.json")).resolve("expo/metro-config"));
      const { resolveConfig } = metroRequire("metro-config");
      const nextRequire = createRequire(join(process.cwd(), "apps/control-panel/package.json"));
      const { PHASE_DEVELOPMENT_SERVER } = nextRequire("next/dist/shared/lib/constants");
      const loadNext = nextRequire("next/dist/server/config").default;
      writeFileSync(join(base, "metro.config.cjs"), 'module.exports={marker:"canonical"}');
      assert.equal((await resolveConfig(undefined, base)).filepath, join(base, "metro.config.cjs"));
      writeFileSync(join(base, "metro.config.js"), 'module.exports={marker:"alternate"}');
      assert.equal((await resolveConfig(undefined, base)).config.marker, "alternate");
      writeFileSync(join(base, "next.config.mjs"), "export default {poweredByHeader:false}");
      assert.equal((await loadNext(PHASE_DEVELOPMENT_SERVER, base, { silent: true })).configFileName, "next.config.mjs");
      const alternate = join(base, "alternate");
      mkdirSync(alternate);
      writeFileSync(join(alternate, "next.config.mjs"), "export default {poweredByHeader:false}");
      writeFileSync(join(alternate, "next.config.js"), "module.exports={poweredByHeader:true}");
      assert.equal((await loadNext(PHASE_DEVELOPMENT_SERVER, alternate, { silent: true })).configFileName, "next.config.js");
    `;
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(?:PATH|PATHEXT|SYSTEMROOT|SYSTEMDRIVE|COMSPEC|WINDIR|TEMP|TMP|TMPDIR|HOME|USERPROFILE|LOCALAPPDATA|APPDATA|LANG|LC_ALL)$/i.test(key)));
    const proof = spawnSync(process.execPath, ["--input-type=module", "-e", source, base], { cwd: root, env: { ...env, NEXT_TELEMETRY_DISABLED: "1" }, encoding: "utf8", timeout: 30000 });
    assert.ifError(proof.error);
    assert.equal(proof.status, 0, proof.stderr);
  } finally { rmSync(base, { recursive: true, force: true }); }
  const extensions = ["js", "cjs", "mjs", "json", "ts", "cts", "mts"];
  for (const path of ["metro.config", ".config/metro"].flatMap(prefix => extensions.map(ext => prefix + "." + ext)).filter(path => path !== "metro.config.cjs")) {
    rejects(base => {
      const target = join(base, app, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, "{}\n");
    }, /alternate native Metro configuration/);
  }
  json(app + "package.json", pkg => { pkg.metro = {}; }, /alternate native Metro configuration/);
  for (const path of CONFIG_FILES.filter(path => path !== "next.config.mjs")) {
    rejects(base => writeFileSync(join(base, "apps/control-panel", path), "export default {};"), /alternate native Next configuration/);
  }
});

test("actual Metro configs keep shared source watch coverage without crawling the dependency store", () => {
  for (const name of ["customer", "merchant", "captain"]) {
    const base = join(root, "apps", name);
    const config = createRequire(join(base, "package.json"))("./metro.config.cjs");
    const expected = [join(root, "packages"), join(root, "services/dsh/clients"), join(root, "services/identity/clients")];
    expected.push(join(root, "services/wlt/clients"));
    assert.deepEqual(config.watchFolders, expected);
    assert.equal(config.projectRoot, base);
  }
});
test("appearance requires the shared factory, persistent key and native storage", () => {
  for (const [change, expected] of [
    [text => "/*\n" + text + "\n*/\nexport default null;", /shared appearance owner/],
    [replace('from "@bthwani/expo-experience/appearance"', 'from "./other"'), /shared appearance owner/],
    [replace("export default createMobileAppearanceRoot(", "export default other("), /shared appearance owner/],
    [replace('"bthwani.stage4.customer.theme"', '"other"'), /preference key changed/],
    [replace('from "expo-secure-store"', 'from "./other"'), /persistent native appearance storage/],
    [replace("SecureStore.getItemAsync,", "other.getItemAsync,"), /persistent native appearance storage/],
    [replace("SecureStore.setItemAsync,", "SecureStore.getItemAsync,"), /persistent native appearance storage/],
    [replace("SecureStore.getItemAsync,", 'SecureStore["getItemAsync"],'), /persistent native appearance storage/],
    [replace("SecureStore.getItemAsync,", "null,"), /persistent native appearance storage/],
    [replace("SecureStore.setItemAsync,", ""), /shared appearance owner/],
  ]) mutate(app + "app/_layout.tsx", change, expected);
});
test("archive admission rejects missing, commented, indented or re-included credential rules", () => {
  const pattern = "**/credentials.json";
  for (const change of [text => text + "\n!" + pattern + "\n", replace(pattern, " " + pattern),
    replace(pattern, "# " + pattern), replace(pattern, "")])
    mutate(app + ".easignore", change, /EAS archive must exclude/);
});
test("package and route admission rejects missing or duplicated owners", () => {
  for (const [change, expected] of [
    [pkg => { pkg.name = "other"; }, /Expected values/],
    [pkg => { pkg.private = false; }, /Expected values/],
    [pkg => { pkg.type = "module"; }, /CommonJS package semantics/],
    [pkg => { pkg.dependencies.expo = null; }, /missing native renderer/],
    [pkg => { pkg.dependencies["react-native"] = null; }, /missing native renderer/],
    [pkg => { pkg.dependencies["expo-router"] = null; }, /missing native renderer/],
    [pkg => { pkg.dependencies["@bthwani/expo-experience"] = "other"; }, /Expected values/],
  ]) json(app + "package.json", change, expected);
  for (const [path, action, expected] of [
    ["app/(tabs)/index.tsx", "delete", /Missing app entry/],
    ["app/(tabs)/_layout.tsx", "delete", /Customer Tabs missing/],
    ["app/index.tsx", "add", /Duplicated Customer/],
    ["app/foundation.tsx", "add", /Retired demo route/],
    ["metro.config.cjs", "directory", /non-regular source/],
    ["mobile.config.json", "delete", /non-regular source/],
  ]) rejects(base => {
    const target = join(base, app, path);
    if (action === "add") writeFileSync(target, "export default null;");
    else {
      rmSync(target);
      if (action === "directory") mkdirSync(target);
    }
  }, expected);
});
test("native assets must have a valid square PNG header of at least 512 pixels", () => {
  for (const [change, expected] of [
    [() => Buffer.alloc(10), /Empty native PNG/],
    [png => { png[0] = 0; return png; }, /Invalid PNG:/],
    [png => { png.writeUInt32BE(12, 8); return png; }, /Invalid PNG header length/],
    [png => { png.write("FAKE", 12); return png; }, /Missing PNG header/],
    [png => { png.writeUInt32BE(513, 20); return png; }, /square and at least 512px/],
    [png => { png.writeUInt32BE(511, 16); png.writeUInt32BE(511, 20); return png; }, /square and at least 512px/],
  ]) rejects(base => {
    const target = join(base, app, "assets/icon.png");
    writeFileSync(target, change(readFileSync(target)));
  }, expected);
});
test("shared presentation and Operator owners reject retired exports and paths", () => {
  for (const [path, change, expected] of [
    ["packages/design-system/package.json", pkg => { pkg.exports["./theme"] = "other"; }, /Expected values/],
    ["packages/design-system/package.json", pkg => { pkg.exports["./web/css-projection"] = "other"; }, /Expected values/],
    ["packages/expo-experience/package.json", pkg => { pkg.exports["./appearance"] = "other"; }, /Expected values/],
    ["packages/expo-experience/package.json", pkg => { pkg.exports["./preview"] = "other"; }, /Retired presentation probe/],
    ["packages/expo-experience/package.json", pkg => { pkg.dependencies["@bthwani/design-system"] = "other"; }, /Expected values/],
    ["apps/control-panel/package.json", pkg => { pkg.name = "other"; }, /Expected values/],
    ["apps/control-panel/package.json", pkg => { pkg.private = false; }, /Expected values/],
    ["apps/control-panel/package.json", pkg => { delete pkg.dependencies.antd; }, /Operator renderer dependencies missing/],
    ["apps/control-panel/package.json", pkg => { delete pkg.dependencies.next; }, /Operator renderer dependencies missing/],
  ]) json(path, change, expected);
  rejects(base => mkdirSync(join(base, "packages/design-system/src/tokens"), { recursive: true }), /Retired presentation path/);
});
test("source admission rejects hard links, redirected parents and invalid UTF-8", () => {
  rejects(base => linkSync(join(base, app, "metro.config.cjs"), join(base, "synthetic-link.js")), /Missing or non-regular source/);
  rejects(base => {
    const original = join(base, app, "assets");
    const target = join(base, "synthetic-assets");
    renameSync(original, target);
    symlinkSync(target, original, "junction");
  }, /Missing or non-regular source/);
  for (const path of ["metro.config.cjs", "app/(tabs)/index.tsx", "app/(tabs)/_layout.tsx"]) {
    rejects(base => {
      const target = join(base, app, path);
      writeFileSync(target, Buffer.concat([readFileSync(target), Buffer.from("\n// "), Buffer.from([255]), Buffer.from("\n")]));
    }, /encoded data was not valid|invalid utf-8/i);
  }
});
test("canonical source and native evaluated Expo configurations admit all registered apps", () => {
  assert.equal(verifyApplicationIdentities(), 3);
});
function resolvedFixture(name) {
  const manifest = JSON.parse(readFileSync(join(root, "apps", name, "mobile.config.json"), "utf8"));
  return { manifest, config: {
    slug: manifest.slug, scheme: manifest.scheme, owner: manifest.owner, name: manifest.name, version: manifest.version,
    android: { package: manifest.androidPackage }, ios: { bundleIdentifier: manifest.iosBundleIdentifier },
    extra: { eas: { projectId: manifest.projectId }, appKey: manifest.slug, sourceRepo: "samrim" },
    updates: { url: "https://u.expo.dev/" + manifest.projectId }, runtimeVersion: { policy: "appVersion" },
    platforms: ["ios", "android", "web"],
    icon: "./assets/icon.png",
    web: { bundler: "metro", output: "single", favicon: "./assets/icon.png" },
    plugins: [["expo-localization", { supportedLocales: { ios: ["ar"], android: ["ar"] },
      forcesRTL: true, allowDynamicLocaleChangesAndroid: false }]],
  } };
}
test("resolved identity rejects contract drift and malformed configuration", () => {
  for (const name of ["customer", "merchant", "captain"]) {
    const { manifest, config } = resolvedFixture(name);
    assert.deepEqual(resolvedConfigIssues(name, manifest, config), []);
  }
  const { manifest, config } = resolvedFixture("customer");
  assert.match(resolvedConfigIssues("unknown", manifest, config).join("; "), /unknown surface/);
  assert.match(resolvedConfigIssues("customer", null, config).join("; "), /invalid resolved configuration/);
  assert.match(resolvedConfigIssues("customer", manifest, null).join("; "), /invalid resolved configuration/);
  assert.match(resolvedConfigIssues("customer", { ...manifest, slug: "other" }, config).join("; "), /registered manifest identity drift/);
  for (const [change, expected] of [
    [c => { c.android = null; }, /Android identity drift/],
    [c => { c.ios = null; }, /iOS identity drift/],
    [c => { c.extra = null; }, /EAS project drift/],
    [c => { c.extra.eas = null; }, /EAS project drift/],
    [c => { c.updates = null; }, /EAS update project drift/],
    [c => { c.entryPoint = "./index.js"; }, /duplicate Expo entryPoint override/],
    [c => { c.runtimeVersion = { policy: "nativeVersion" }; }, /runtime policy drift/],
    [c => { c.platforms = null; }, /unapproved presentation platform/],
    [c => { c.platforms = ["ios", "android", "android"]; }, /unapproved presentation platform/],
    [c => { c.web = null; }, /approved renderer/],
    [c => { c.web.output = "static"; }, /approved renderer/],
    [c => { c.web.bundler = "webpack"; }, /approved renderer/],
    [c => { c.web.extra = true; }, /approved renderer/],
    [c => { delete c.web.favicon; }, /registered app icon/],
    [c => { c.web.favicon = "./assets/other.png"; }, /registered app icon/],
    [c => { c.icon = "./assets/other.png"; c.web.favicon = c.icon; }, /registered app icon/],
    [c => { c.plugins = null; }, /invalid plugins list/],
    [c => { c.plugins = []; }, /exactly one canonical/],
    [c => { c.plugins.push(c.plugins[0]); }, /exactly one canonical/],
    [c => { c.plugins = ["expo-localization"]; }, /invalid localization plugin tuple/],
    [c => { c.plugins[0][1].supportedLocales = null; }, /unapproved localization options/],
    [c => { c.plugins[0][1].supportedLocales.ios = ["en"]; }, /iOS Arabic locale missing/],
    [c => { c.plugins[0][1].supportedLocales.android = []; }, /Android Arabic locale missing/],
    [c => { c.plugins[0][1].forcesRTL = false; }, /native RTL must be forced/],
    [c => { c.plugins[0][1].allowDynamicLocaleChangesAndroid = true; }, /unexpected Android runtime locale switching/],
  ]) {
    const value = structuredClone(config);
    change(value);
    assert.match(resolvedConfigIssues("customer", manifest, value).join("; "), expected);
  }
  for (const name of ["customer", "merchant", "captain"]) {
    const { manifest, config } = resolvedFixture(name);
    config.web.output = "server";
    assert.match(resolvedConfigIssues(name, manifest, config).join("; "), /approved renderer/);
  }
});
test("Customer CSR retains every existing route title without server metadata or renderer", () => {
  const folder = join(root, "apps", "customer", "app");
  const routes = readdirSync(folder, { recursive: true }).map(name => name.replaceAll("\\", "/"))
    .filter(name => name.endsWith(".tsx") && !/(^|\/)[_+][^/]+\.tsx$/.test(name));
  assert.equal(routes.length, 17);
  for (const route of routes) {
    const source = readFileSync(join(folder, route), "utf8");
    assert.doesNotMatch(source, /generateMetadata|expo-router\/server/, route);
    if (route === "home.tsx") assert.match(source, /<Redirect href="\/" \/>/, route);
    else assert.match(source, /<WebDocumentTitle title=\{pageTitle\}/, route);
  }
  assert.ok(!existsSync(join(folder, "+html.tsx")));
  assert.ok(!existsSync(join(folder, "+middleware.ts")));
  assert.ok(!existsSync(join(root, "packages/expo-experience/src/web-document.tsx")));
});

test("Merchant SPA routes retain their client titles without server metadata or middleware", () => {
  const folder = join(root, "apps", "merchant", "app");
  const titles = new Set();
  const routes = readdirSync(folder, { recursive: true }).map(name => name.replaceAll("\\", "/"))
    .filter(name => name.endsWith(".tsx") && !/(^|\/)[_+][^/]+\.tsx$/.test(name));
  assert.ok(routes.includes("index.tsx") && routes.includes("apply.tsx") && routes.includes("home.tsx"));
  for (const route of routes) {
    const source = readFileSync(join(folder, route), "utf8");
    const title = source.match(/const pageTitle = "([^"]+)";/)?.[1];
    assert.ok(title && !titles.has(title), route + ": unique descriptive title");
    titles.add(title);
    assert.match(source, /<WebDocumentTitle title=\{pageTitle\} \/>/, route);
    assert.doesNotMatch(source, /generateMetadata|expo-router\/server/, route);
  }
  assert.ok(!existsSync(join(folder, "+middleware.ts")));
  assert.ok(!existsSync(join(folder, "+html.tsx")));
});

test("EAS profile validation rejects malformed and unapproved build overrides", () => {
  const config = JSON.parse(readFileSync(join(root, "apps/customer/eas.json"), "utf8"));
  assert.deepEqual(easBuildIssues("customer", config), []);
  assert.match(easBuildIssues("unknown", config).join("; "), /invalid EAS configuration/);
  assert.match(easBuildIssues("customer", null).join("; "), /invalid EAS configuration/);
  for (const [change, expected] of [
    [c => { c.extra = true; }, /unapproved EAS top-level/],
    [c => { c.build = {}; }, /unapproved EAS build profile/],
    [c => { c.build.base = null; }, /remote toolchain mismatch/],
    [c => { c.build.base.pnpm = "0.0.0"; }, /remote toolchain mismatch/],
    [c => { c.build.base.env = {}; }, /base environment override/],
    [c => { c.build.development = null; }, /development profile override/],
    [c => { c.build.development.extends = "other"; }, /must inherit the pinned base/],
    [c => { c.build.development.channel = "other"; }, /development EAS environment/],
    [c => { c.build.development.developmentClient = false; }, /enable the Expo development client/],
    [c => { c.build.development.android = null; }, /internally installable APK/],
    [c => { c.build["ios-simulator"].env = {}; }, /iOS simulator must inherit/],
  ]) {
    const value = structuredClone(config);
    change(value);
    assert.match(easBuildIssues("customer", value).join("; "), expected);
  }
  const base = mkdtempSync(join(tmpdir(), "bthwani-eas-pin-"));
  try {
    writeFileSync(join(base, ".node-version"), "latest");
    writeFileSync(join(base, "package.json"), "{}");
    assert.throws(() => easBuildIssues("customer", config, base), /Missing exact Node pin/);
    writeFileSync(join(base, ".node-version"), "24.0.0");
    assert.throws(() => easBuildIssues("customer", config, base), /Missing exact pnpm pin/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
test("native Expo evaluation fails closed and recovers when its required source is restored", () => {
  const theme = "packages/design-system/theme.css";
  withFixture(base => {
    const appFolder = join(base, app);
    const packageJson = JSON.parse(readFileSync(join(appFolder, "package.json"), "utf8"));
    const dependencies = Object.keys({ ...packageJson.dependencies, ...packageJson.devDependencies });
    const links = [];
    try {
      // Use the existing locked, installed packages, never install or modify them.
      // Link their resolved directories individually: pnpm's relative links
      // cannot be copied across filesystem roots.
      for (const name of dependencies) {
        const target = join(appFolder, "node_modules", name);
        mkdirSync(dirname(target), { recursive: true });
        symlinkSync(realpathSync(join(root, app, "node_modules", name)), target, "junction");
        links.push(target);
      }
      assert.equal(verifyApplicationIdentities(["customer"], base), 1);
      rmSync(join(base, theme));
      assert.throws(() => verifyApplicationIdentities(["customer"], base),
        /customer: native Expo public configuration resolution failed/);
      copyFileSync(join(root, theme), join(base, theme));
      assert.equal(verifyApplicationIdentities(["customer"], base), 1);
    } finally {
      // Explicitly unlink only the fixture's links before recursive cleanup.
      for (const path of links.reverse()) unlinkSync(path);
    }
  }, ["pnpm-lock.yaml", "package.json", ".node-version",
    "tools/mobile/define-bthwani-expo-app.cjs", theme, app + "eas.json"]);
});

test("Merchant legacy entry URLs use native redirects, never render an unscoped registration component", () => {
  const require = createRequire(import.meta.url);
  const { defineBthwaniExpoApp } = require("./define-bthwani-expo-app.cjs");
  const config = defineBthwaniExpoApp("merchant", { cameraMode: "barcode", maps: true, web: true });
  const router = config.plugins.filter(plugin => Array.isArray(plugin) && plugin[0] === "expo-router");
  assert.equal(router.length, 1);
  const redirects = router[0][1].redirects;
  assert.deepEqual(redirects, [
    { source: "/activate", destination: "/", methods: ["GET", "HEAD"] },
    { source: "/setup", destination: "/", methods: ["GET", "HEAD"] },
  ]);
  const app = join(root, "apps/merchant/app");
  for (const name of ["activate", "setup"]) assert.equal(existsSync(join(app, name + ".tsx")), false);
  const keys = readdirSync(app, { recursive: true }).filter(name => /[.]tsx?$/.test(name))
    .map(name => "./" + name.replaceAll("\\", "/"));
  const context = Object.assign(() => { throw new Error("Route modules must not be evaluated"); }, { keys: () => [...keys] });
  const appRequire = createRequire(join(root, "apps/merchant/package.json"));
  const { getRoutes } = appRequire("expo-router/build/getRoutes");
  for (const platform of ["android", "web"]) {
    const tree = getRoutes(context, { platform, redirects, preserveRedirectAndRewrites: true,
      ignoreEntryPoints: true, internal_stripLoadRoute: true });
    for (const name of ["activate", "setup"]) {
      const node = tree.children.find(route => route.route === name);
      assert.equal(node?.type, "redirect");
      assert.equal(node.destinationContextKey, "./index.tsx");
    }
    assert.ok(tree.children.some(route => route.route === "index" && route.type === "route"));
  }
});
