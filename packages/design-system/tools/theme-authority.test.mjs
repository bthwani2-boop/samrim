import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { alpha, brandRoots, brandScale, colorRoles, neutralScale, statusScale } from "../src/brand/colors.ts";
import {
  darkThemeColors, isThemePreference, lightThemeColors, resolveTheme,
  resolveThemeName, themePreferences, themes,
} from "../src/semantics/themes.ts";
import { generateThemeCss, themeToCssVariables } from "../src/web/css-projection.ts";
import { verifyGeneratedThemeCss } from "./generate-theme-css.mjs";

const root = new URL("../../../", import.meta.url);
const read = path => readFileSync(new URL(path, root), "utf8");
const exists = path => existsSync(new URL(path, root));

// The approved brand anchors are regression expectations, not another
// palette consumed by a renderer.
test("the authored brand anchors and semantic roles remain stable", () => {
  assert.deepEqual(brandRoots, {
    brandAction: "#F36B21", surfaceBase: "#FFFFFF", brandStructure: "#102B4E",
    brandTurquoise: "#83DDF3", brandBurgundy: "#7B1E3A",
  });
  assert.deepEqual(Object.keys(lightThemeColors).sort(), Object.keys(darkThemeColors).sort());
  assert.equal(themes.light, lightThemeColors);
  assert.equal(themes.dark, darkThemeColors);
  for (const colors of Object.values(themes)) {
    for (const role of ["brandAction", "brandStructure", "brandTurquoise", "brandBurgundy"]) {
      assert.equal(colors[role], brandRoots[role]);
    }
  }
});

test("authored opaque sRGB tokens convert to exact rgba values", () => {
  assert.equal(alpha("#F36B21", 0.12), "rgba(243, 107, 33, 0.12)");
  assert.equal(alpha("#abcdef", 1), "rgba(171, 205, 239, 1)");
  assert.equal(alpha("#000000", 0), "rgba(0, 0, 0, 0)");
});

test("alpha rejects invalid or unsupported color and opacity inputs", () => {
  for (const color of [undefined, null, 123456, "", "123456", "#abc", "#12345678", "#12zz56", "#123456\n", "rgb(1, 2, 3)", "rgba(1, 2, 3, 0.5)"]) {
    assert.throws(() => alpha(color, 0.5), /six-digit sRGB/);
  }
  for (const opacity of [undefined, null, "0.5", NaN, Infinity, -Infinity, -0.01, 1.01]) {
    assert.throws(() => alpha("#123456", opacity), /finite opacity/);
  }
});

test("appearance preferences resolve through the semantic owner and reject invalid choices", () => {
  assert.deepEqual(themePreferences, ["system", "light", "dark"]);
  assert.ok(themePreferences.every(isThemePreference));
  for (const invalid of [null, undefined, false, "", "Light", "other", {}]) {
    assert.equal(isThemePreference(invalid), false);
  }
  for (const scheme of ["light", "dark", "unspecified", null, undefined]) {
    assert.equal(resolveThemeName("light", scheme), "light");
    assert.equal(resolveThemeName("dark", scheme), "dark");
    assert.equal(resolveThemeName("system", scheme), scheme === "dark" ? "dark" : "light");
    assert.equal(resolveThemeName("invalid", scheme), scheme === "dark" ? "dark" : "light");
  }
  assert.equal(resolveTheme("light"), lightThemeColors);
  assert.equal(resolveTheme("dark"), darkThemeColors);
  assert.equal(resolveTheme("invalid"), lightThemeColors);
});

