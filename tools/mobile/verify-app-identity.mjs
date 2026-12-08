#!/usr/bin/env node
// Source admission only. Expo's evaluated config, the native archive/build tools,
// and signed binaries own their distinct runtime and release evidence.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse } from "@babel/parser";
import { parseAllDocuments } from "yaml";
import { readVerifiedFile } from "../security/verify-secrets.mjs";

const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const names = ["customer", "merchant", "captain"];
// Read the one canonical protected identity table. App manifests are inputs,
// not authority to change registered identities or the EAS account.
function registeredIdentities(base) {
	const source = sourceReader(base).text("governance/platform.md").replaceAll("\r\n", "\n");
	const heading = "## SURFACE-01 — Canonical internal app names versus immutable external identity";
	const sections = source.split(heading);
	assert.equal(sections.length, 2, "Expected exactly one registered identity section");
	const section = sections[1].split("\n## ")[0];
	const header = "| Internal host | Expo slug | Android app ID and iOS bundle ID | Deep-link scheme | EAS project ID | EAS account |";
	assert.equal(section.split(header).length, 2, "Expected registered identity table");
	const table = section.split(header)[1].split("\n\n")[0];
	const identities = new Map();
	for (const line of table.split(/\r?\n/)) {
		const cells = line.split("|").slice(1, -1).map(value => value.trim());
		if (!names.includes(cells[0])) continue;
		assert.equal(cells.length, 6, "Invalid registered identity row");
		const [name, slug, id, scheme, projectId, owner] = cells;
		assert.ok(!identities.has(name) && /^[a-z0-9-]+$/.test(slug) &&
			/^[a-z][a-z0-9]*(?:\.[a-z][a-z0-9]*)+$/.test(id) && /^[a-z0-9-]+$/.test(scheme) &&
			/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(projectId) && /^[a-z0-9-]+$/.test(owner),
			"Invalid registered identity: " + name);
		identities.set(name, [slug, id, id, scheme, projectId, owner]);
	}
	assert.equal(identities.size, names.length, "Missing registered mobile identity");
	for (const index of [0, 1, 3, 4])
		assert.equal(new Set([...identities.values()].map(row => row[index])).size, names.length, "Duplicated registered identity");
	return identities;
}
const archiveExcludes = [
	"**/credentials.json",
	"**/google-services.json",
	"**/GoogleService-Info.plist",
	"**/*.jks",
	"**/*.keystore",
	"**/*.p12",
	"**/*.p8",
	"**/*.pem",
	"**/*.key",
	"**/.env",
	"**/.env.*",
	"**/mobile.env",
	"**/secrets.local.*",
	"**/*local*.secret.json",
];
const retiredPaths = [
	"packages/design-system/src/tokens",
	"packages/design-system/src/theme",
	"packages/design-system/src/native",
	"packages/design-system/src/semantics/studio-palette.ts",
	"packages/expo-experience/src/preview.tsx",
	"packages/tamagui-config",
	"tools/mobile/create-bthwani-metro-config.cjs",
];

export function assertRegisteredIdentity(name, manifest, base = root) {
	assert.ok(names.includes(name), "Unknown mobile surface: " + name);
	assert.deepEqual(
		[manifest.slug, manifest.androidPackage, manifest.iosBundleIdentifier, manifest.scheme, manifest.projectId, manifest.owner],
		registeredIdentities(base).get(name),
		name + " registered identity changed",
	);
}

function sourceReader(base) {
	const entry = (path) =>
		lstatSync(join(base, path), { throwIfNoEntry: false });
	const file = (path, message = "Missing or non-regular source: " + path) => {
		try {
			return readVerifiedFile(join(base, path), 4 * 1024 * 1024).bytes;
		} catch (cause) {
			throw new Error(message, { cause });
		}
	};
	const decoder = new TextDecoder("utf-8", { fatal: true });
	const text = (path, message) => decoder.decode(file(path, message));
	return { entry, file, text, json: (path) => JSON.parse(text(path)) };
}

