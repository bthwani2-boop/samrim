#!/usr/bin/env node
// Static Arabic direction ownership; native and Web runtime acceptance remain separate.
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "@babel/parser";
import babelTraverse from "@babel/traverse";
import { readVerifiedFile, samePath } from "../security/verify-secrets.mjs";

const traverse = babelTraverse.default;
const checkoutRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const apps = ["customer", "merchant", "captain"];
const documents = new Set(["apps/customer/app/+html.tsx", "apps/merchant/app/+html.tsx"]);
const extensions = new Set([".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts"]);
const generated = new Set(["node_modules", ".git", ".expo", ".next", ".nx"]);
const mutationNames = new Set(["forceRTL", "allowRTL", "swapLeftAndRightInRTL"]);
const readonlyNames = new Set(["isRTL", "doLeftAndRightSwapInRTL"]);
const functions = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression", "ObjectMethod", "ClassMethod", "ClassPrivateMethod"]);
const memberTypes = new Set(["MemberExpression", "OptionalMemberExpression"]);
const allowedValues = new Map([
  ["textAlign", new Set(["auto", "center", "start", "end", "justify"])],
  ["flexDirection", new Set(["row", "column", "column-reverse"])],
  ["direction", new Set(["auto", "inherit", "initial", "unset"])],
  ["writingDirection", new Set(["auto", "inherit", "initial", "unset"])],
  ["dir", new Set(["auto"])],
]);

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

// Analyze only authored string expressions. Opaque values remain unknown;
// exhausting the finite-domain budget is a distinct, rejecting outcome.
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

function strings(value) {
  const node = unwrap(value);
  if (!node) return [null];
  if (node.type === "StringLiteral") return [node.value];
  if (node.type === "TemplateLiteral") {
    let domain = [node.quasis[0].value.cooked];
    for (let index = 0; index < node.expressions.length; index++) {
      domain = concatenate(concatenate(domain, strings(node.expressions[index])),
        [node.quasis[index + 1].value.cooked]);
    }
    return domain;
  }
  if (node.type === "ConditionalExpression") {
    return union(strings(node.consequent), strings(node.alternate));
  }
  if (node.type === "BinaryExpression" && node.operator === "+") {
    return concatenate(strings(node.left), strings(node.right));
  }
  return [null];
}

function propertyNames(node, computed = false) {
  if (!computed && ["Identifier", "JSXIdentifier"].includes(node?.type)) return [node.name];
  return strings(node);
}

