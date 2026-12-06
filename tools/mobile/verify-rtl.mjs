#!/usr/bin/env node
// Static Arabic direction ownership; native and Web runtime acceptance remain separate.
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "@babel/parser";
import babelTraverse from "@babel/traverse";
import { parse as parseHtml } from "parse5";
import { readVerifiedFile, samePath } from "../security/verify-secrets.mjs";

const traverse = babelTraverse.default;
const checkoutRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const apps = ["customer", "merchant", "captain"];
const documentOwner = "packages/tamagui-config/src/web-document.tsx";
const documentModule = "@bthwani/tamagui-config/web-document";
// Expo's single-page output uses the native public/index.html template,
// while server output uses the framework's +html document projection.
const spaApps = ["merchant", "captain"];
const spaDocuments = spaApps.map(app => "apps/" + app + "/public/index.html");
const retiredServerDocuments = new Set(spaApps.map(app => "apps/" + app + "/app/+html.tsx"));
const documentEntrypoints = new Set(["apps/customer/app/+html.tsx"]);
const documents = new Set([...documentEntrypoints, documentOwner, ...spaDocuments]);
const extensions = new Set([".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts"]);
const generated = new Set(["node_modules", ".git", ".expo", ".next", ".nx"]);
const mutationNames = new Set(["forceRTL", "allowRTL", "swapLeftAndRightInRTL"]);
const readonlyNames = new Set(["isRTL", "doLeftAndRightSwapInRTL"]);
const functions = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression", "ObjectMethod", "ClassMethod", "ClassPrivateMethod"]);
const memberTypes = new Set(["MemberExpression", "OptionalMemberExpression"]);
function ast(source, filename) {
  const extension = extname(filename).toLowerCase();
  const typescript = [".ts", ".tsx", ".mts", ".cts"].includes(extension);
  const plugins = [];
  if (typescript) plugins.push("typescript");
  if (!typescript || extension === ".tsx") plugins.push("jsx");
  return parse(source, { sourceType: "unambiguous", plugins });
}

function unwrap(node) {
  while (node && ["TSAsExpression", "TSTypeAssertion", "TSNonNullExpression", "TSSatisfiesExpression", "ParenthesizedExpression", "JSXExpressionContainer"].includes(node.type)) node = node.expression;
  return node;
}

// Resolve the same bounded string domain for every authored key and argument.
// Babel owns lexical binding resolution; opaque and cyclic expressions stay unknown.
const domainLimit = 32;
const exhausted = Symbol("exhausted string domain");

function union(left, right) {
  const values = [...new Set([...left, ...right])];
  return values.includes(exhausted) || values.length > domainLimit ? [exhausted] : values;
}

function concatenate(left, right) {
  if (left.includes(exhausted) || right.includes(exhausted) ||
      left.length * right.length > domainLimit) return [exhausted];
  return [...new Set(left.flatMap(a => right.map(b => a === null || b === null ? null : a + b)))];
}

function unwrapPath(path) {
  while (path?.node && unwrap(path.node) !== path.node) path = path.get("expression");
  return path;
}

function strings(value, seen = new Set()) {
  const path = unwrapPath(value);
  if (!path?.node || seen.has(path.node)) return [null];
  const active = new Set(seen).add(path.node);
  if (path.isIdentifier()) {
    const target = path.resolve();
    return target.node === path.node ? [null] : strings(target, active);
  }
  if (path.isStringLiteral()) return [path.node.value];
  if (path.isTemplateLiteral()) {
    let domain = [path.node.quasis[0].value.cooked];
    const expressions = path.get("expressions");
    for (let index = 0; index < expressions.length; index++) {
      domain = concatenate(concatenate(domain, strings(expressions[index], active)),
        [path.node.quasis[index + 1].value.cooked]);
    }
    return domain;
  }
  if (path.isConditionalExpression()) {
    return union(strings(path.get("consequent"), active), strings(path.get("alternate"), active));
  }
  if (path.isBinaryExpression({ operator: "+" })) {
    return concatenate(strings(path.get("left"), active), strings(path.get("right"), active));
  }
  return [null];
}