function statements(source, sourceType = "module") {
	return parse(source, { sourceType, plugins: ["typescript", "jsx"] }).program
		.body;
}
function namedImport(body, source, name) {
	for (const node of body) {
		if (
			node.type !== "ImportDeclaration" ||
			node.source.value !== source ||
			node.importKind === "type"
		)
			continue;
		for (const item of node.specifiers) {
			if (
				item.type === "ImportSpecifier" &&
				item.importKind !== "type" &&
				item.imported.name === name
			)
				return item.local.name;
		}
	}
	return undefined;
}
function defaultExport(body) {
	return body.find((node) => node.type === "ExportDefaultDeclaration")
		?.declaration;
}
function isCall(node, binding) {
	return (
		typeof binding === "string" &&
		node?.type === "CallExpression" &&
		node.callee.type === "Identifier" &&
		node.callee.name === binding
	);
}
function isString(node, value) {
	return node?.type === "StringLiteral" && node.value === value;
}
function member(node, object, property) {
	return (
		node?.type === "MemberExpression" &&
		!node.computed &&
		node.object.type === "Identifier" &&
		node.object.name === object &&
		node.property.type === "Identifier" &&
		node.property.name === property
	);
}
function propertyName(node) {
	if (node?.type !== "ObjectProperty" || node.computed) return undefined;
	return node.key.type === "Identifier" ? node.key.name : node.key.value;
}
function verifyAppConfig(source, name, slug) {
	const body = statements(source);
	assert.equal(body.length, 2, name + " app config must contain only its owner import and default export");
	const binding = namedImport(
		body,
		"../../tools/mobile/define-bthwani-expo-app.cjs",
		"defineBthwaniExpoApp",
	);
	const call = defaultExport(body);
	assert.ok(
		isCall(call, binding) &&
			call.arguments.length === 2 &&
			isString(call.arguments[0], slug) &&
			call.arguments[1].type === "ObjectExpression",
		name + " native config must use its registered owner",
	);
	const approved = name === "customer" ? { locationMode: "foreground", maps: true, web: true }
		: name === "merchant" ? { cameraMode: "barcode", maps: true, web: true }
		: { locationMode: "background", maps: true, web: true };
	const options = {};
	for (const property of call.arguments[1].properties) {
		const key = propertyName(property);
		assert.ok(key && !Object.hasOwn(options, key) && ["StringLiteral", "BooleanLiteral"].includes(property.value.type),
			name + " unadmitted app option");
		options[key] = property.value.value;
	}
	assert.deepEqual(options, approved, name + " protected native configuration options changed");
}

// The native loader chooses the configuration file before its contents are
// interpreted. Admit the complete installed discovery family before reading
// the single authored configuration; do not execute an unadmitted candidate.
function verifyRendererSelection(read, base, renderer, pkg) {
  const metro = renderer === "Metro";
  const canonical = metro ? "metro.config.cjs" : "next.config.mjs";
  const candidates = metro
    ? ["metro.config", ".config/metro"].flatMap(prefix => ["js", "cjs", "mjs", "json", "ts", "cts", "mts"].map(ext => prefix + "." + ext))
    : ["next.config.js", "next.config.mjs", "next.config.ts", "next.config.mts"];
  for (const candidate of candidates) {
    if (candidate !== canonical) assert.ok(!read.entry(base + "/" + candidate), base + " alternate native " + renderer + " configuration: " + candidate);
  }
  if (metro) assert.ok(!Object.hasOwn(pkg, "metro"), base + " alternate native Metro configuration: package.json");
}

