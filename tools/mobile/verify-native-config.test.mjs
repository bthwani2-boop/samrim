import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const require = createRequire(import.meta.url);
const fs = require("node:fs");
const { defineBthwaniExpoApp } = require("./define-bthwani-expo-app.cjs");

const apps = [
  ["customer", "customer", "com.bthwani.customer", "9b97c906-0dfc-4cf7-8d2b-079593523dc7"],
  ["merchant", "merchant", "com.bthwani.merchant", "c56092bf-d41b-4944-a28c-de227b3d8e8a"],
  ["app-captain", "app-captain", "com.bthwani.captain", "7efa39e1-895f-44d7-a597-d613c79297b6"],
];

for (const [key, slug, packageName, easId] of apps) {
  test(`${key} uses its registered native and EAS identity without mock APIs`, () => {
    const value = defineBthwaniExpoApp(key, { web: true });
    assert.equal(value.slug, slug);
    assert.equal(value.android.package, packageName);
    assert.equal(value.ios.bundleIdentifier, packageName);
    assert.equal(value.extra.eas.projectId, easId);
    assert.equal(value.extra.sourceRepo, "samrim");
    assert.deepEqual(value.platforms, ["ios", "android", "web"]);
    assert.deepEqual(value.web, { bundler: "metro", output: key === "customer" ? "server" : "single", favicon: value.icon });
    assert.equal(value.updates.url, `https://u.expo.dev/${easId}`);
    assert.equal(value.runtimeVersion.policy, "appVersion");
    assert.ok(!Object.hasOwn(value, "entryPoint"), "package main is the only Expo entry owner");
    assert.ok(value.plugins.some(p => p === "expo-router" || (Array.isArray(p) && p[0] === "expo-router")));
    for (const plugin of ["expo-asset", "expo-font", "expo-image", "expo-status-bar", "expo-video"]) {
      assert.ok(value.plugins.includes(plugin), key + " missing SDK58 config plugin " + plugin);
    }
    assert.ok(!value.plugins.some(p => Array.isArray(p) && p[0] === "react-native-maps"));
  });
}

test("isolated native config rejects missing owner sources and retains optional asset behavior", () => {
  const base = mkdtempSync(join(tmpdir(), "bthwani-expo-config-source-"));
  const relative = "tools/mobile/define-bthwani-expo-app.cjs";
  const entry = join(base, relative);
  const css = join(base, "packages/design-system/theme.css");
  const manifest = join(base, "apps/customer/mobile.config.json");
  try {
    for (const folder of ["tools/mobile", "packages/design-system", "apps/customer"])
      mkdirSync(join(base, folder), { recursive: true });
    copyFileSync(new URL("./define-bthwani-expo-app.cjs", import.meta.url), entry);
    const theme = fs.readFileSync(new URL("../../packages/design-system/theme.css", import.meta.url), "utf8");
    writeFileSync(css, theme.replaceAll("--surface-warm:", "--missing-surface-warm:"));
    assert.throws(() => require(entry), /Missing --surface-warm/);
    writeFileSync(css, theme);
    const { defineBthwaniExpoApp: define } = require(entry);
    assert.throws(() => define("customer"), /Missing app-owned mobile config/);
    copyFileSync(new URL("../../apps/customer/mobile.config.json", import.meta.url), manifest);
    const config = define("customer");
    assert.equal(config.icon, undefined);
    assert.equal(config.android.adaptiveIcon, undefined);
    assert.ok(config.plugins.includes("expo-splash-screen"));
    assert.ok(!Object.hasOwn(config, "entryPoint"));
  } finally {
    delete require.cache[entry];
    rmSync(base, { recursive: true, force: true });
  }
});
test("native config rejects unadmitted app and unsafe option values", () => {
  assert.throws(() => defineBthwaniExpoApp("app-unknown"), /UNKNOWN_EXPO_SURFACE/);
  assert.throws(() => defineBthwaniExpoApp("app-client"), /UNKNOWN_EXPO_SURFACE/);
  assert.throws(() => defineBthwaniExpoApp("app-partner"), /UNKNOWN_EXPO_SURFACE/);
  assert.throws(() => defineBthwaniExpoApp("customer", { locationMode: "always" }), /Invalid locationMode/);
  assert.throws(() => defineBthwaniExpoApp("merchant", { cameraMode: "unknown" }), /Invalid cameraMode/);
});

