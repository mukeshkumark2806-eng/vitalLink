import { useRouter } from "expo-router";
import React from "react";
import { Pressable, Text, View } from "react-native";

import { Icon } from "@/src/components/ui";
import { makeStyles, radius, spacing, useTheme } from "@/src/theme";

export function ModeBanner({ mode }: { mode: "live" | "demo" | "offline" }) {
  const s = useStyles();
  const { colors } = useTheme();
  const router = useRouter();

  const cfg = {
    live: {
      bg: colors.successSoft,
      fg: colors.success,
      icon: "bluetooth" as const,
      title: "Wristband connected (Bluetooth LE)",
      body: "Receiving live telemetry from your ESP32 over Bluetooth Low Energy.",
    },
    demo: {
      bg: colors.warningSoft,
      fg: colors.onWarningSoft,
      icon: "flask" as const,
      title: "Demo mode active",
      body: "Showing simulated readings while no BLE wristband is connected.",
    },
    offline: {
      bg: colors.surfaceTertiary,
      fg: colors.onSurfaceTertiary,
      icon: "bluetooth-outline" as const,
      title: "Wristband offline",
      body: "Demo mode is off. Pair your ESP32 over Bluetooth LE or enable demo mode.",
    },
  }[mode];

  return (
    <Pressable
      testID={`mode-banner-${mode}`}
      onPress={() => router.push("/device")}
      style={[s.banner, { backgroundColor: cfg.bg }]}
    >
      <Icon name={cfg.icon} size={20} color={cfg.fg} />
      <View style={{ flex: 1 }}>
        <Text style={[s.title, { color: cfg.fg }]}>{cfg.title}</Text>
        <Text style={[s.body, { color: cfg.fg }]}>{cfg.body}</Text>
      </View>
      <Icon name="chevron-forward" size={18} color={cfg.fg} />
    </Pressable>
  );
}

const useStyles = makeStyles(() => ({
  banner: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.md,
    padding: spacing.md,
    borderRadius: radius.md,
  },
  title: {
    fontSize: 13,
    fontWeight: "800",
  },
  body: {
    fontSize: 12,
    lineHeight: 16,
    opacity: 0.9,
  },
}));