function verifyMetro(source, name) {
	const message = `${name} must preserve native Expo Metro defaults and scoped watch roots`;
	let body;
	try {
		body = statements(source, "commonjs");
	} catch (cause) {
		throw new Error(message, { cause });
	}
	const [pathDeclaration, metroDeclaration, exported] = body;
	function nativeBinding(declaration, imported, moduleName) {
		const variable = declaration?.declarations?.[0];
		const pattern = variable?.id;
		const property = pattern?.properties?.[0];
		const loader = variable?.init;
		if (
			declaration?.type !== "VariableDeclaration" ||
			declaration.kind !== "const" ||
			declaration.declarations.length !== 1 ||
			pattern?.type !== "ObjectPattern" ||
			pattern.properties.length !== 1 ||
			propertyName(property) !== imported ||
			property.value.type !== "Identifier" ||
			!isCall(loader, "require") ||
			loader.arguments.length !== 1 ||
			!isString(loader.arguments[0], moduleName)
		) return undefined;
		return property.value.name;
	}
	const pathBinding = nativeBinding(pathDeclaration, "resolve", "node:path");
	const metroBinding = nativeBinding(metroDeclaration, "getDefaultConfig", "expo/metro-config");
	const assignment = exported?.expression;
	const config = assignment?.right;
	const [defaults, folders] = config?.properties ?? [];
	const defaultCall = defaults?.argument;
	const roots = ["../../packages", "../../services/dsh/clients", "../../services/identity/clients", "../../services/wlt/clients"];
	const isDirectory = node => node?.type === "Identifier" && node.name === "__dirname";
	assert.ok(
		body.length === 3 &&
		pathBinding && metroBinding &&
		assignment?.type === "AssignmentExpression" &&
		assignment.operator === "=" &&
		member(assignment.left, "module", "exports") &&
		config?.type === "ObjectExpression" &&
		config.properties.length === 2 &&
		defaults?.type === "SpreadElement" &&
		isCall(defaultCall, metroBinding) &&
		defaultCall.arguments.length === 1 &&
		isDirectory(defaultCall.arguments[0]) &&
		propertyName(folders) === "watchFolders" &&
		folders.value.type === "ArrayExpression" &&
		folders.value.elements.length === roots.length &&
		folders.value.elements.every((folder, index) =>
			isCall(folder, pathBinding) &&
			folder.arguments.length === 2 &&
			isDirectory(folder.arguments[0]) &&
			isString(folder.arguments[1], roots[index])),
		message,
	);
}

// Admit the Operator's native configuration before any renderer is evaluated.
// The application owns literal HTTP headers, not a second module resolver,
// forwarding layer or executable configuration extension.
function verifyOperatorNext(source) {
  const message = "Operator must preserve native Next configuration";
  let body;
  try { body = statements(source); } catch (cause) { throw new Error(message, { cause }); }
  const [declaration, exported] = body;
  const variable = declaration?.declarations?.[0];
  const config = variable?.init;
  assert.ok(body.length === 2 && declaration?.type === "VariableDeclaration" && declaration.kind === "const" &&
    declaration.declarations.length === 1 && variable.id.type === "Identifier" &&
    exported?.type === "ExportDefaultDeclaration" && exported.declaration.type === "Identifier" &&
    exported.declaration.name === variable.id.name && config?.type === "ObjectExpression", message);
  const settings = new Map();
  for (const property of config.properties) {
    const key = property.type === "ObjectMethod" && !property.computed && property.key.type === "Identifier"
      ? property.key.name : propertyName(property);
    assert.ok(["poweredByHeader", "devIndicators", "agentRules", "headers"].includes(key) && !settings.has(key), message);
    settings.set(key, property);
  }
  for (const key of ["poweredByHeader", "devIndicators", "agentRules"]) {
    const value = settings.get(key)?.value;
    assert.ok(value?.type === "BooleanLiteral" && value.value === false, message);
  }
  function fields(node, keys) {
    assert.ok(node?.type === "ObjectExpression" && node.properties.length === keys.length, message);
    const values = new Map();
    for (const property of node.properties) {
      const key = propertyName(property);
      assert.ok(keys.includes(key) && !values.has(key), message);
      values.set(key, property.value);
    }
    return values;
  }
  const headers = settings.get("headers");
  const returned = headers?.body?.body?.[0];
  assert.ok(headers?.type === "ObjectMethod" && headers.kind === "method" && headers.async && !headers.generator &&
    headers.params.length === 0 && headers.body.directives.length === 0 && headers.body.body.length === 1 &&
    returned?.type === "ReturnStatement" && returned.argument?.type === "ArrayExpression", message);
  for (const route of returned.argument.elements) {
    const value = fields(route, ["source", "headers"]);
    assert.ok(value.get("source")?.type === "StringLiteral" && value.get("headers")?.type === "ArrayExpression", message);
    for (const header of value.get("headers").elements) {
      const pair = fields(header, ["key", "value"]);
      assert.ok(pair.get("key")?.type === "StringLiteral" && pair.get("value")?.type === "StringLiteral", message);
    }
  }
}

