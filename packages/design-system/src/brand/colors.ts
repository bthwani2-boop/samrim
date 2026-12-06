export const brandRoots = Object.freeze({
  brandAction: "#F36B21",
  surfaceBase: "#FFFFFF",
  brandStructure: "#102B4E",
  brandTurquoise: "#83DDF3",
  brandBurgundy: "#7B1E3A"
} as const);

export type BrandRoot = keyof typeof brandRoots;

// Convert only the opaque sRGB hex tokens authored by this design authority.
export function alpha(color: string, opacity: number): string {
  if (typeof color !== "string" || color.length !== 7 || !/^#[0-9a-f]{6}$/i.test(color)) {
    throw new Error("Expected a six-digit sRGB hex color");
  }
  if (!Number.isFinite(opacity) || opacity < 0 || opacity > 1) {
    throw new Error("Expected a finite opacity between zero and one");
  }
  const rgb = Number.parseInt(color.slice(1), 16);
  return `rgba(${(rgb >> 16) & 255}, ${(rgb >> 8) & 255}, ${rgb & 255}, ${opacity})`;
}

export const brandScale = Object.freeze({
  action: Object.freeze({
    50: "#FFF7F0",
    100: "#FDE9D9",
    200: "#FBCBAD",
    300: "#F8AB7D",
    400: "#F58B50",
    500: brandRoots.brandAction,
    600: "#D95B19",
    700: "#C2410C",
    800: "#9A3412",
    900: "#7C2D12"
  } as const),
  structure: Object.freeze({
    50: "#ECF3F8",
    100: "#D8E5EF",
    200: "#AEC9DD",
    300: "#7AA5C5",
    400: "#477DA5",
    500: "#205677",
    600: brandRoots.brandStructure,
    700: "#0D2442",
    800: "#0A1E37",
    900: "#071628"
  } as const),
  surface: Object.freeze({
    0: brandRoots.surfaceBase,
    50: "#FFF7F0",
    100: "#F8F5F0",
    200: "#EFE9E0",
    300: "#E3DACE",
    400: "#D2C7B8"
  } as const)
} as const);

export const statusScale = Object.freeze({
  successSoft: "#ECFDF3",
  success: "#1F8B4C",
  successStrong: "#16653A",
  warningSoft: "#FFFBEB",
  warning: "#B96A06",
  warningStrong: "#8E5204",
  dangerSoft: "#FEF2F2",
  danger: "#C43B35",
  dangerStrong: "#9B2F2B",
  infoSoft: "#EFF6FF",
  info: "#295FAA",
  infoStrong: "#214D89"
} as const);

export const colorRoles = Object.freeze({
  brandAction: brandRoots.brandAction,
  brandTurquoise: brandRoots.brandTurquoise,
  brandBurgundy: brandRoots.brandBurgundy,
  brandActionHover: brandScale.action[600],
  brandActionPressed: brandScale.action[700],
  brandActionSoft: brandScale.action[50],
  brandActionTint: alpha(brandRoots.brandAction, 0.12),

  surfaceBase: brandRoots.surfaceBase,
  surfaceWarm: brandScale.surface[50],
  surfaceMuted: brandScale.surface[100],
  surfaceInset: brandScale.surface[200],
  surfaceOverlay: alpha(brandRoots.surfaceBase, 0.86),
  overlayScrim: alpha("#020617", 0.57),
  mediaScrimStrong: alpha("#0F172A", 0.78),

  brandStructure: brandRoots.brandStructure,
  brandStructureElevated: brandScale.structure[500],
  brandStructureSoft: brandScale.structure[50],
  brandStructureTint: alpha(brandRoots.brandStructure, 0.12),

  textPrimary: brandRoots.brandStructure,
  textSecondary: brandScale.structure[500],
  textMuted: alpha(brandRoots.brandStructure, 0.68),
  textInverse: brandRoots.surfaceBase,
  textOnMediaMuted: alpha(brandRoots.surfaceBase, 0.4),
  textOnMediaStrong: alpha(brandRoots.surfaceBase, 0.9),

  borderSubtle: alpha(brandRoots.brandStructure, 0.1),
  borderStrong: alpha(brandRoots.brandStructure, 0.18),
  focusRing: brandScale.action[700],

  actionBackground: brandScale.action[700],
  actionText: brandScale.action[700],
  interactiveText: brandScale.action[700],

  success: statusScale.successStrong,
  successText: statusScale.successStrong,
  warning: statusScale.warningStrong,
  warningText: statusScale.warningStrong,
  danger: statusScale.dangerStrong,
  dangerText: statusScale.dangerStrong,
  info: statusScale.infoStrong,
  infoText: statusScale.infoStrong,

  shadowBase: "#000000"
} as const);

export type ColorRole = keyof typeof colorRoles;

export const neutralScale = Object.freeze({
  0: "#FFFFFF",
  50: "#F8FAFC",
  100: "#F1F5F9",
  200: "#E2E8F0",
  300: "#CBD5E1",
  400: "#94A3B8",
  500: "#64748B",
  600: "#475569",
  700: "#334155",
  800: "#1E293B",
  900: "#0F172A",
  950: "#020617"
} as const);
