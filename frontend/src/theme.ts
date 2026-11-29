import { useMemo } from "react";
import { Appearance, StyleSheet, useColorScheme, type ImageStyle, type TextStyle, type ViewStyle } from "react-native";

export const spacing = {
  xs: 4,
  sm: 8,
  md: 12,
  lg: 16,
  xl: 24,
  xxl: 32,
  "2xl": 32,
  "3xl": 48,
} as const;

export const radius = {
  sm: 6,
  md: 12,
  lg: 20,
  pill: 999,
} as const;

const light = {
  surface: "#F9F8F6",
  onSurface: "#1A1C1E",
  surfaceSecondary: "#FFFFFF",
  onSurfaceSecondary: "#1A1C1E",
  surfaceTertiary: "#F0EDE6",
  onSurfaceTertiary: "#3A3F44",
  surfaceInverse: "#111315",
  onSurfaceInverse: "#F9F8F6",
  brand: "#1C6562",
  brandPrimary: "#1C6562",
  onBrandPrimary: "#FFFFFF",
  brandSecondary: "#3D8582",
  onBrandSecondary: "#FFFFFF",
  brandTertiary: "#E0F2F1",
  onBrandTertiary: "#0B3836",
  success: "#2E7D32",
  onSuccess: "#FFFFFF",
  successSoft: "#E8F5E9",
  warning: "#ED6C02",
  onWarning: "#FFFFFF",
  warningSoft: "#FFF3E0",
  onWarningSoft: "#8D3B00",
  error: "#D32F2F",
  onError: "#FFFFFF",
  errorSoft: "#FDECEC",
  info: "#0288D1",
  onInfo: "#FFFFFF",
  border: "#E4E0D8",
  borderStrong: "#1C6562",
  divider: "#EAE6DF",
  muted: "#70767D",
  onBrand: "#FFFFFF",
  overlay: "rgba(17, 19, 21, 0.45)",
};

export type ThemeColors = { [K in keyof typeof light]: string };

const dark: ThemeColors = {
  surface: "#111315",
  onSurface: "#F2F4F7",
  surfaceSecondary: "#1B1E22",
  onSurfaceSecondary: "#F2F4F7",
  surfaceTertiary: "#25292E",
  onSurfaceTertiary: "#C8CDD3",
  surfaceInverse: "#F9F8F6",
  onSurfaceInverse: "#111315",
  brand: "#2A8581",
  brandPrimary: "#2A8581",
  onBrandPrimary: "#FFFFFF",
  brandSecondary: "#4AA39F",
  onBrandSecondary: "#FFFFFF",
  brandTertiary: "#133534",
  onBrandTertiary: "#B2DFDB",
  success: "#4CAF50",
  onSuccess: "#0C1F0E",
  successSoft: "#162C19",
  warning: "#FB8C00",
  onWarning: "#1C1104",
  warningSoft: "#2E1E08",
  onWarningSoft: "#FFCC80",
  error: "#EF5350",
  onError: "#FFFFFF",
  errorSoft: "#331616",
  info: "#29B6F6",
  onInfo: "#071E29",
  border: "#2D3238",
  borderStrong: "#4AA39F",
  divider: "#252A30",
  muted: "#9BA3AC",
  onBrand: "#FFFFFF",
  overlay: "rgba(0, 0, 0, 0.65)",
};

const themes: Record<"light" | "dark", ThemeColors> = { light, dark };

let overrideScheme: "light" | "dark" | null = "light";

export function setColorScheme(scheme: "light" | "dark" | null) {
  overrideScheme = scheme;
  try {
    Appearance.setColorScheme?.(scheme ?? "unspecified");
  } catch {
    // Web / unsupported platforms safely ignore Appearance.setColorScheme
  }
}

export function useTheme() {
  const system = useColorScheme();
  const scheme: "light" | "dark" =
    overrideScheme ?? (system === "dark" ? "dark" : "light");
  return {
    scheme,
    colors: themes[scheme],
    spacing,
    radius,
  };
}

type NamedStyles<T> = { [P in keyof T]: ViewStyle | TextStyle | ImageStyle };

export function makeStyles<T extends NamedStyles<T> | NamedStyles<any>>(
  factory: (colors: ThemeColors) => T,
): () => T {
  return function useStyles(): T {
    const { colors } = useTheme();
    return useMemo(() => StyleSheet.create(factory(colors)), [colors]);
  };
}