test("native permissions differ between delivery captain and customer", () => {
  const customer = defineBthwaniExpoApp("customer", { locationMode: "foreground", cameraMode: "barcode" });
  const captain = defineBthwaniExpoApp("app-captain", { locationMode: "background" });
  assert.ok(customer.android.blockedPermissions.includes("android.permission.WRITE_CONTACTS"));
  assert.ok(!captain.android.blockedPermissions?.includes("android.permission.WRITE_CONTACTS"));
  assert.deepEqual(customer.platforms, ["ios", "android"]);
  assert.deepEqual(captain.platforms, ["ios", "android"]);
});

test("remote Android build fails closed for missing maps/Firebase or mismatched Firebase app", () => {
  const folder = mkdtempSync(join(tmpdir(), "bthwani-eas-synthetic-"));
  const names = [
    "EAS_BUILD", "EAS_BUILD_PLATFORM", "BTHWANI_SECRETS_ROOT",
    "GOOGLE_MAPS_ANDROID_API_KEY_CUSTOMER", "GOOGLE_MAPS_ANDROID_API_KEY",
    "GOOGLE_MAPS_IOS_API_KEY_MERCHANT", "GOOGLE_SERVICES_JSON", "BTHWANI_ENFORCE_NATIVE_KEYS",
  ];
  const originals = Object.fromEntries(names.map(name => [name, process.env[name]]));
  try {
    for (const name of names) delete process.env[name];
    process.env.EAS_BUILD = "true";
    process.env.EAS_BUILD_PLATFORM = "android";
    process.env.BTHWANI_SECRETS_ROOT = folder;
    assert.throws(
      () => defineBthwaniExpoApp("customer", { maps: true, locationMode: "foreground" }),
      /Missing approved Google Maps API keys/
    );
    process.env.GOOGLE_MAPS_ANDROID_API_KEY_CUSTOMER = "synthetic-android-key";
    process.env.GOOGLE_MAPS_IOS_API_KEY_CUSTOMER = "synthetic-ios-key";
    assert.throws(
      () => defineBthwaniExpoApp("customer", { maps: true, locationMode: "foreground" }),
      /Missing GOOGLE_SERVICES_JSON EAS file secret/
    );
    process.env.GOOGLE_SERVICES_JSON = join(folder, "missing-firebase.json");
    assert.throws(
      () => defineBthwaniExpoApp("customer", { maps: true, locationMode: "foreground" }),
      /Missing GOOGLE_SERVICES_JSON EAS file secret/
    );
    const directory = join(folder, "firebase-directory-not-file");
    mkdirSync(directory);
    process.env.GOOGLE_SERVICES_JSON = directory;
    assert.throws(
      () => defineBthwaniExpoApp("customer", { maps: true, locationMode: "foreground" }),
      error => error.message === "Missing GOOGLE_SERVICES_JSON EAS file secret for customer"
    );
    const file = join(folder, "synthetic-google-services.json");
    process.env.GOOGLE_SERVICES_JSON = file;
    writeFileSync(file, "{invalid-json", "utf8");
    assert.throws(
      () => defineBthwaniExpoApp("customer", { maps: true, locationMode: "foreground" }),
      /Invalid GOOGLE_SERVICES_JSON/
    );
    writeFileSync(file, JSON.stringify({client: [{client_info: {android_client_info: {package_name: "com.other.app"}}}]}));
    assert.throws(
      () => defineBthwaniExpoApp("customer", { maps: true, locationMode: "foreground" }),
      /GOOGLE_SERVICES_JSON Android package mismatch/
    );
    writeFileSync(file, JSON.stringify({
      project_info: { project_id: "bthwani-platform", project_number: "663095381335" },
      client: [{client_info: {android_client_info: {package_name: "com.bthwani.customer"}}}],
    }));
    const config = defineBthwaniExpoApp("customer", { maps: true, locationMode: "foreground" });
    assert.equal(config.android.googleServicesFile, file);
    assert.ok(config.plugins.some(plugin => Array.isArray(plugin) && plugin[0] === "react-native-maps"));
    for (const wrongProject of [
      { project_id: "not-bthwani-platform", project_number: "663095381335" },
      { project_id: "bthwani-platform", project_number: "111111111111" },
      { project_id: "bthwani-platform" },
    ]) {
      writeFileSync(file, JSON.stringify({
        project_info: wrongProject,
        client: [{ client_info: { android_client_info: { package_name: "com.bthwani.customer" } } }],
      }));
      assert.throws(
        () => defineBthwaniExpoApp("customer", { maps: true, locationMode: "foreground" }),
        /GOOGLE_SERVICES_JSON Firebase project mismatch/,
      );
    }
  } finally {
    for (const name of names) {
      if (originals[name] === undefined) delete process.env[name];
      else process.env[name] = originals[name];
    }
    rmSync(folder, { recursive: true, force: true });
  }
});