function verifyAppearance(source, name) {
	const body = statements(source);
	const binding = namedImport(
		body,
		"@bthwani/expo-experience/appearance",
		"createMobileAppearanceRoot",
	);
	const secureStore = body
		.find(
			(node) =>
				node.type === "ImportDeclaration" &&
				node.source.value === "expo-secure-store" &&
				node.importKind !== "type",
		)
		?.specifiers.find((item) => item.type === "ImportNamespaceSpecifier")
		?.local.name;
	const call = defaultExport(body);
	assert.ok(
		isCall(call, binding) && call.arguments.length === 4,
		name + " must use the shared appearance owner",
	);
	assert.ok(
		isString(call.arguments[0], "bthwani.stage4." + name + ".theme"),
		name + " existing appearance preference key changed",
	);
	assert.ok(
		secureStore &&
			member(call.arguments[1], secureStore, "getItemAsync") &&
			member(call.arguments[2], secureStore, "setItemAsync"),
		name + " must retain persistent native appearance storage",
	);
}

function verifyArchiveExclusions(source, name) {
	const rules = source.split(/\r?\n/);
	// EAS uses gitignore-style ordered rules. Required literal exclusions must
	// follow every re-inclusion rule; do not implement a second glob matcher or
	// confuse a leading literal space with indentation. Actual archive proof is separate.
	const lastInclude = rules.findLastIndex((rule) => rule.startsWith("!"));
	const exclusions = new Set(rules.slice(lastInclude + 1));
	for (const pattern of archiveExcludes) {
		assert.ok(
			exclusions.has(pattern),
			name + " EAS archive must exclude " + pattern + " after any re-inclusion",
		);
	}
}

function verifyPng(read, path) {
	const png = read.file(path);
	assert.ok(png.length > 24, "Empty native PNG: " + path);
	assert.equal(
		png.subarray(0, 8).toString("hex"),
		"89504e470d0a1a0a",
		"Invalid PNG: " + path,
	);
	assert.equal(png.readUInt32BE(8), 13, "Invalid PNG header length: " + path);
	assert.equal(
		png.subarray(12, 16).toString("ascii"),
		"IHDR",
		"Missing PNG header: " + path,
	);
	const width = png.readUInt32BE(16),
		height = png.readUInt32BE(20);
	assert.ok(
		width === height && width >= 512,
		"Native asset must be square and at least 512px: " + path,
	);
}

function verifyMobile(read, name, checkout) {
	const base = "apps/" + name;
	const manifest = read.json(base + "/mobile.config.json");
	assertRegisteredIdentity(name, manifest, checkout);
	const pkg = read.json(base + "/package.json");
	assert.equal(pkg.name, "@bthwani/" + name);
	assert.equal(pkg.private, true);
	assert.equal(pkg.dependencies["@bthwani/expo-experience"], "workspace:*");
	assert.ok(
		pkg.dependencies.expo &&
			pkg.dependencies["react-native"] &&
			pkg.dependencies["expo-router"],
		name + " missing native renderer",
	);
	assert.notEqual(
		pkg.type,
		"module",
		name + " Expo config requires registered CommonJS package semantics",
	);
	verifyAppConfig(read.text(base + "/app.config.ts"), name, manifest.slug);
	verifyArchiveExclusions(read.text(base + "/.easignore"), name);
	verifyRendererSelection(read, base, "Metro", pkg);
	verifyMetro(read.text(base + "/metro.config.cjs"), name);
	assert.equal(pkg.main, "expo-router/entry", name + " must use direct Expo Router entry");
	assert.ok(!read.entry(base + "/index.js"), name + " retired Expo entry wrapper must remain absent");
	verifyAppearance(read.text(base + "/app/_layout.tsx"), name);
	const entry = name === "customer" ? "app/(tabs)/index.tsx" : "app/index.tsx";
	read.text(base + "/" + entry, "Missing app entry: " + name);
	if (name === "customer") {
		assert.ok(
			!read.entry(base + "/app/index.tsx"),
			"Duplicated Customer / route",
		);
		read.text(base + "/app/(tabs)/_layout.tsx", "Customer Tabs missing");
		assert.ok(
			!read.entry(base + "/app/foundation.tsx"),
			"Retired demo route must remain absent",
		);
	}
	for (const asset of ["icon.png", "adaptive-icon.png", "splash-icon.png"])
		verifyPng(read, base + "/assets/" + asset);
	return pkg;
}

