import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "expo-router";
import React, { useEffect } from "react";
import { Pressable, RefreshControl, ScrollView, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { api, DEFAULT_THRESHOLDS, type Alert } from "@/src/api";
import { useAuth } from "@/src/auth";
import { LineChart } from "@/src/components/LineChart";
import { ModeBanner } from "@/src/components/ModeBanner";
import { Card, Disclaimer, Icon, Pill, SectionTitle, type IconName } from "@/src/components/ui";
import { useAlerts, useLatest, useReadings } from "@/src/hooks";
import { usesNativeTabs } from "@/src/navigation";
import { acknowledgeLocalNotification } from "@/src/services/notifications";
import { useVitalsMonitor } from "@/src/services/vitalsMonitor";
import { makeStyles, radius, spacing, useTheme } from "@/src/theme";
import { ago, batteryPct, fmt, fmtTime, hrLevel, spo2Level, tempLevel, type Level } from "@/src/vitals";

export default function Dashboard() {
  const s = useStyles();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const qc = useQueryClient();
  const { user } = useAuth();
  const { wsConnected, bleState, refreshHistory } = useVitalsMonitor();
  const latest = useLatest();
  const mode = latest.data?.mode ?? "offline";
  const source = mode === "demo" ? "demo" : "device";
  const series = useReadings("1h", source, false, true);
  const alerts = useAlerts();
  const t = user?.thresholds ?? DEFAULT_THRESHOLDS;

  useEffect(() => {
    if (!user || mode !== "demo") return;
    const tick = () =>
      api("/demo/tick", { method: "POST" })
        .then(() => {
          qc.invalidateQueries({ queryKey: ["latest"] });
          qc.invalidateQueries({ queryKey: ["readings"] });
        })
        .catch(() => {});
    tick();
    const id = setInterval(tick, 3000);
    return () => clearInterval(id);
  }, [user, mode, qc]);

  if (!user) return null;

  const r = mode === "demo" ? latest.data?.latest_demo : mode === "live" ? latest.data?.latest_device : null;
  const lastReal = latest.data?.latest_device;
  const hrSeries = (series.data ?? []).slice(0, 40).reverse().map((x) => x.heart_rate ?? NaN);
  const tone = (l: Level) => (l === "high" || l === "low" ? colors.error : l === "none" ? colors.muted : colors.success);
  const hrL = hrLevel(r?.heart_rate, t);
  const activeAlerts = (alerts.data ?? []).filter((a) => !a.acknowledged).slice(0, 4);
  const bottomChrome = usesNativeTabs ? insets.bottom : 0;

  const ack = async (a: Alert) => {
    await api(`/alerts/${a.alert_id}/ack`, { method: "POST" }).catch(() => {});
    await acknowledgeLocalNotification(user.user_id, a.alert_id);
    await refreshHistory();
    qc.invalidateQueries({ queryKey: ["alerts"] });
  };

  return (
    <View style={s.root}>
      <View style={[s.header, { paddingTop: insets.top + spacing.sm }]}>
        <View style={{ flex: 1 }}>
          <Text style={s.hello}>Hello, {user!.name.split(" ")[0]}</Text>
          <Text style={s.title}>Live vitals</Text>
        </View>
        <Pressable testID="device-status-pill" onPress={() => router.push("/device")} style={s.devicePill}>
          <View style={[s.dot, { backgroundColor: mode === "live" || bleState === "connected" ? colors.success : mode === "demo" ? colors.warning : colors.muted }]} />
          <Text style={s.deviceText}>
            {bleState === "connected" ? "BLE Live" : mode === "live" ? (wsConnected ? "Live BLE" : "Connected") : mode === "demo" ? "Demo" : "Offline"}
          </Text>
        </Pressable>
      </View>

      <ScrollView
        contentContainerStyle={[s.content, { paddingBottom: bottomChrome + spacing.xl }]}
        refreshControl={<RefreshControl refreshing={latest.isRefetching} onRefresh={() => { latest.refetch(); }} tintColor={colors.brandPrimary} />}
      >
        <ModeBanner mode={mode} />

        <Card style={s.hero} testID="heart-rate-card">
          <View style={s.heroTop}>
            <View style={s.iconBubble}><Icon name="heart" size={18} color={colors.error} /></View>
            <Text style={s.cardLabel}>Heart rate</Text>
            <View style={{ flex: 1 }} />
            {mode === "demo" && <Pill label="SIMULATED" tone="warning" testID="hr-demo-tag" />}
            {r && hrL !== "normal" && hrL !== "none" && <Pill label={hrL === "high" ? "Above limit" : "Below limit"} tone="error" icon="warning" testID="hr-alert-tag" />}
          </View>
          <View style={s.valueRow}>
            <Text testID="heart-rate-value" style={[s.bigValue, { color: r ? tone(hrL) === colors.error ? colors.error : colors.onSurface : colors.muted }]}>
              {fmt(r?.heart_rate)}
            </Text>
            <Text style={s.unit}>bpm</Text>
          </View>
          <Text style={s.caption}>
            {r ? `Updated ${fmtTime(r.timestamp)}  Range ${t.hr_min}–${t.hr_max} bpm` : lastReal ? `Last real reading ${ago(lastReal.timestamp)}` : "No Bluetooth wristband readings received yet"}
          </Text>
          {mode !== "offline" && <LineChart testID="heart-rate-chart" data={hrSeries} color={colors.brandPrimary} min={t.hr_min} max={t.hr_max} />}
        </Card>

        <View style={s.grid}>
          <Metric testID="temperature-card" icon="thermometer" label="Body temp" value={fmt(r?.temperature, 1)} unit="C" level={tempLevel(r?.temperature, t)} />
          <Metric testID="spo2-card" icon="water" label="SpO" value={fmt(r?.spo2)} unit="%" level={spo2Level(r?.spo2, t)} />
          <Metric
            testID="battery-card"
            icon="battery-half"
            label="Battery"
            value={fmt(r?.battery_voltage, 2)}
            unit="V"
            sub={r?.battery_voltage ? ` ${batteryPct(r.battery_voltage)}%` : undefined}
            level={r?.battery_voltage != null && r.battery_voltage < t.battery_min_v ? "low" : r?.battery_voltage == null ? "none" : "normal"}
          />
          <Metric testID="last-seen-card" icon="time" label="Last device sync" value={ago(latest.data?.device.last_seen)} unit="" level="none" />
        </View>

        <SectionTitle title="Recent alerts" />
        {activeAlerts.length === 0 ? (
          <Card testID="alerts-empty"><Text style={s.caption}>No active alerts. Readings within your configured thresholds.</Text></Card>
        ) : (
          activeAlerts.map((a) => (
            <Card key={a.alert_id} testID={`alert-${a.alert_id}`} style={[s.alert, { borderLeftColor: a.severity === "critical" ? colors.error : a.severity === "warning" ? colors.warning : colors.info }]}>
              <View style={{ flex: 1 }}>
                <View style={s.alertTop}>
                  <Pill label={a.severity.toUpperCase()} tone={a.severity === "critical" ? "error" : a.severity === "warning" ? "warning" : "neutral"} />
                  {a.source === "demo" && <Pill label="DEMO" tone="neutral" />}
                </View>
                <Text style={s.alertMsg}>{a.message}</Text>
                <Text style={s.caption}>{ago(a.timestamp)}</Text>
              </View>
              <Pressable testID={`alert-ack-${a.alert_id}`} onPress={() => ack(a)} style={s.ackBtn} hitSlop={6}>
                <Icon name="checkmark" size={20} color={colors.brandPrimary} />
              </Pressable>
            </Card>
          ))
        )}
        <Disclaimer />
      </ScrollView>
    </View>
  );
}

function Metric({ icon, label, value, unit, sub, level, testID }: { icon: IconName; label: string; value: string; unit: string; sub?: string; level: Level; testID: string }) {
  const s = useStyles();
  const { colors } = useTheme();
  const alert = level === "high" || level === "low";
  return (
    <Card testID={testID} style={[s.metric, alert && { borderColor: colors.error, backgroundColor: colors.errorSoft }]}>
      <View style={s.metricTop}>
        <Icon name={icon} size={16} color={alert ? colors.error : colors.brandPrimary} />
        <Text style={s.cardLabel} numberOfLines={1}>{label}</Text>
      </View>
      <View style={s.valueRow}>
        <Text testID={`${testID}-value`} style={[s.midValue, alert && { color: colors.error }]} numberOfLines={1}>{value}</Text>
        {!!unit && <Text style={s.unitSm}>{unit}</Text>}
      </View>
      <Text style={[s.caption, alert && { color: colors.error }]}>{alert ? (level === "high" ? "Above threshold" : "Below threshold") : sub ?? (level === "normal" ? "Within range" : " ")}</Text>
    </Card>
  );
}

const useStyles = makeStyles((c) => ({
  root: { flex: 1, backgroundColor: c.surface },
  header: { flexDirection: "row", alignItems: "center", paddingHorizontal: spacing.lg, paddingBottom: spacing.md, backgroundColor: c.surface, borderBottomWidth: 0.5, borderBottomColor: c.divider },
  hello: { fontSize: 13, color: c.muted, fontWeight: "500" },
  title: { fontSize: 26, fontWeight: "800", color: c.onSurface, letterSpacing: -0.6 },
  devicePill: { flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: spacing.md, height: 36, borderRadius: radius.pill, backgroundColor: c.surfaceSecondary, borderWidth: 1, borderColor: c.border },
  dot: { width: 8, height: 8, borderRadius: 4 },
  deviceText: { fontSize: 13, fontWeight: "600", color: c.onSurface },
  content: { padding: spacing.lg, gap: spacing.md },
  hero: { gap: spacing.sm },
  heroTop: { flexDirection: "row", alignItems: "center", gap: spacing.sm },
  iconBubble: { width: 32, height: 32, borderRadius: 16, backgroundColor: c.errorSoft, alignItems: "center", justifyContent: "center" },
  cardLabel: { fontSize: 14, fontWeight: "600", color: c.onSurfaceTertiary, flexShrink: 1 },
  valueRow: { flexDirection: "row", alignItems: "baseline", gap: 4 },
  bigValue: { fontSize: 56, fontWeight: "800", letterSpacing: -2, fontVariant: ["tabular-nums"] },
  unit: { fontSize: 18, color: c.muted, fontWeight: "600" },
  midValue: { fontSize: 28, fontWeight: "800", color: c.onSurface, letterSpacing: -0.8, fontVariant: ["tabular-nums"], flexShrink: 1 },
  unitSm: { fontSize: 14, color: c.muted, fontWeight: "600" },
  caption: { fontSize: 12, color: c.muted, lineHeight: 16 },
  grid: { flexDirection: "row", flexWrap: "wrap", gap: spacing.md },
  metric: { width: "47.8%", flexGrow: 1, gap: spacing.xs, padding: spacing.md },
  metricTop: { flexDirection: "row", alignItems: "center", gap: 6 },
  alert: { flexDirection: "row", alignItems: "center", borderLeftWidth: 4, gap: spacing.md },
  alertTop: { flexDirection: "row", gap: spacing.xs, marginBottom: 4 },
  alertMsg: { fontSize: 14, fontWeight: "600", color: c.onSurface, marginBottom: 2 },
  ackBtn: { width: 44, height: 44, borderRadius: 22, backgroundColor: c.brandTertiary, alignItems: "center", justifyContent: "center" },
}));
