import { type ThemeName, themes } from "@bthwani/design-system/theme";
import { type ThemeConfig, theme } from "antd";

// Project authored semantic roles after the native algorithm derives its other tokens.
function createOperatorTheme(name: ThemeName): ThemeConfig {
  const colors = themes[name];
  const token = {
    colorPrimary: colors.actionBackground,
    colorPrimaryHover: colors.actionHover,
    colorPrimaryActive: colors.actionPressed,
    colorPrimaryBg: colors.actionSoft,
    colorPrimaryText: colors.interactiveText,
    colorPrimaryTextHover: colors.actionHover,
    colorPrimaryTextActive: colors.actionPressed,
    colorLink: colors.interactiveText,
    colorLinkHover: colors.actionHover,
    colorLinkActive: colors.actionPressed,
    linkDecoration: "underline",
    colorText: colors.color,
    colorTextHeading: colors.color,
    colorTextSecondary: colors.colorSecondary,
    colorTextTertiary: colors.colorMuted,
    colorTextDescription: colors.colorSecondary,
    colorTextLabel: colors.colorSecondary,
    colorTextPlaceholder: colors.colorMuted,
    colorTextDisabled: colors.disabledText,
    colorBgBase: colors.background,
    colorBgLayout: colors.background,
    colorBgContainer: colors.surface,
    colorBgElevated: colors.surfaceRaised,
    colorBgContainerDisabled: colors.disabledBackground,
    colorBorder: colors.borderColorStrong,
    colorBorderSecondary: colors.borderColor,
    controlOutline: colors.focusRing,
    colorSuccess: colors.success,
    colorSuccessBg: colors.successSoft,
    colorSuccessText: colors.successText,
    colorWarning: colors.warning,
    colorWarningBg: colors.warningSoft,
    colorWarningText: colors.warningText,
    colorError: colors.danger,
    colorErrorBg: colors.dangerSoft,
    colorErrorText: colors.dangerText,
    colorInfo: colors.info,
    colorInfoBg: colors.infoSoft,
    colorInfoText: colors.infoText,
  } satisfies NonNullable<ThemeConfig["token"]>;
  const derive = name === "dark" ? theme.darkAlgorithm : theme.defaultAlgorithm;
  return {
    algorithm: seed => ({ ...derive(seed), ...token }),
    token,
    components: {
      Button: { primaryColor: colors.onAction },
    },
  };
}

const configurations = { light: createOperatorTheme("light"), dark: createOperatorTheme("dark") };

export function operatorTheme(name: ThemeName): ThemeConfig {
  return configurations[name];
}