test("merchant cloud native config rejects Customer Firebase package and accepts its own", () => {
  const folder = mkdtempSync(join(tmpdir(), "bthwani-merchant-eas-synthetic-"));
  const names = ["EAS_BUILD", "EAS_BUILD_PLATFORM", "BTHWANI_SECRETS_ROOT",
    "GOOGLE_MAPS_ANDROID_API_KEY_MERCHANT", "GOOGLE_MAPS_ANDROID_API_KEY",
    "GOOGLE_MAPS_IOS_API_KEY_MERCHANT", "GOOGLE_SERVICES_JSON"];
  const originals = Object.fromEntries(names.map(name => [name, process.env[name]]));
  try {
    for (const name of names) delete process.env[name];
    process.env.EAS_BUILD = "true";
    process.env.EAS_BUILD_PLATFORM = "android";
    process.env.BTHWANI_SECRETS_ROOT = folder;
    process.env.GOOGLE_MAPS_ANDROID_API_KEY_MERCHANT = "synthetic-merchant-android";
    process.env.GOOGLE_MAPS_IOS_API_KEY_MERCHANT = "synthetic-merchant-ios";
    const file = join(folder, "synthetic-merchant-firebase.json");
    process.env.GOOGLE_SERVICES_JSON = file;
    writeFileSync(file, JSON.stringify({client: [{client_info: {android_client_info: {package_name: "com.bthwani.customer"}}}]}));
    assert.throws(() => defineBthwaniExpoApp("merchant", { maps: true, cameraMode: "barcode" }),
      /GOOGLE_SERVICES_JSON Android package mismatch/);
    writeFileSync(file, JSON.stringify({
      project_info: { project_id: "bthwani-platform", project_number: "663095381335" },
      client: [{client_info: {android_client_info: {package_name: "com.bthwani.merchant"}}}],
    }));
    const config = defineBthwaniExpoApp("merchant", { maps: true, cameraMode: "barcode" });
    assert.equal(config.android.googleServicesFile, file);
    assert.equal(config.android.package, "com.bthwani.merchant");
    assert.ok(config.plugins.some(p => Array.isArray(p) && p[0] === "react-native-maps"));
  } finally {
    for (const name of names) {
      if (originals[name] === undefined) delete process.env[name];
      else process.env[name] = originals[name];
    }
    rmSync(folder, { recursive: true, force: true });
  }
});


test("EAS Firebase validation cannot swap the verified file path before its read", { concurrency: false }, () => {
  const folder = mkdtempSync(join(tmpdir(), "bthwani-eas-race-synthetic-"));
  const file = join(folder, "google-services.json");
  const names = ["EAS_BUILD", "EAS_BUILD_PLATFORM", "GOOGLE_SERVICES_JSON"];
  const originals = Object.fromEntries(names.map(name => [name, process.env[name]]));
  const realStatSync = fs.statSync;
  const realFstatSync = fs.fstatSync;
  const realReadFileSync = fs.readFileSync;
  let verifiedFd;
  let readFd;
  let swapped = false;
  try {
    process.env.EAS_BUILD = "true";
    process.env.EAS_BUILD_PLATFORM = "android";
    process.env.GOOGLE_SERVICES_JSON = file;
    writeFileSync(file, JSON.stringify({
      project_info: { project_id: "bthwani-platform", project_number: "663095381335" },
      client: [
        { client_info: { android_client_info: { package_name: "com.bthwani.customer" } } },
      ],
    }));
    // An attacker can replace a path between stat(path) and readFile(path).
    // A correct implementation opens once, validates the open descriptor, then reads it.
    fs.statSync = (candidate, ...args) => {
      const stat = realStatSync(candidate, ...args);
      if (String(candidate) === file && !swapped) {
        fs.renameSync(file, join(folder, "original.json"));
        writeFileSync(file, JSON.stringify({ client: [
          { client_info: { android_client_info: { package_name: "com.other.app" } } },
        ] }));
        swapped = true;
      }
      return stat;
    };
    fs.fstatSync = (fd, ...args) => {
      verifiedFd = fd;
      return realFstatSync(fd, ...args);
    };
    fs.readFileSync = (source, ...args) => {
      if (typeof source === "number") readFd = source;
      return realReadFileSync(source, ...args);
    };
    const config = defineBthwaniExpoApp("customer");
    assert.equal(config.android.googleServicesFile, file);
    assert.equal(swapped, false, "the Firebase path must not be stat-checked before opening");
    assert.equal(typeof verifiedFd, "number");
    assert.equal(readFd, verifiedFd, "the validated descriptor must also be the descriptor read");
  } finally {
    fs.statSync = realStatSync;
    fs.fstatSync = realFstatSync;
    fs.readFileSync = realReadFileSync;
    for (const name of names) {
      if (originals[name] === undefined) delete process.env[name];
      else process.env[name] = originals[name];
    }
    rmSync(folder, { recursive: true, force: true });
  }
});