function verifySharedOwners(read) {
	const design = read.json("packages/design-system/package.json");
	const renderer = read.json("packages/expo-experience/package.json");
	assert.equal(design.exports["./theme"], "./src/semantics/themes.ts");
	assert.equal(
		design.exports["./web/css-projection"],
		"./src/web/css-projection.ts",
	);
	assert.equal(renderer.exports["./appearance"], "./src/appearance.tsx");
	assert.ok(
		!Object.hasOwn(renderer.exports, "./preview"),
		"Retired presentation probe cannot be a package export",
	);
	assert.equal(renderer.dependencies["@bthwani/design-system"], "workspace:*");
	for (const path of retiredPaths)
		assert.ok(!read.entry(path), "Retired presentation path: " + path);
}

const rtlOptions = {
  supportedLocales: { ios: ["ar"], android: ["ar"] },
  forcesRTL: true,
  allowDynamicLocaleChangesAndroid: false,
};
const cliPolicy = {
  version: "24.7.0", appVersionSource: "remote", requireCommit: true,
  promptToConfigurePushNotifications: false,
};
const development = {
  extends: "base", credentialsSource: "remote", environment: "development",
  channel: "development", developmentClient: true, distribution: "internal",
  android: { buildType: "apk" },
};
const simulator = { extends: "development", ios: { simulator: true, image: "latest" } };

function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value));
}
// Exact JSON shape; keys are a set, arrays retain their declared order.
// No coercion, serialization equality or locale-dependent sort.
function exactKeys(value, expected) {
  return record(value) && Object.keys(value).length === expected.length &&
    expected.every(key => Object.hasOwn(value, key));
}
function exactJson(value, expected) {
  if (Array.isArray(expected)) {
    return Array.isArray(value) && value.length === expected.length &&
      expected.every((entry, index) => Object.hasOwn(value, index) && exactJson(value[index], entry));
  }
  if (record(expected)) {
    const keys = Object.keys(expected);
    return exactKeys(value, keys) && keys.every(key => exactJson(value[key], expected[key]));
  }
  return Object.is(value, expected);
}
function exactSet(value, expected) {
  return Array.isArray(value) && value.length === expected.length &&
    expected.every(entry => value.includes(entry));
}
function diagnostics(name) {
  const issues = [];
  return { issues, require(condition, message) { if (!condition) issues.push(name + ": " + message); } };
}
function verifyLocalization(config, report) {
  const { require } = report;
  if (!Array.isArray(config.plugins)) {
    require(false, "invalid plugins list");
    return;
  }
  const plugins = config.plugins.filter(plugin =>
    plugin === "expo-localization" || (Array.isArray(plugin) && plugin[0] === "expo-localization"));
  require(plugins.length === 1, "exactly one canonical expo-localization plugin is required");
  if (plugins.length !== 1) return;
  const [plugin] = plugins;
  const tuple = Array.isArray(plugin) && plugin.length === 2;
  require(tuple, "invalid localization plugin tuple");
  const options = tuple ? plugin[1] : null;
  require(exactKeys(options, Object.keys(rtlOptions)) &&
    exactKeys(options.supportedLocales, Object.keys(rtlOptions.supportedLocales)), "unapproved localization options");
  require(options?.forcesRTL === rtlOptions.forcesRTL, "native RTL must be forced centrally");
  require(exactJson(options?.supportedLocales?.ios, rtlOptions.supportedLocales.ios), "iOS Arabic locale missing");
  require(exactJson(options?.supportedLocales?.android, rtlOptions.supportedLocales.android), "Android Arabic locale missing");
  require(options?.allowDynamicLocaleChangesAndroid === rtlOptions.allowDynamicLocaleChangesAndroid,
    "unexpected Android runtime locale switching");
}

