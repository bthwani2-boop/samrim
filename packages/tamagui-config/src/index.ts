import { alpha, brandRoots, brandScale, colorRoles, neutralScale } from "@bthwani/design-system";
import { themes as brandThemes } from "@bthwani/design-system/theme";
import type { V6Theme } from "@tamagui/config/v6";
import { createV6Config } from "@tamagui/config/v6-base";
import { createTamagui } from "tamagui";
import { animations } from "./animations";

// Project the authored palette into the upstream v6 grammar. The adaptive
// ramp goes from background to foreground in each scheme. The renderer owns
// only the shadow intensity scale, not the underlying color.
const ramps = {
  light: [
    brandThemes.light.background, brandScale.surface[100], brandScale.surface[200],
    brandScale.surface[300], brandScale.surface[400], brandScale.structure[200],
    brandScale.structure[300], brandScale.structure[400], brandScale.structure[500],
    brandScale.structure[600], brandScale.structure[700],
  ],
  dark: [
    neutralScale[950], neutralScale[900], neutralScale[800], neutralScale[700],
    neutralScale[600], neutralScale[500], neutralScale[400], neutralScale[300],
    neutralScale[200], neutralScale[100], neutralScale[50],
  ],
} as const;

const shadowOpacities = {
  light: [0.03, 0.06, 0.1, 0.17, 0.26, 0.36, 0.5],
  dark: [0.15, 0.23, 0.33, 0.45, 0.65, 0.8, 0.9],
} as const;

function makeTheme(mode: "light" | "dark") {
  const source = brandThemes[mode];
  const ramp = ramps[mode];
  const shadow = (step: 0 | 1 | 2 | 3 | 4 | 5 | 6) =>
    alpha(source.shadowColor, shadowOpacities[mode][step]);

  // Explicit semantic aliases retain the design-system as the sole color
  // authority, including roles not expressible by the upstream neutral ramp.
  const semantic = {
    surface: source.surface,
    "text-secondary": source.colorSecondary,
    "interactive-text": source.interactiveText,
    "action-soft": source.actionSoft,
    "warning-text": source.warningText,
    "danger-text": source.dangerText,
  };
  return {
    ...semantic,
    "color-1": ramp[0],
    "color-2": ramp[1],
    "color-3": ramp[2],
    "color-4": ramp[3],
    "color-5": ramp[4],
    "color-6": ramp[5],
    "color-7": ramp[6],
    "color-8": ramp[7],
    "color-9": ramp[8],
    "color-10": ramp[9],
    "color-11": ramp[10],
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
    "shadow-1": shadow(0),
    "shadow-2": shadow(1),
    "shadow-3": shadow(2),
    "shadow-4": shadow(3),
    "shadow-5": shadow(4),
    "shadow-6": shadow(5),
    "shadow-7": shadow(6),
    "shadow-color": shadow(2),
  } satisfies V6Theme;
}

// Use the native v6 configuration seam without its optional Tailwind palette.
// Only the two currently admitted schemes and absolute white/black remain.
export const tamaguiConfig = createTamagui({
  ...createV6Config({
    themes: {
      light: makeTheme("light"),
      dark: makeTheme("dark"),
    },
    colorTokens: { white: brandRoots.surfaceBase, black: colorRoles.shadowBase },
  }),
  animations,
});

type BthwaniTamaguiConfig = typeof tamaguiConfig;
declare module "tamagui" {
  interface TamaguiCustomConfig extends BthwaniTamaguiConfig {}
}