test("Maps config requires explicit opt-in to mobile.env and rejects missing keys for native builds", () => {
  const dir = mkdtempSync(join(tmpdir(), "bthwani-maps-explicit-root-"));
  const names = [
    "BTHWANI_SECRETS_ROOT", "GOOGLE_MAPS_ANDROID_API_KEY_CUSTOMER",
    "GOOGLE_MAPS_ANDROID_API_KEY", "GOOGLE_MAPS_IOS_API_KEY_CUSTOMER",
    "GOOGLE_MAPS_IOS_API_KEY", "GOOGLE_MAPS_ANDROID_API_KEY_APP_CAPTAIN",
    "GOOGLE_MAPS_IOS_API_KEY_APP_CAPTAIN", "EAS_BUILD", "BTHWANI_ENFORCE_NATIVE_KEYS",
  ];
  const originals = Object.fromEntries(names.map(name => [name, process.env[name]]));
  try {
    for (const name of names) delete process.env[name];
    const absent = defineBthwaniExpoApp("customer", { maps: true });
    assert.ok(!absent.plugins.some(p => Array.isArray(p) && p[0] === "react-native-maps"));
    process.env.BTHWANI_ENFORCE_NATIVE_KEYS = "1";
    assert.throws(
      () => defineBthwaniExpoApp("customer", { maps: true }),
      /Missing approved Google Maps API keys/
    );
    process.env.BTHWANI_ENFORCE_NATIVE_KEYS = "0";
    mkdirSync(join(dir, "env"));
    writeFileSync(
      join(dir, "env", "mobile.env"),
      "GOOGLE_MAPS_ANDROID_API_KEY_CUSTOMER=synthetic-android\nGOOGLE_MAPS_IOS_API_KEY_CUSTOMER=synthetic-ios\n",
      "utf8"
    );
    process.env.BTHWANI_SECRETS_ROOT = dir;
    const explicit = defineBthwaniExpoApp("customer", { maps: true });
    const maps = explicit.plugins.find(p => Array.isArray(p) && p[0] === "react-native-maps");
    assert.ok(maps, "approved explicit root must activate the maps plugin");
    assert.equal(maps[1].androidGoogleMapsApiKey, "synthetic-android");
    assert.equal(maps[1].iosGoogleMapsApiKey, "synthetic-ios");
    writeFileSync(join(dir, "env", "mobile.env"),
      "GOOGLE_MAPS_ANDROID_API_KEY=synthetic-shared-android\nGOOGLE_MAPS_IOS_API_KEY=synthetic-shared-ios\n", "utf8");
    const captain = defineBthwaniExpoApp("app-captain", { maps: true });
    const captainMaps = captain.plugins.find(p => Array.isArray(p) && p[0] === "react-native-maps");
    assert.equal(captainMaps?.[1].androidGoogleMapsApiKey, "synthetic-shared-android");
    assert.equal(captainMaps?.[1].iosGoogleMapsApiKey, "synthetic-shared-ios");
    process.env.GOOGLE_MAPS_ANDROID_API_KEY_APP_CAPTAIN = "synthetic-specific";
    const specific = defineBthwaniExpoApp("app-captain", { maps: true });
    assert.equal(specific.plugins.find(p => Array.isArray(p) && p[0] === "react-native-maps")?.[1].androidGoogleMapsApiKey,
      "synthetic-specific");
  } finally {
    for (const name of names) {
      if (originals[name] === undefined) delete process.env[name];
      else process.env[name] = originals[name];
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Maps uses native dotenv syntax and one explicit file snapshot without importing unrelated variables", () => {
  const root = mkdtempSync(join(tmpdir(), "bthwani-native-dotenv-"));
  const file = join(root, "env", "mobile.env");
  const names = [
    "BTHWANI_SECRETS_ROOT", "EAS_BUILD", "BTHWANI_ENFORCE_NATIVE_KEYS",
    "GOOGLE_MAPS_ANDROID_API_KEY", "GOOGLE_MAPS_IOS_API_KEY",
    ...["CUSTOMER", "MERCHANT", "APP_CAPTAIN"].flatMap(app => [
      "GOOGLE_MAPS_ANDROID_API_KEY_" + app, "GOOGLE_MAPS_IOS_API_KEY_" + app,
    ]),
    "BTHWANI_SYNTHETIC_UNRELATED_DOTENV",
  ];
  const saved = Object.fromEntries(names.map(name => [name, process.env[name]]));
  const readFile = fs.readFileSync;
  let reads = 0;
  try {
    for (const name of names) delete process.env[name];
    process.env.BTHWANI_SECRETS_ROOT = root;
    mkdirSync(join(root, "env"));
    writeFileSync(file, [
      "# synthetic config",
      "export GOOGLE_MAPS_ANDROID_API_KEY_CUSTOMER = customer-android # comment",
      'GOOGLE_MAPS_IOS_API_KEY_CUSTOMER="customer-ios#literal"',
      "GOOGLE_MAPS_ANDROID_API_KEY_MERCHANT=merchant-android",
      "GOOGLE_MAPS_IOS_API_KEY_MERCHANT=merchant-ios",
      "GOOGLE_MAPS_ANDROID_API_KEY=shared-android",
      "GOOGLE_MAPS_IOS_API_KEY=shared-ios",
      "GOOGLE_MAPS_ANDROID_API_KEY_APP_CAPTAIN=captain-android",
      "BTHWANI_SYNTHETIC_UNRELATED_DOTENV=not-imported",
    ].join("\n"));
    fs.readFileSync = (source, ...args) => {
      if (source === file) reads++;
      return readFile(source, ...args);
    };
    const maps = app => defineBthwaniExpoApp(app, { maps: true }).plugins
      .find(plugin => Array.isArray(plugin) && plugin[0] === "react-native-maps")?.[1];

    assert.deepEqual(maps("customer"), { androidGoogleMapsApiKey: "customer-android", iosGoogleMapsApiKey: "customer-ios#literal" });
    assert.equal(reads, 1);
    assert.deepEqual(maps("merchant"), { androidGoogleMapsApiKey: "merchant-android", iosGoogleMapsApiKey: "merchant-ios" });
    assert.equal(reads, 2);
    assert.deepEqual(maps("app-captain"), { androidGoogleMapsApiKey: "captain-android", iosGoogleMapsApiKey: "shared-ios" });
    assert.equal(reads, 3);
    process.env.GOOGLE_MAPS_ANDROID_API_KEY_CUSTOMER = "explicit-android";
    process.env.GOOGLE_MAPS_IOS_API_KEY_CUSTOMER = "explicit-ios";
    assert.deepEqual(maps("customer"), { androidGoogleMapsApiKey: "explicit-android", iosGoogleMapsApiKey: "explicit-ios" });
    assert.equal(reads, 3, "explicit values do not require a file read");
    assert.equal(process.env.BTHWANI_SYNTHETIC_UNRELATED_DOTENV, undefined);
    assert.equal(process.env.GOOGLE_MAPS_IOS_API_KEY_MERCHANT, undefined);
  } finally {
    fs.readFileSync = readFile;
    for (const name of names) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test("new Customer and Merchant require package-specific Maps keys instead of donor or shared keys", () => {
  const names = [
    "BTHWANI_SECRETS_ROOT", "BTHWANI_ENFORCE_NATIVE_KEYS", "EAS_BUILD",
    "GOOGLE_MAPS_ANDROID_API_KEY", "GOOGLE_MAPS_IOS_API_KEY",
    "GOOGLE_MAPS_ANDROID_API_KEY_APP_CLIENT", "GOOGLE_MAPS_ANDROID_API_KEY_APP_PARTNER",
    "GOOGLE_MAPS_ANDROID_API_KEY_CUSTOMER", "GOOGLE_MAPS_IOS_API_KEY_CUSTOMER",
    "GOOGLE_MAPS_ANDROID_API_KEY_MERCHANT", "GOOGLE_MAPS_IOS_API_KEY_MERCHANT",
  ];
  const previous = Object.fromEntries(names.map(name => [name, process.env[name]]));
  try {
    for (const name of names) delete process.env[name];
    process.env.BTHWANI_ENFORCE_NATIVE_KEYS = "1";
    process.env.GOOGLE_MAPS_ANDROID_API_KEY = "donor-shared-android";
    process.env.GOOGLE_MAPS_IOS_API_KEY = "donor-shared-ios";
    process.env.GOOGLE_MAPS_ANDROID_API_KEY_APP_CLIENT = "donor-customer-android";
    process.env.GOOGLE_MAPS_ANDROID_API_KEY_APP_PARTNER = "donor-merchant-android";
    for (const appKey of ["customer", "merchant"]) {
      assert.throws(() => defineBthwaniExpoApp(appKey, { maps: true }),
        /Missing approved Google Maps API keys/);
    }
    for (const appKey of ["customer", "merchant"]) {
      process.env[`GOOGLE_MAPS_ANDROID_API_KEY_${appKey.toUpperCase()}`] = "new-android";
      process.env[`GOOGLE_MAPS_IOS_API_KEY_${appKey.toUpperCase()}`] = "new-ios";
      const config = defineBthwaniExpoApp(appKey, { maps: true });
      const maps = config.plugins.find(p => Array.isArray(p) && p[0] === "react-native-maps");
      assert.equal(maps?.[1].androidGoogleMapsApiKey, "new-android");
      assert.equal(maps?.[1].iosGoogleMapsApiKey, "new-ios");
    }
  } finally {
    for (const name of names) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
  }
});

test("native maps keys are scoped to the EAS platform, not required for another platform", { concurrency: false }, () => {
  const folder = mkdtempSync(join(tmpdir(), "bthwani-platform-maps-synthetic-"));
  const file = join(folder, "firebase-android.json");
  const names = ["EAS_BUILD", "EAS_BUILD_PLATFORM", "BTHWANI_ENFORCE_NATIVE_KEYS",
    "GOOGLE_MAPS_ANDROID_API_KEY_CUSTOMER", "GOOGLE_MAPS_IOS_API_KEY_CUSTOMER", "GOOGLE_SERVICES_JSON"];
  const saved = Object.fromEntries(names.map(name => [name, process.env[name]]));
  try {
    for (const name of names) delete process.env[name];
    process.env.EAS_BUILD = "true";
    process.env.EAS_BUILD_PLATFORM = "android";
    process.env.GOOGLE_MAPS_IOS_API_KEY_CUSTOMER = "synthetic-ios-only";
    assert.throws(() => defineBthwaniExpoApp("customer", { maps: true }),
      /Missing approved Google Maps API keys/);
    process.env.GOOGLE_MAPS_ANDROID_API_KEY_CUSTOMER = "synthetic-android-only";
    delete process.env.GOOGLE_MAPS_IOS_API_KEY_CUSTOMER;
    writeFileSync(file, JSON.stringify({
      project_info: { project_id: "bthwani-platform", project_number: "663095381335" },
      client: [{ client_info: { android_client_info: { package_name: "com.bthwani.customer" } } }],
    }));
    process.env.GOOGLE_SERVICES_JSON = file;
    const android = defineBthwaniExpoApp("customer", { maps: true });
    const androidMaps = android.plugins.find(plugin => Array.isArray(plugin) && plugin[0] === "react-native-maps");
    assert.equal(androidMaps[1].androidGoogleMapsApiKey, "synthetic-android-only");
    assert.equal(androidMaps[1].iosGoogleMapsApiKey, undefined);
    process.env.EAS_BUILD_PLATFORM = "ios";
    delete process.env.GOOGLE_MAPS_ANDROID_API_KEY_CUSTOMER;
    assert.throws(() => defineBthwaniExpoApp("customer", { maps: true }),
      /Missing approved Google Maps API keys/);
    process.env.GOOGLE_MAPS_IOS_API_KEY_CUSTOMER = "synthetic-ios-only";
    const ios = defineBthwaniExpoApp("customer", { maps: true });
    const iosMaps = ios.plugins.find(plugin => Array.isArray(plugin) && plugin[0] === "react-native-maps");
    assert.equal(iosMaps[1].iosGoogleMapsApiKey, "synthetic-ios-only");
    assert.equal(iosMaps[1].androidGoogleMapsApiKey, undefined);
  } finally {
    for (const name of names) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    rmSync(folder, { recursive: true, force: true });
  }
});

test("each Expo surface retains its exact route-loading and navigation contract", () => {
  const routerPlugins = config => config.plugins.filter(plugin =>
    plugin === "expo-router" || (Array.isArray(plugin) && plugin[0] === "expo-router"));
  assert.deepEqual(routerPlugins(defineBthwaniExpoApp("customer", { web: true })),
    [["expo-router", { sitemap: false, asyncRoutes: { web: "production" } }]]);
  assert.deepEqual(routerPlugins(defineBthwaniExpoApp("merchant", { web: true })),
    [["expo-router", {
      sitemap: false,
      asyncRoutes: { web: "production" },
      redirects: [
        { source: "/activate", destination: "/", methods: ["GET", "HEAD"] },
        { source: "/setup", destination: "/", methods: ["GET", "HEAD"] },
      ],
    }]]);
  assert.deepEqual(routerPlugins(defineBthwaniExpoApp("app-captain", { web: true })),
    [["expo-router", { sitemap: false, asyncRoutes: { web: "production" } }]]);
});

test("all Expo applications use their Arabic unmatched recovery instead of generated developer routes", () => {
  for (const [key, folder] of [["customer", "customer"], ["merchant", "merchant"], ["app-captain", "captain"]]) {
    const app = new URL(`../../apps/${folder}/`, import.meta.url);
    const appRequire = createRequire(new URL("package.json", app));
    const { getRoutes } = appRequire("expo-router/build/getRoutes");
    const config = defineBthwaniExpoApp(key, { web: true });
    const router = config.extra.router;
    const plugin = config.plugins.find(plugin => Array.isArray(plugin) && plugin[0] === "expo-router");
    assert.strictEqual(router, plugin[1], "Native plugin and runtime manifest must share the same configuration owner");
    assert.equal(router.sitemap, false);
    const native = defineBthwaniExpoApp(key);
    assert.strictEqual(native.extra.router, native.plugins.find(plugin => Array.isArray(plugin) && plugin[0] === "expo-router")[1]);
    assert.equal(native.extra.router.sitemap, false);
    const routeRoot = new URL("app/", app);
    const keys = fs.readdirSync(routeRoot, { recursive: true }).filter(name => /[.]tsx?$/.test(name))
      .map(name => "./" + name.replaceAll("\\", "/"));
    const context = Object.assign(() => { throw new Error("Route modules must not be evaluated"); }, { keys: () => [...keys] });
    assert.equal(fs.readFileSync(new URL("+not-found.tsx", routeRoot), "utf8").trim(),
      'export { MobileRouteNotFound as default } from "@bthwani/tamagui-config/navigation";');
    for (const platform of ["android", "ios", "web"]) {
      const tree = getRoutes(context, { platform, ...router, ignoreEntryPoints: true, internal_stripLoadRoute: true });
      const missing = tree.children.find(route => route.route === "+not-found");
      assert.equal(missing?.contextKey, "./+not-found.tsx");
      assert.ok(!missing.generated);
      assert.equal(tree.children.some(route => route.route === "_sitemap"), false);
    }
  }
});

test("registered native IDs are protected independently of historical dependency manifests", async () => {
  const { assertRegisteredIdentity } = await import("./verify-app-identity.mjs");
  const manifest = JSON.parse(fs.readFileSync(new URL("../../apps/customer/mobile.config.json", import.meta.url), "utf8"));
  assert.doesNotThrow(() => assertRegisteredIdentity("customer", manifest));
  for (const [key, invalid] of Object.entries({
    androidPackage: "com.other.app", iosBundleIdentifier: "com.other.app",
    owner: "other", projectId: "other", scheme: "other", slug: "other",
  })) {
    assert.throws(() => assertRegisteredIdentity("customer", { ...manifest, [key]: invalid }), /registered identity changed/);
  }
  assert.throws(() => assertRegisteredIdentity("unknown", manifest), /Unknown mobile surface/);
});

test("conditional Maps config plugins retain their real native dependency without live credentials", () => {
  const names = ["EAS_BUILD", "BTHWANI_ENFORCE_NATIVE_KEYS", "GOOGLE_MAPS_ANDROID_API_KEY_APP_CAPTAIN", "GOOGLE_MAPS_ANDROID_API_KEY_MERCHANT"];
  const originals = Object.fromEntries(names.map(name => [name, process.env[name]]));
  try {
    delete process.env.EAS_BUILD;
    delete process.env.BTHWANI_ENFORCE_NATIVE_KEYS;
    for (const [app, key, env] of [
      ["captain", "app-captain", "GOOGLE_MAPS_ANDROID_API_KEY_APP_CAPTAIN"],
      ["merchant", "merchant", "GOOGLE_MAPS_ANDROID_API_KEY_MERCHANT"],
    ]) {
      process.env[env] = "synthetic-config-only";
      const manifest = require("../../apps/" + app + "/package.json");
      assert.equal(typeof manifest.dependencies["react-native-maps"], "string");
      const config = defineBthwaniExpoApp(key, { maps: true });
      assert.ok(config.plugins.some(plugin => Array.isArray(plugin) && plugin[0] === "react-native-maps"));
    }
  } finally {
    for (const name of names) {
      if (originals[name] === undefined) delete process.env[name];
      else process.env[name] = originals[name];
    }
  }
});

test("canonical registered identities admit all current manifests and reject cross-app ownership", async () => {
  const { assertRegisteredIdentity } = await import("./verify-app-identity.mjs");
  const manifests = Object.fromEntries(["customer", "merchant", "captain"].map(name => [
    name, JSON.parse(fs.readFileSync(new URL("../../apps/" + name + "/mobile.config.json", import.meta.url), "utf8")),
  ]));
  for (const [name, manifest] of Object.entries(manifests)) {
    assert.doesNotThrow(() => assertRegisteredIdentity(name, manifest));
    for (const [other, foreign] of Object.entries(manifests)) {
      if (other !== name) assert.throws(() => assertRegisteredIdentity(name, foreign), /registered identity changed/);
    }
  }
});

test("registered identity table fails closed for missing and duplicate rows", async () => {
  const { assertRegisteredIdentity } = await import("./verify-app-identity.mjs");
  const source = fs.readFileSync(new URL("../../governance/platform.md", import.meta.url), "utf8");
  const manifest = JSON.parse(fs.readFileSync(new URL("../../apps/customer/mobile.config.json", import.meta.url), "utf8"));
  const row = source.split(/\r?\n/).find(line => line.startsWith("| customer | customer |"));
  assert.ok(row);
  const folder = mkdtempSync(join(tmpdir(), "bthwani-identity-table-"));
  try {
    mkdirSync(join(folder, "governance"));
    const file = join(folder, "governance", "platform.md");
    writeFileSync(file, source.replace(row, ""));
    assert.throws(() => assertRegisteredIdentity("customer", manifest, folder), /Missing registered mobile identity/);
    writeFileSync(file, source.replace(row, row + "\n" + row));
    assert.throws(() => assertRegisteredIdentity("customer", manifest, folder), /Invalid registered identity/);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("EAS profile admission rejects credential, distribution and toolchain drift", async () => {
  const { easBuildIssues } = await import("./verify-app-identity.mjs");
  for (const name of ["customer", "merchant", "captain"]) {
    const config = JSON.parse(fs.readFileSync(new URL("../../apps/" + name + "/eas.json", import.meta.url), "utf8"));
    assert.deepEqual(easBuildIssues(name, config), []);
    for (const [mutate, diagnostic] of [
      [value => { value.build.development.credentialsSource = "local"; }, /credential ownership/],
      [value => { value.build.development.distribution = "store"; }, /internally installable APK/],
      [value => { value.build.base.node = "22.0.0"; }, /toolchain mismatch/],
      [value => { value.cli.requireCommit = false; }, /safe build settings drift/],
    ]) {
      const changed = structuredClone(config);
      mutate(changed);
      assert.match(easBuildIssues(name, changed).join("; "), diagnostic);
    }
  }
});

test("all three mobile surfaces use one authored notification sound set", () => {
  const names = ["order_classic.wav", "order_soft.wav", "order_urgent.wav"];
  const owner = new URL("./assets/sounds/", import.meta.url);
  for (const [key, folder] of [["customer", "customer"], ["merchant", "merchant"], ["app-captain", "captain"]]) {
    const appRoot = new URL("../../apps/" + folder + "/", import.meta.url);
    const plugin = defineBthwaniExpoApp(key).plugins.find(p => Array.isArray(p) && p[0] === "expo-notifications");
    assert.equal(plugin?.[1].defaultChannel, "order-classic-v1");
    const resolved = plugin?.[1].sounds.map(sound => new URL(sound, appRoot).href);
    assert.deepEqual(resolved, names.map(name => new URL(name, owner).href), key + " must consume the same authored sound files");
    for (const name of names) {
      const bytes = fs.readFileSync(new URL(name, owner));
      assert.equal(bytes.toString("ascii", 0, 4), "RIFF");
      assert.equal(bytes.toString("ascii", 8, 12), "WAVE");
      assert.equal(fs.existsSync(new URL("assets/sounds/" + name, appRoot)), false, key + " contains a duplicate sound");
    }
  }
});