export function resolvedConfigIssues(name, manifest, config, base = root) {
  const report = diagnostics(name);
  const { require, issues } = report;
  if (!names.includes(name) || !record(manifest) || !record(config)) {
    return [name + ": unknown surface or invalid resolved configuration"];
  }
  try { assertRegisteredIdentity(name, manifest, base); }
  catch { require(false, "registered manifest identity drift"); }
  const fields = [
    [config.slug, manifest.slug, "slug drift"],
    [config.scheme, manifest.scheme, "deep-link scheme drift"],
    [config.owner, manifest.owner, "EAS owner drift"],
    [config.name, manifest.name, "app name drift"],
    [config.version, manifest.version, "app version drift"],
    [config.android?.package, manifest.androidPackage, "Android identity drift"],
    [config.ios?.bundleIdentifier, manifest.iosBundleIdentifier, "iOS identity drift"],
    [config.extra?.eas?.projectId, manifest.projectId, "EAS project drift"],
    [config.extra?.appKey, manifest.slug, "app config owner drift"],
    [config.extra?.sourceRepo, "samrim", "source repository drift"],
    [config.updates?.url, "https://u.expo.dev/" + manifest.projectId, "EAS update project drift"],
  ];
  for (const [actual, expected, label] of fields) {
    require(typeof expected === "string" && expected.length > 0 && actual === expected, label);
  }
  require(!Object.hasOwn(config, "entryPoint"), "duplicate Expo entryPoint override");
  require(exactJson(config.runtimeVersion, { policy: "appVersion" }), "EAS update runtime policy drift");
  const platforms = ["android", "ios", "web"];
  require(exactSet(config.platforms, platforms), "unapproved presentation platform");
  require(exactKeys(config.web, ["bundler", "output", "favicon"]) &&
    config.web.bundler === "metro" && config.web.output === "single",
    "Expo Web must retain its approved renderer");
  require(config.icon === "./assets/icon.png" && config.web?.favicon === config.icon,
    "Expo Web favicon must use the registered app icon");
  verifyLocalization(config, report);
  return issues;
}

function toolchain(checkout) {
  const source = sourceReader(checkout);
  const node = source.text(".node-version").trim();
  const manager = source.json("package.json").packageManager;
  const pnpm = typeof manager === "string" ? /^pnpm@(\d+\.\d+\.\d+)$/.exec(manager)?.[1] : undefined;
  assert.match(node, /^\d+\.\d+\.\d+$/, "Missing exact Node pin");
  assert.ok(pnpm, "Missing exact pnpm pin");
  return { node, pnpm };
}
export function easBuildIssues(name, config, checkout = root) {
  const { require, issues } = diagnostics(name);
  if (!names.includes(name) || !record(config)) return [name + ": invalid EAS configuration"];
  require(exactKeys(config, ["cli", "build"]), "unapproved EAS top-level configuration");
  require(exactJson(config.cli, cliPolicy), "EAS CLI pin or safe build settings drift");
  const build = config.build;
  if (!exactKeys(build, ["base", "development", "ios-simulator"])) {
    return [...issues, name + ": unapproved EAS build profile or missing development profile"];
  }
  const base = build.base;
  const pins = toolchain(checkout);
  require(exactKeys(base, ["node", "pnpm", "env"]) &&
    base.node === pins.node && base.pnpm === pins.pnpm, "EAS remote toolchain mismatch or unapproved base override");
  require(exactJson(base?.env, { COREPACK_ENABLE_DOWNLOAD_PROMPT: "0" }), "unapproved EAS base environment override");
  const dev = build.development;
  require(exactKeys(dev, Object.keys(development)), "unapproved development profile override");
  require(dev?.extends === development.extends, "development must inherit the pinned base");
  require(dev?.credentialsSource === development.credentialsSource, "development credential ownership differs from approved app configuration");
  require(dev?.environment === development.environment && dev?.channel === development.channel,
    "development must use the development EAS environment and update channel");
  require(dev?.developmentClient === development.developmentClient, "development must enable the Expo development client");
  require(dev?.distribution === development.distribution && exactJson(dev?.android, development.android),
    "development must produce an internally installable APK, not store distribution");
  require(exactJson(build["ios-simulator"], simulator), "iOS simulator must inherit development without profile or native-platform overrides");
  return issues;
}