function propertyName(node, computed = false) {
  const names = propertyNames(node, computed);
  return names.length === 1 && typeof names[0] === "string" ? names[0] : null;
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

function authorityNames(node, parent) {
  if (memberTypes.has(node.type)) return propertyNames(node.property, node.computed);
  if (node.type === "ObjectProperty" && parent?.type === "ObjectPattern") {
    return propertyNames(node.key, node.computed);
  }
  if (node.type === "ImportSpecifier") return propertyNames(node.imported);
  if (node.type === "Identifier" || node.type === "JSXIdentifier") return [node.name];
  return [];
}

// Classify assignment targets using their grammar, never their immediate parent.
// A known RHS belongs only to a simple "=" write; destructuring, iteration,
// compound writes and removal cannot prove the resulting directional value.
function writeTargets(tree) {
  const targets = new Map();
  function mark(value, directValue = null) {
    const node = unwrap(value);
    if (!node) return;
    if (memberTypes.has(node.type)) {
      targets.set(node, directValue);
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
      mark(node.left, node.operator === "=" ? node.right : null);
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

// The HTTP owner uses direction for message framing, not presentation.
// Prove its actual lexical binding and immediate literal options argument;
// ambiguous options or a different binding remain subject to the guard.
function httpMessageOptions(path) {
  const object = path.parentPath;
  const call = object.parentPath;
  if (!call?.isCallExpression() || call.node.arguments[1] !== object.node ||
      call.node.arguments.length !== 2 || call.node.arguments[0].type === "SpreadElement" ||
      call.node.callee.type !== "Identifier") return false;
  const binding = call.scope.getBinding(call.node.callee.name);
  if (!binding?.constant || !binding.path.isImportSpecifier() ||
      binding.path.node.importKind === "type" ||
      propertyName(binding.path.node.imported) !== "readBoundedJSON") return false;
  const declaration = binding.path.parentPath.node;
  if (declaration.source.value !== "@bthwani/http-json" || declaration.importKind === "type") return false;
  const names = object.node.properties.map(property =>
    property.type === "ObjectProperty" ? propertyName(property.key, property.computed) : null);
  return !names.includes(null) && names.filter(name => name === "direction").length === 1;
}

const httpDirectionValues = new Set(["request", "response"]);

export function sourceViolations(source, filename) {
  const file = filename.replaceAll("\\", "/");
  const issues = [];
  const issue = (node, label) => issues.push(file + ":" + (node?.loc?.start?.line ?? 1) + " " + label);
  let tree;
  try { tree = ast(source, file); }
  catch (error) {
    return [file + ":" + (error.loc?.line ?? 1) + " invalid authored source syntax"];
  }
  const canonical = documents.has(file);
  const root = canonical ? documentRoot(tree.program) : null;
  if (canonical && (!root || !rootAttributesValid(root))) issue(root, "canonical Arabic document must return one explicit html lang=ar dir=rtl root");
  const managers = new Set(["I18nManager"]);
  traverse(tree, {
    noScope: true,
    ImportSpecifier({ node }) {
      if (propertyName(node.imported) === "I18nManager") managers.add(node.local.name);
    },
  });
  function checkValue(name, value, node, messageDirection = false) {
    const permitted = messageDirection ? httpDirectionValues : allowedValues.get(name);
    if (!permitted) return;
    if (strings(value).some(literal => !permitted.has(literal))) {
      issue(node, messageDirection ? "unverified HTTP message direction" : "physical or unverified layout direction: " + name);
    }
  }
  const writes = writeTargets(tree);
  try {
    traverse(tree, {
      enter(path) {
        const { node, parent } = path;
        const names = authorityNames(node, parent);
        if (names.includes(exhausted)) issue(node, "property name analysis exceeds admitted finite domain");
        if (nativeAuthorityIssue(node, parent, managers, writes, names)) issue(node, "runtime native RTL override or unverified native manager access");
        if (names.includes("LocaleProvider")) issue(node, "Expo Router manual LocaleProvider");
        if (path.isJSXOpeningElement()) {
          if (propertyName(node.name) === "html" && node !== root) issue(node, "noncanonical HTML document root");
          for (const attr of node.attributes) {
            if (attr.type !== "JSXAttribute") continue;
            const name = propertyName(attr.name);
            if (node === root && name === "dir") continue;
            checkValue(name, attr.value, attr);
          }
        }
        if ((path.isObjectProperty() || path.isObjectMethod()) && path.parentPath.isObjectExpression()) {
          const keys = propertyNames(node.key, node.computed);
          if (keys.includes(exhausted)) issue(node, "property name analysis exceeds admitted finite domain");
          for (const name of keys) {
            checkValue(name, node.value, node, name === "direction" && keys.length === 1 && httpMessageOptions(path));
          }
        }
        if (writes.has(node)) {
          for (const name of propertyNames(node.property, node.computed)) checkValue(name, writes.get(node), node);
        }
      },
    });
  } catch (error) {
    issue(error.node, "authored source lexical analysis failed");
  }
  return [...new Set(issues)];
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
  for (const doc of documents) if (!seenDocuments.has(doc)) issues.push(doc + ": canonical Arabic document missing or not admitted");
  if (directory(join(root, "packages"))) {
    for (const pkg of ["design-system", "tamagui-config"]) {
      const owner = join(root, "packages", pkg);
      if (directory(owner) && directory(join(owner, "src"))) scan(join(owner, "src"));
    }
  }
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