function propertyName(node) {
  if (["Identifier", "JSXIdentifier"].includes(node?.type)) return node.name;
  return node?.type === "StringLiteral" ? node.value : null;
}

function resolvedNames(path) {
  const key = path.get(memberTypes.has(path.node.type) ? "property" : "key");
  return path.node.computed ? strings(key) : [propertyName(key.node)];
}

function documentRoot(program) {
  const exports = program.body.filter(node => node.type === "ExportDefaultDeclaration");
  if (exports.length !== 1) return null;
  const fn = exports[0].declaration;
  if (!functions.has(fn.type)) return null;
  let body = unwrap(fn.body);
  if (body?.type === "BlockStatement") {
    const returns = [];
    traverse(body, {
      noScope: true,
      enter(path) {
        if (functions.has(path.node.type)) path.skip();
        else if (path.isReturnStatement()) returns.push(path.node);
      },
    });
    if (returns.length !== 1 || body.body.at(-1) !== returns[0]) return null;
    body = unwrap(returns[0].argument);
  }
  return body?.type === "JSXElement" && propertyName(body.openingElement.name) === "html"
    ? body.openingElement : null;
}

function rootAttributesValid(opening) {
  const required = new Map([["lang", "ar"], ["dir", "rtl"]]);
  const admitted = new Set();
  for (const attribute of opening.attributes) {
    if (attribute.type === "JSXSpreadAttribute") {
      if (admitted.size > 0) return false;
      continue;
    }
    const name = propertyName(attribute.name);
    if (!required.has(name)) continue;
    const literal = unwrap(attribute.value);
    if (admitted.has(name) || literal?.type !== "StringLiteral" || literal.value !== required.get(name)) return false;
    admitted.add(name);
  }
  return admitted.size === required.size;
}

function authorityNames(path) {
  const { node, parent } = path;
  if (memberTypes.has(node.type) ||
      (node.type === "ObjectProperty" && parent?.type === "ObjectPattern")) return resolvedNames(path);
  if (node.type === "ImportSpecifier") return [propertyName(node.imported)];
  if (node.type === "Identifier" || node.type === "JSXIdentifier") return [node.name];
  return [];
}

// Classify assignment targets by their grammar, including destructuring,
// iteration, compound writes and removal.
function writeTargets(tree) {
  const targets = new Set();
  function mark(value) {
    const node = unwrap(value);
    if (!node) return;
    if (memberTypes.has(node.type)) {
      targets.add(node);
    } else if (node.type === "ObjectPattern") {
      for (const property of node.properties) {
        mark(property.type === "RestElement" ? property.argument : property.value);
      }
    } else if (node.type === "ArrayPattern") {
      for (const element of node.elements) mark(element);
    } else if (node.type === "RestElement") {
      mark(node.argument);
    } else if (node.type === "AssignmentPattern") {
      mark(node.left);
    }
  }
  traverse(tree, {
    noScope: true,
    AssignmentExpression({ node }) {
      mark(node.left);
    },
    "ForInStatement|ForOfStatement"({ node }) {
      mark(node.left);
    },
    UpdateExpression({ node }) {
      mark(node.argument);
    },
    UnaryExpression({ node }) {
      if (node.operator === "delete") mark(node.argument);
    },
  });
  return targets;
}