// WCAG 2.2 relative luminance and contrast (1.4.3, 1.4.11).
// Every admitted pair below uses opaque sRGB colors. Do not discard alpha
// and claim contrast for an unknown compositing backdrop.
function luminance(hex) {
  assert.match(hex, /^#[0-9a-f]{6}$/i, "Contrast pair requires opaque sRGB");
  return [0, 2, 4].map((index) => {
    const value = Number.parseInt(hex.slice(index + 1, index + 3), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  }).reduce((sum, value, index) => sum + value * [0.2126, 0.7152, 0.0722][index], 0);
}

for (const [name, colors] of Object.entries(themes)) {
  test(name + " semantic text and focus pairs meet the source contrast thresholds", () => {
    for (const [foreground, background, minimum] of [
      ["color", "background", 4.5], ["color", "surface", 4.5],
      ["onAction", "actionBackground", 4.5], ["actionText", "background", 4.5],
      ["successText", name === "light" ? "successSoft" : "surface", 4.5],
      ["warningText", name === "light" ? "warningSoft" : "surface", 4.5],
      ["dangerText", name === "light" ? "dangerSoft" : "surface", 4.5],
      ["focusRing", "background", 3],
    ]) {
      const a = luminance(colors[foreground]), b = luminance(colors[background]);
      const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      assert.ok(ratio >= minimum, name + " " + foreground + "/" + background + ": " + ratio);
    }
  });
}

test("both browser projections expose the same semantic variables without renderer-owned scales", () => {
  verifyGeneratedThemeCss();
  const light = themeToCssVariables(lightThemeColors);
  const dark = themeToCssVariables(darkThemeColors);
  assert.deepEqual(Object.keys(light).sort(), Object.keys(dark).sort());
  const css = read("packages/design-system/theme.css");
  for (const vars of [light, dark]) {
    for (const [name, value] of Object.entries(vars)) {
      assert.ok(css.includes(name + ": " + value + ";"), "Missing projected role " + name);
    }
  }
  assert.doesNotMatch(css, /--(?:space|size|radius|duration|elevation|font-size|font-family|breakpoint|z)-/);
});

test("Operator and mobile renderers consume the one semantic authority", () => {
  const html = read("apps/control-panel/index.html");
  const entry = read("apps/control-panel/app/main.tsx");
  const provider = read("apps/control-panel/src/providers/operator-appearance-provider.tsx");
  assert.match(html, /<html lang="ar" dir="rtl" data-theme="light">/);
  assert.match(entry, /import "@bthwani\/design-system\/theme\.css"/);
  assert.match(provider, /from "@bthwani\/design-system\/theme"/);
  assert.doesNotMatch(provider, /from "(?:antd|@ant-design\/)/);
  assert.equal(exists("apps/control-panel/src/providers/operator-theme.ts"), false, "Retired Ant theme projection must remain absent");
  const operatorPkg = JSON.parse(read("apps/control-panel/package.json"));
  assert.equal(operatorPkg.dependencies.antd, undefined);
  assert.equal(operatorPkg.dependencies.next, undefined);
  const rendererManifest = JSON.parse(read("packages/expo-experience/package.json"));
  assert.equal(rendererManifest.main, undefined);
  assert.equal(rendererManifest.types, undefined);
  assert.equal(rendererManifest.exports["."], undefined);
  assert.equal(exists("packages/expo-experience/src/index.ts"), false, "Retired forwarding entrypoint must remain absent");
  const appearanceController = read("packages/expo-experience/src/appearance-controller.ts");
  assert.match(appearanceController, /from "@bthwani\/design-system\/theme"/);
  assert.doesNotMatch(appearanceController, /from "(?:@tamagui\/|tamagui)/);
  assert.equal(exists("packages/tamagui-config/package.json"), false, "Retired Tamagui package must remain absent");
  const appearance = read("packages/expo-experience/src/appearance.tsx");
  assert.match(appearance, /from "@bthwani\/design-system\/theme"/);
  assert.doesNotMatch(appearance, /if\s*\(\s*!ready\s*\)\s*return null/);
  assert.doesNotMatch(appearance, /from "(?:@tamagui\/|tamagui)/);
  for (const app of ["customer", "merchant", "captain"]) {
    const pkg = JSON.parse(read("apps/" + app + "/package.json"));
    assert.equal(pkg.dependencies["@bthwani/expo-experience"], "workspace:*");
    assert.equal(pkg.dependencies["@bthwani/tamagui-config"], undefined);
    assert.equal(pkg.dependencies["@bthwani/design-system"], undefined);
  }
});

test("Operator delegates preference admission and resolution to the semantic owner", () => {
  const provider = read("apps/control-panel/src/providers/operator-appearance-provider.tsx");
  assert.match(provider, /import\s*\{[^}]*\bisThemePreference\b[^}]*\}\s*from "@bthwani\/design-system\/theme"/s);
  assert.match(provider, /\bresolveThemeName\(pref,/);
  assert.doesNotMatch(provider, /\?\s*"light"\s*:\s*"system"|:\s*"light"\s*\}\)|as\s+AppearancePreference/);
});

test("the complete authored palette and preference vocabulary are immutable across all projections", () => {
  const css = generateThemeCss();
  const records = [brandRoots, brandScale, ...Object.values(brandScale), colorRoles, neutralScale,
    statusScale, themes, lightThemeColors, darkThemeColors, themePreferences];
  for (const record of records) {
    assert.ok(Object.isFrozen(record));
    const key = Object.keys(record)[0];
    const original = record[key];
    assert.throws(() => { record[key] = "synthetic-unadmitted"; }, TypeError);
    assert.throws(() => { delete record[key]; }, TypeError);
    assert.throws(() => Object.defineProperty(record, "extra", { value: "synthetic" }), TypeError);
    assert.equal(record[key], original);
  }
  assert.throws(() => themePreferences.push("synthetic-unadmitted"), TypeError);
  assert.equal(isThemePreference("synthetic-unadmitted"), false);
  assert.equal(resolveTheme("light").brandAction, brandRoots.brandAction);
  assert.equal(resolveTheme("dark").brandAction, brandRoots.brandAction);
  assert.equal(colorRoles.actionBackground, brandScale.action[700]);
  assert.equal(generateThemeCss(), css);
});
