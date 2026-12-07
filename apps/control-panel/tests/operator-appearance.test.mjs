import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "@babel/parser";
import { themes } from "@bthwani/design-system/theme";
import { theme } from "antd";
import { operatorTheme } from "../src/providers/operator-theme.ts";

for (const [name, colors] of Object.entries(themes)) {
  test(name + " Ant projection preserves semantic surfaces, text, action and status", () => {
    const config = operatorTheme(name);
    const actual = theme.getDesignToken(config);
    for (const [role, value] of Object.entries({
      colorText: colors.color,
      colorTextHeading: colors.color,
      colorTextSecondary: colors.colorSecondary,
      colorTextDescription: colors.colorSecondary,
      colorBgLayout: colors.background,
      colorBgContainer: colors.surface,
      colorBgElevated: colors.surfaceRaised,
      colorLink: colors.interactiveText,
      colorPrimary: colors.actionBackground,
      colorPrimaryHover: colors.actionHover,
      colorPrimaryActive: colors.actionPressed,
      colorSuccess: colors.success,
      colorWarning: colors.warning,
      colorError: colors.danger,
      colorInfo: colors.info,
      controlOutline: colors.focusRing,
    })) assert.equal(actual[role], value, role);
    assert.equal(config.components.Button.primaryColor, colors.onAction);
    assert.equal(actual.linkDecoration, "underline");
  });
}

test("all authored Operator Alert consumers use Ant 6 title rather than deprecated message", () => {
  const roots = ["../app/", "../src/"].map(path => fileURLToPath(new URL(path, import.meta.url)));
  let alerts = 0;
  for (const file of roots.flatMap(root => readdirSync(root, { recursive: true, withFileTypes: true }))) {
    if (!file.isFile() || !file.name.endsWith(".tsx") || /(?:^|[\\/])(?:node_modules|\.next|coverage)(?:[\\/]|$)/.test(file.parentPath)) continue;
    const path = join(file.parentPath, file.name);
    const ast = parse(readFileSync(path, "utf8"), { sourceType: "module", plugins: ["typescript", "jsx"] });
    const aliases = new Set(ast.program.body.filter(node => node.type === "ImportDeclaration" && node.source.value === "antd")
      .flatMap(node => node.specifiers.filter(specifier => specifier.type === "ImportSpecifier" && specifier.imported.name === "Alert").map(specifier => specifier.local.name)));
    if (!aliases.size) continue;
    function walk(node) {
      if (!node || typeof node !== "object") return;
      if (node.type === "JSXOpeningElement" && node.name.type === "JSXIdentifier" && aliases.has(node.name.name)) {
        alerts++;
        assert.ok(!node.attributes.some(attribute => attribute.type === "JSXAttribute" && attribute.name.name === "message"), path);
      }
      for (const child of Object.values(node)) {
        if (Array.isArray(child)) child.forEach(walk);
        else if (child && typeof child === "object") walk(child);
      }
    }
    walk(ast);
  }
  assert.ok(alerts > 0, "no Operator Alert consumers inspected");
});

test("server HTML and initial Ant theme agree before preference restoration", () => {
  const layout = readFileSync(new URL("../app/layout.tsx", import.meta.url), "utf8");
  const provider = readFileSync(new URL("../src/providers/operator-appearance-provider.tsx", import.meta.url), "utf8");
  assert.match(layout, /<html lang="ar" dir="rtl" data-theme="light">/);
  assert.match(provider, /useState\(false\)/);
  assert.match(provider, /useLayoutEffect\(\(\) => \{\s*document\.documentElement\.dataset\.theme = themeName;/);
});