function nativeAuthorityIssue(node, parent, managers, writes, names) {
  if (node.type === "ImportSpecifier") {
    // A named manager import is admitted solely for readonly property access.
    return names.some(name => mutationNames.has(name));
  }
  if (memberTypes.has(node.type)) {
    const object = unwrap(node.object);
    if (object?.type === "Identifier" && managers.has(object.name)) {
      const invoked = ["CallExpression", "OptionalCallExpression"].includes(parent?.type) && parent.callee === node;
      return names.some(name => !readonlyNames.has(name)) || writes.has(node) || invoked;
    }
    return names.some(name => name === "I18nManager" || mutationNames.has(name));
  }
  if (node.type === "ObjectProperty" && parent?.type === "ObjectPattern") {
    return names.some(name => name === "I18nManager" || mutationNames.has(name));
  }
  if (node.type !== "Identifier" || !managers.has(node.name)) return false;
  // Bare manager references, aliases, destructuring and passing the mutable
  // manager elsewhere are not admitted.
  if (parent?.type === "ImportSpecifier") return false;
  return !(memberTypes.has(parent?.type) && parent.object === node);
}

// The finite DOM authority relation is independent of local presentation data.
// Resolve authored lexical references, not arbitrary runtime JavaScript.
const domMembers = new Map([
  ["global", new Map([["document", "document"]])],
  ["document", new Map([["documentElement", "root"], ["body", "root"]])],
  ["root", new Map([["style", "style"]])],
]);
const rootStyles = new Set(["direction", "writingDirection", "writing-direction", "cssText"]);
const domWrites = new Map([
  ["document", new Set(["dir"])],
  ["root", new Set(["dir", "lang", "style"])],
  ["style", rootStyles],
]);
const domMethods = new Map([
  ["root", new Map([
    ["setAttribute", 0], ["removeAttribute", 0], ["toggleAttribute", 0],
    ["setAttributeNS", 1], ["removeAttributeNS", 1],
  ])],
  ["style", new Map([["setProperty", 0], ["removeProperty", 0]])],
]);

function memberAuthorities(owners, names) {
  return owners.flatMap(owner => names.flatMap(name => {
    const authority = domMembers.get(owner)?.get(name);
    return authority ? [authority] : [];
  }));
}

function patternAuthorities(pattern, identifier, owners, memo) {
  if (pattern.node === identifier) return owners;
  if (pattern.isObjectPattern()) {
    return pattern.get("properties").flatMap(property => property.isObjectProperty()
      ? patternAuthorities(property.get("value"), identifier, memberAuthorities(owners, resolvedNames(property)), memo)
      : []);
  }
  if (pattern.isAssignmentPattern()) {
    return patternAuthorities(pattern.get("left"), identifier, [...owners, ...browserAuthorities(pattern.get("right"), memo)], memo);
  }
  return [];
}

function browserAuthorities(path, memo) {
  if (!path.node) return [];
  if (memo.has(path.node)) return memo.get(path.node);
  memo.set(path.node, []);
  let owners = [];
  if (unwrap(path.node) !== path.node) {
    owners = browserAuthorities(path.get("expression"), memo);
  } else if (path.isIdentifier()) {
    const binding = path.scope.getBinding(path.node.name);
    if (!binding) {
      if (path.node.name === "document") owners = ["document"];
      else if (["window", "globalThis", "self"].includes(path.node.name)) owners = ["global"];
    } else if (binding.constant && binding.path.isVariableDeclarator()) {
      owners = patternAuthorities(binding.path.get("id"), binding.identifier,
        browserAuthorities(binding.path.get("init"), memo), memo);
    }
  } else if (memberTypes.has(path.node.type)) {
    const receivers = browserAuthorities(path.get("object"), memo);
    if (receivers.length) owners = memberAuthorities(receivers, resolvedNames(path));
  } else if (path.isConditionalExpression()) {
    owners = [...browserAuthorities(path.get("consequent"), memo), ...browserAuthorities(path.get("alternate"), memo)];
  } else if (path.isLogicalExpression()) {
    owners = browserAuthorities(path.get("right"), memo);
    // A DOM authority is truthy: the left operand of && cannot yield it.
    if (path.node.operator !== "&&") owners = [...owners, ...browserAuthorities(path.get("left"), memo)];
  }
  const result = [...new Set(owners)];
  memo.set(path.node, result);
  return result;
}

