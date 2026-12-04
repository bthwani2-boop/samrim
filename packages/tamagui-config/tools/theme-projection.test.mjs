import assert from "node:assert/strict";
import test from "node:test";
import { brandRoots, brandScale, colorRoles, neutralScale } from "@bthwani/design-system";
import { themes } from "@bthwani/design-system/theme";
import { defaultConfig } from "@tamagui/config/v6";
import { tamaguiConfig } from "../src/index.ts";

const value = entry => entry?.val ?? entry;
const expectedRamp = {
  light: [
    themes.light.background, brandScale.surface[100], brandScale.surface[200],
    brandScale.surface[300], brandScale.surface[400], brandScale.structure[200],
    brandScale.structure[300], brandScale.structure[400], brandScale.structure[500],
    brandScale.structure[600], brandScale.structure[700],
  ],
  dark: [
    neutralScale[950], neutralScale[900], neutralScale[800], neutralScale[700],
    neutralScale[600], neutralScale[500], neutralScale[400], neutralScale[300],
    neutralScale[200], neutralScale[100], neutralScale[50],
  ],
};

test("Tamagui v6 uses only the admitted roots and the upstream key grammar and explicit owner-derived semantic roles", () => {
  assert.deepEqual(Object.keys(tamaguiConfig.themes).sort(), ["dark", "light"]);
  for (const mode of ["light", "dark"]) {
    // createTamagui merges absolute color tokens into each resolved theme.
    // Only the two absolutes and the explicit owner-derived semantic aliases are admitted.
    assert.deepEqual(Object.keys(tamaguiConfig.themes[mode]).sort(),
      [...Object.keys(defaultConfig.themes[mode]), "black", "white", "surface", "text-secondary", "interactive-text", "action-soft", "warning-text", "danger-text"].sort());
    assert.equal(value(tamaguiConfig.themes[mode].white), brandRoots.surfaceBase);
    assert.equal(value(tamaguiConfig.themes[mode].black), colorRoles.shadowBase);
  }
});

for (const mode of ["light", "dark"]) {
  test(mode + " actual Tamagui variables project the authored semantic roles", () => {
    const source = themes[mode];
    const actual = tamaguiConfig.themes[mode];
    const roles = {
      surface: source.surface,
      "text-secondary": source.colorSecondary,
      "interactive-text": source.interactiveText,
      "action-soft": source.actionSoft,
      "warning-text": source.warningText,
      "danger-text": source.dangerText,
      background: source.background,
      "background-hover": source.surfaceRaised,
      "background-press": source.surfaceInset,
      "background-focus": source.surfaceRaised,
      "background-active": source.surfaceRaised,
      "border-color": source.borderColor,
      "border-color-hover": source.borderColorStrong,
      "border-color-press": source.borderColorStrong,
      "border-color-focus": source.focusRing,
      color: source.color,
      "color-hover": source.color,
      "color-press": source.color,
      "color-focus": source.color,
      "placeholder-color": source.colorMuted,
      "outline-color": source.focusRing,
      "accent-background": source.actionBackground,
      "accent-color": source.onAction,
    };
    for (const [key, expected] of Object.entries(roles)) {
      assert.equal(value(actual[key]), expected, key);
    }
    assert.deepEqual(expectedRamp[mode].map((_, index) => value(actual["color-" + (index + 1)])),
      expectedRamp[mode]);
    for (let step = 1; step <= 7; step++) {
      const key = "shadow-" + step;
      assert.equal(value(actual[key]), defaultConfig.themes[mode][key], key);
    }
    assert.equal(value(actual["shadow-color"]), value(actual["shadow-3"]));
  });
}

test("the default Tailwind color pack is not an additional authored palette", () => {
  const colors = tamaguiConfig.tokens.color;
  assert.deepEqual(Object.keys(colors).map(key => key.replace(/^\$/, "")).sort(), ["black", "white"]);
  assert.equal(value(colors.white ?? colors.$white), brandRoots.surfaceBase);
  assert.equal(value(colors.black ?? colors.$black), colorRoles.shadowBase);
});