function evaluatedConfig(name, checkout, pkg) {
	const cwd = join(checkout, "apps", name);
	const require = createRequire(join(cwd, "package.json"));
	const packagePath = require.resolve("expo/package.json");
	const installed = require(packagePath);
	const reader = sourceReader(checkout);
	const importer = "apps/" + name;
	const specifier = pkg.dependencies.expo;
	const docs = parseAllDocuments(reader.text("pnpm-lock.yaml"));
	assert.ok(docs.every(doc => doc.errors.length === 0), "Invalid pnpm lock document");
	const matches = docs.map(doc => doc.toJS().importers?.[importer]?.dependencies?.expo).filter(Boolean);
	assert.equal(matches.length, 1, name + " missing or ambiguous locked Expo dependency");
	assert.equal(matches[0].specifier, specifier, name + " Expo manifest/lock mismatch");
	const expected = /^(\d+\.\d+\.\d+)(?:\(|$)/.exec(matches[0].version)?.[1];
	assert.ok(expected, name + " invalid locked Expo resolution");
	assert.equal(installed.version, expected, name + " installed Expo version mismatch");
	assert.equal(installed.bin.expo, "bin/cli", "Unexpected native Expo entry");
	const { resolveEntryPoint } = createRequire(packagePath)("@expo/config/paths");
	const canonicalEntry = realpathSync(require.resolve(pkg.main));
	const platforms = ["android", "ios", "web"];
	for (const platform of platforms) {
		assert.equal(realpathSync(resolveEntryPoint(cwd, { platform })), canonicalEntry,
			name + " native Expo Router entry mismatch: " + platform);
	}
	// No local/cloud credentials, dotenv, environment-driven variants, or
	// NODE_OPTIONS from the caller. The native CLI computes the public config.
	const allowed = /^(?:PATH|PATHEXT|SYSTEMROOT|SYSTEMDRIVE|COMSPEC|WINDIR|TEMP|TMP|TMPDIR|HOME|USERPROFILE|HOMEDRIVE|HOMEPATH|LOCALAPPDATA|APPDATA|PROGRAMFILES(?:\(X86\))?|LANG|LC_ALL)$/i;
	const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => allowed.test(key)));
	Object.assign(env, { EXPO_NO_DOTENV: "1", EXPO_OFFLINE: "1", EXPO_NO_TELEMETRY: "1", CI: "1" });
	try {
		const output = execFileSync(process.execPath, [join(dirname(packagePath), installed.bin.expo), "config", "--type", "public", "--json"],
			{ cwd, env, encoding: "utf8", timeout: 30000, maxBuffer: 4 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
		return JSON.parse(output);
	} catch {
		throw new Error(name + ": native Expo public configuration resolution failed");
	}
}

export function verifyApplicationIdentities(selected = names, base = root) {
	assert.ok(selected.length > 0 && new Set(selected).size === selected.length && selected.every(name => names.includes(name)), "Unknown or duplicate mobile surface");
	const read = sourceReader(base);
	registeredIdentities(base);
	// Admit all selected source configurations before executing any native CLI.
	const packages = new Map(selected.map(name => [name, verifyMobile(read, name, base)]));
	verifySharedOwners(read);
	const operator = read.json("apps/control-panel/package.json");
	assert.equal(operator.name, "@bthwani/control-panel");
	assert.equal(operator.private, true);
	assert.ok(operator.dependencies.antd && operator.dependencies.next, "Operator renderer dependencies missing");
	verifyRendererSelection(read, "apps/control-panel", "Next", operator);
	verifyOperatorNext(read.text("apps/control-panel/next.config.mjs"));
	for (const name of selected) {
		const manifest = read.json("apps/" + name + "/mobile.config.json");
		const issues = [...resolvedConfigIssues(name, manifest, evaluatedConfig(name, base, packages.get(name)), base),
			...easBuildIssues(name, read.json("apps/" + name + "/eas.json"), base)];
		assert.equal(issues.length, 0, "Expo source admission failed: " + issues.join("; "));
	}
	return selected.length;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
	const args = process.argv.slice(2);
	assert.ok(args.length === 0 || (args.length === 2 && args[0] === "--app" && names.includes(args[1])),
		"Usage: node tools/mobile/verify-app-identity.mjs [--app customer|merchant|captain]");
	const count = verifyApplicationIdentities(args.length ? [args[1]] : names);
	console.log("APPLICATION_IDENTITY_PASS apps=" + count + " native_expo_public_config=PASS eas_profiles=SOURCE_ONLY native_build=NOT_RUN signing=NOT_RUN");
}