function browserDirectionIssue(path, writes, memo) {
  const { node, parent } = path;
  if (!memberTypes.has(node.type)) return false;
  return browserAuthorities(path.get("object"), memo).some(authority => {
    const forbidden = domWrites.get(authority);
    if (!forbidden) return false;
    const names = resolvedNames(path);
    const unknown = name => name === null || name === exhausted;
    const rejects = name => unknown(name) || forbidden.has(name);
    if (writes.has(node)) return names.some(rejects);
    if (!["CallExpression", "OptionalCallExpression"].includes(parent?.type) || parent.callee !== node) return false;
    const methods = domMethods.get(authority);
    if (!methods) return false;
    // On a known mutable DOM authority an opaque method may be a direction setter.
    if (names.some(unknown)) return true;
    const args = path.parentPath.get("arguments");
    return names.some(name => methods.has(name) && strings(args[methods.get(name)]).some(key =>
      rejects(key) || forbidden.has(key.toLowerCase())));
  });
}

function documentStyleIssue(attribute) {
  const name = propertyName(attribute.node.name);
  if (name === "direction" || name === "writingDirection") return true;
  if (name !== "style") return false;
  const value = unwrapPath(unwrapPath(attribute.get("value"))?.resolve());
  return !value?.isObjectExpression() || value.get("properties").some(property =>
    property.isSpreadElement() || resolvedNames(property).some(key =>
      key === null || key === exhausted || rootStyles.has(key)));
}

function isExpoDocumentSpread(attribute, tag) {
  const argument = attribute.get("argument");
  if (!argument.isIdentifier()) return false;
  const attributes = argument.scope.getBinding(argument.node.name);
  if (!attributes?.constant || attributes.referencePaths.length !== 1 ||
      !attributes.path.isVariableDeclarator()) return false;

  const pattern = attributes.path.get("id");
  if (!pattern.isObjectPattern()) return false;
  const expected = tag === "html" ? "htmlAttributes" : "bodyAttributes";
  const matchingProperty = pattern.get("properties").some(property =>
    property.isObjectProperty() && !property.node.computed &&
    property.node.value === attributes.identifier && propertyName(property.node.key) === expected);
  if (!matchingProperty) return false;

  const init = attributes.path.get("init");
  if (!init.isCallExpression() || init.node.arguments.length) return false;
  const callee = init.get("callee");
  if (!callee.isIdentifier()) return false;
  const hook = callee.scope.getBinding(callee.node.name)?.path;
  return hook?.isImportSpecifier() && propertyName(hook.node.imported) === "useServerDocumentContext" &&
    hook.parentPath.node.source.value === "expo-router/html";
}

export function sourceViolations(source, filename) {
  const file = filename.replaceAll("\\", "/");
  if (retiredServerDocuments.has(file)) return [file + ": retired Expo server document must remain absent"];
  const issues = [];
  const issue = (node, label) => issues.push(file + ":" + (node?.loc?.start?.line ?? 1) + " " + label);
  let tree;
  try { tree = ast(source, file); }
  catch (error) {
    return [file + ":" + (error.loc?.line ?? 1) + " invalid authored source syntax"];
  }
  const canonical = file === documentOwner;
  if (documentEntrypoints.has(file)) {
    const [entry] = tree.program.body;
    const specifier = entry?.specifiers?.[0];
    if (tree.program.directives.length || tree.program.body.length !== 1 || entry?.type !== "ExportNamedDeclaration" ||
        entry.source?.value !== documentModule || entry.exportKind === "type" || entry.specifiers.length !== 1 ||
        specifier.type !== "ExportSpecifier" || specifier.exportKind === "type" || propertyName(specifier.local) !== "default" ||
        propertyName(specifier.exported) !== "default") issue(entry, "Expo document entry must directly export the single Arabic document owner");
  }
  const root = canonical ? documentRoot(tree.program) : null;
  if (canonical && (!root || !rootAttributesValid(root))) issue(root, "canonical Arabic document must return one explicit html lang=ar dir=rtl root");
  const managers = new Set(["I18nManager"]);
  traverse(tree, {
    noScope: true,
    ImportSpecifier({ node }) {
      if (propertyName(node.imported) === "I18nManager") managers.add(node.local.name);
    },
  });
  const writes = writeTargets(tree);
  const browserMemo = new WeakMap();
  try {
    traverse(tree, {
      enter(path) {
        const { node, parent } = path;
        const names = authorityNames(path);
        if (names.includes(exhausted)) issue(node, "property name analysis exceeds admitted finite domain");
        if (nativeAuthorityIssue(node, parent, managers, writes, names)) issue(node, "runtime native RTL override or unverified native manager access");
        if (names.includes("LocaleProvider")) issue(node, "Expo Router manual LocaleProvider");
        if (browserDirectionIssue(path, writes, browserMemo)) issue(node, "runtime Web document direction override");
        if (!path.isJSXOpeningElement()) return;
        const tag = propertyName(node.name);
        if (tag === "html" && node !== root) issue(node, "noncanonical HTML document root");
        if (tag !== "html" && tag !== "body") return;
        for (const attribute of path.get("attributes")) {
          if (attribute.isJSXSpreadAttribute()) {
            if (!root || !isExpoDocumentSpread(attribute, tag)) {
              issue(attribute.node, "document spread must originate from the matching Expo server attributes");
            }
            continue;
          }
          if (!attribute.isJSXAttribute()) continue;
          const name = propertyName(attribute.node.name);
          if ((tag === "body" && (name === "dir" || name === "lang")) || documentStyleIssue(attribute)) {
            issue(attribute.node, "noncanonical document direction override");
          }
        }
      },
    });
  } catch (error) {
    issue(error.node, "authored source lexical analysis failed");
  }
  return [...new Set(issues)];
}

// This is source-only admission of the native SPA document, not a renderer.
function spaDocumentViolations(source, file) {
  const errors = [];
  const document = parseHtml(source, { sourceCodeLocationInfo: true, onParseError: error => errors.push(error.code) });
  const html = document.childNodes.find(node => node.tagName === "html");
  const body = html?.childNodes.find(node => node.tagName === "body");
  const attr = (node, name) => node?.attrs?.find(item => item.name === name)?.value;
  const root = body?.childNodes.filter(node => node.tagName === "div" && attr(node, "id") === "root");
  if (errors.length || !html?.sourceCodeLocation?.startTag || !body?.sourceCodeLocation?.startTag ||
      attr(html, "lang") !== "ar" || attr(html, "dir") !== "rtl" ||
      attr(body, "lang") !== undefined || attr(body, "dir") !== undefined ||
      attr(html, "style") !== undefined || attr(body, "style") !== undefined ||
      root?.length !== 1 || root[0].childNodes.length !== 0) {
    return [file + ": native SPA must provide one explicit Arabic RTL document and empty Expo root"];
  }
  return [];
}

export function verifyRtl(checkout = checkoutRoot) {
  const root = resolve(checkout);
  const issues = [];
  const seenDocuments = new Set();
  let filesChecked = 0;
  const name = file => relative(root, file).replaceAll("\\", "/") || ".";
  function inspect(file, optional = false) {
    try {
      const entry = lstatSync(file, { throwIfNoEntry: false });
      if (!entry) {
        if (!optional) issues.push(name(file) + ": missing RTL source entry");
        return null;
      }
      if (entry.isSymbolicLink() || !samePath(realpathSync(file), resolve(file)) || (entry.isFile() && entry.nlink !== 1)) {
        issues.push(name(file) + ": RTL source link or hardlink is not admitted");
        return null;
      }
      return entry;
    } catch {
      issues.push(name(file) + ": RTL source entry could not be verified");
      return null;
    }
  }
  function directory(file, optional = false) {
    const entry = inspect(file, optional);
    if (!entry) return false;
    if (entry.isDirectory()) return true;
    issues.push(name(file) + ": expected real directory");
    return false;
  }
  function read(file, checker) {
    try {
      const { bytes } = readVerifiedFile(file, 4 * 1024 * 1024);
      issues.push(...checker(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
    } catch {
      issues.push(name(file) + ": unreadable, changed or non-UTF-8 authored source");
    }
  }
  function scan(folder) {
    let entries;
    try { entries = readdirSync(folder, { withFileTypes: true }); }
    catch { issues.push(name(folder) + ": RTL source inventory unavailable"); return; }
    for (const entry of entries) {
      const file = join(folder, entry.name);
      const info = inspect(file);
      if (!info) continue;
      if (info.isDirectory()) {
        if (entry.name === "__tests__") continue;
        if (generated.has(entry.name.toLowerCase())) issues.push(name(file) + ": unexpected generated directory in RTL source");
        else scan(file);
      } else if (info.isFile()) {
        if (!extensions.has(extname(entry.name).toLowerCase()) || /\.(?:test|spec)\.[mc]?[jt]sx?$/i.test(entry.name)) continue;
        const path = name(file);
        if (documents.has(path)) seenDocuments.add(path);
        filesChecked++;
        read(file, source => sourceViolations(source, path));
      } else issues.push(name(file) + ": expected regular file or directory");
    }
  }
  // Scan every source-bearing shared workspace owner and service client,
  // not only the original rendering packages. Workspace structure owns the
  // placement convention; RTL analysis does not resolve dependencies or
  // inspect backend code, generated outputs or isolated test fixtures.
  function scanOwners(area, sourceDir, required = []) {
    const base = join(root, area);
    if (!directory(base)) return;
    let entries;
    try { entries = readdirSync(base); }
    catch { issues.push(name(base) + ": RTL owner inventory unavailable"); return; }
    for (const owner of new Set([...required, ...entries])) {
      const folder = join(base, owner);
      if (!directory(folder)) continue;
      const source = join(folder, sourceDir);
      if (directory(source)) scan(source);
    }
  }

  if (!directory(root)) return { filesChecked, issues };
  if (directory(join(root, "apps"))) {
    for (const app of apps) {
      const owner = join(root, "apps", app);
      if (!directory(owner)) continue;
      for (const dir of ["app", "src"]) {
        const folder = join(owner, dir);
        if (directory(folder, dir === "src")) scan(folder);
      }
    }
  }
  for (const document of spaDocuments) {
    const spa = join(root, document);
    if (!directory(dirname(spa))) continue;
    const entry = inspect(spa);
    if (entry?.isFile()) {
      seenDocuments.add(document);
      filesChecked++;
      read(spa, source => spaDocumentViolations(source, document));
    } else if (entry) issues.push(document + ": expected native SPA document file");
  }
  const manifest = join(root, "packages", "tamagui-config", "package.json");
  const manifestEntry = inspect(manifest);
  if (manifestEntry && !manifestEntry.isFile()) issues.push(name(manifest) + ": expected document owner manifest file");
  if (manifestEntry?.isFile()) read(manifest, source => {
    try {
      if (JSON.parse(source).exports?.["./web-document"] === "./src/web-document.tsx") return [];
    } catch { /* invalid manifest */ }
    return [name(manifest) + ": canonical Arabic document export must resolve to its owner"];
  });
  scanOwners("packages", "src", ["design-system", "tamagui-config"]);
  scanOwners("services", "clients");
  for (const doc of documents) if (!seenDocuments.has(doc)) issues.push(doc + ": canonical Arabic document missing or not admitted");
  return { filesChecked, issues: [...new Set(issues)] };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { filesChecked, issues } = verifyRtl();
  if (issues.length) {
    console.error("EXPO_RTL_SOURCE_GUARD=FAIL");
    for (const issue of issues) console.error(" - " + issue);
    process.exitCode = 1;
  } else console.log("EXPO_RTL_SOURCE_GUARD=PASS files=" + filesChecked + " native_runtime=NOT_RUN");
}
