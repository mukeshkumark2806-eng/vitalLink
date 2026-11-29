import React, { useState } from "react";
import { FlatList, Pressable, RefreshControl, ScrollView, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { DEFAULT_THRESHOLDS, type Reading } from "@/src/api";
import { useAuth } from "@/src/auth";
import { LineChart } from "@/src/components/LineChart";
import { Card, Icon, Pill } from "@/src/components/ui";
import { useLatest, useReadings } from "@/src/hooks";
import { usesNativeTabs } from "@/src/navigation";
import { makeStyles, radius, spacing, useTheme } from "@/src/theme";
import { fmt, fmtDateTime } from "@/src/vitals";

const RANGES = [
  { key: "1h", label: "1 hour" }, { key: "24h", label: "24 hours" }, { key: "7d", label: "7 days" }, { key: "30d", label: "30 days" },
];

export default function History() {
  const s = useStyles();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const { user } = useAuth();
  const latest = useLatest();
  const [range, setRange] = useState("24h");
  const [flagged, setFlagged] = useState(false);
  const [source, setSource] = useState<"device" | "demo">("device");
  const q = useReadings(range, source, flagged);
  if (!user) return null;
  const data = q.data ?? [];
  const t = user.thresholds ?? DEFAULT_THRESHOLDS;
  const hr = data.slice(0, 120).reverse().map((r) => r.heart_rate ?? NaN);
  const hrVals = data.map((r) => r.heart_rate).filter((v): v is number => v != null);
  const avg = hrVals.length ? hrVals.reduce((a, b) => a + b, 0) / hrVals.length : null;
  const bottomChrome = usesNativeTabs ? insets.bottom : 0;

  const header = (
    <View style={{ gap: spacing.md, marginBottom: spacing.md }}>
      {source === "demo" && (
        <View testID="history-demo-notice" style={s.notice}>
          <Icon name="flask" size={16} color={colors.onWarningSoft} />
          <Text style={s.noticeText}>Showing simulated demo data — not real sensor measurements.</Text>
        </View>
      )}
      <Card testID="history-summary">
        <Text style={s.label}>Heart rate trend</Text>
        <View style={s.stats}>
          <Stat label="Avg" value={fmt(avg)} />
          <Stat label="Min" value={hrVals.length ? fmt(Math.min(...hrVals)) : "—"} />
          <Stat label="Max" value={hrVals.length ? fmt(Math.max(...hrVals)) : "—"} />
          <Stat label="Readings" value={String(data.length)} />
        </View>
        <LineChart testID="history-chart" data={hr} color={source === "demo" ? colors.warning : colors.brandPrimary} min={t.hr_min} max={t.hr_max} />
      </Card>
    </View>
  );

  return (
    <View style={s.root}>
      <View style={[s.header, { paddingTop: insets.top + spacing.sm }]}>
        <Text style={s.title}>History</Text>
        <View style={s.segment}>
          {(["device", "demo"] as const).map((k) => (
            <Pressable key={k} testID={`history-source-${k}`} onPress={() => setSource(k)} style={[s.segBtn, source === k && s.segActive]}>
              <Text style={[s.segText, source === k && s.segTextActive]}>{k === "device" ? "Wristband data" : "Demo data"}</Text>
            </Pressable>
          ))}
        </View>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={s.chipRow} contentContainerStyle={s.chips}>
          {RANGES.map((r) => (
            <Pressable key={r.key} testID={`history-range-${r.key}`} onPress={() => setRange(r.key)} style={[s.chip, range === r.key && s.chipActive]}>
              <Text style={[s.chipText, range === r.key && s.chipTextActive]}>{r.label}</Text>
            </Pressable>
          ))}
          <Pressable testID="history-filter-alerts" onPress={() => setFlagged((f) => !f)} style={[s.chip, flagged && s.chipAlert]}>
            <Text style={[s.chipText, flagged && s.chipTextActive]}>Alerts only</Text>
          </Pressable>
        </ScrollView>
      </View>
      <FlatList
        data={data}
        keyExtractor={(r) => r.reading_id}
        ListHeaderComponent={header}
        contentContainerStyle={{ padding: spacing.lg, paddingBottom: bottomChrome + spacing.xl }}
        refreshControl={<RefreshControl refreshing={q.isRefetching} onRefresh={() => { q.refetch(); }} tintColor={colors.brandPrimary} />}
        ItemSeparatorComponent={() => <View style={{ height: spacing.sm }} />}
        ListEmptyComponent={
          <Card testID="history-empty" style={{ alignItems: "center", gap: spacing.sm, paddingVertical: spacing.xl }}>
            <Icon name="analytics-outline" size={32} color={colors.muted} />
            <Text style={s.emptyTitle}>{q.isLoading ? "Loading readings" : q.isError ? "Could not load readings" : "No readings in this timeframe"}</Text>
            <Text style={s.caption}>
              {source === "device" && !latest.data?.latest_device ? "Your wristband hasn't sent any Bluetooth data yet. See Wristband setup." : "Try a longer range."}
            </Text>
          </Card>
        }
        renderItem={({ item }) => <Row r={item} />}
      />
    </View>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  const s = useStyles();
  return (
    <View style={{ flex: 1 }}>
      <Text style={s.statValue}>{value}</Text>
      <Text style={s.caption}>{label}</Text>
    </View>
  );
}

function Row({ r }: { r: Reading }) {
  const s = useStyles();
  const { colors } = useTheme();
  const flagged = r.flags.length > 0;
  return (
    <View testID={`reading-row-${r.reading_id}`} style={[s.row, flagged && { borderColor: colors.error }]}>
      <View style={{ flex: 1, gap: 4 }}>
        <Text style={s.rowTime}>{fmtDateTime(r.timestamp)}</Text>
        <Text style={s.rowVals}>
          {fmt(r.heart_rate)} bpm  {fmt(r.temperature, 1)}C  SpO {fmt(r.spo2)}%  {fmt(r.battery_voltage, 2)} V
        </Text>
      </View>
      {flagged ? <Pill label={r.flags.join(", ").replace("_", " ")} tone="error" icon="warning" /> : <Pill label="OK" tone="success" />}
    </View>
  );
}

const useStyles = makeStyles((c) => ({
  root: { flex: 1, backgroundColor: c.surface },
  header: { paddingHorizontal: spacing.lg, backgroundColor: c.surface, borderBottomWidth: 0.5, borderBottomColor: c.divider, gap: spacing.md },
  title: { fontSize: 26, fontWeight: "800", color: c.onSurface, letterSpacing: -0.6 },
  segment: { flexDirection: "row", backgroundColor: c.surfaceTertiary, borderRadius: radius.md, padding: 4 },
  segBtn: { flex: 1, height: 36, borderRadius: radius.sm + 2, alignItems: "center", justifyContent: "center" },
  segActive: { backgroundColor: c.surfaceSecondary },
  segText: { fontSize: 13, fontWeight: "600", color: c.muted },
  segTextActive: { color: c.onSurface },
  chipRow: { height: 56, marginHorizontal: -spacing.lg, flexGrow: 0 },
  chips: { gap: spacing.sm, paddingHorizontal: spacing.lg, alignItems: "center" },
  chip: { height: 36, flexShrink: 0, paddingHorizontal: 14, borderRadius: radius.pill, borderWidth: 1, borderColor: c.border, backgroundColor: c.surfaceSecondary, justifyContent: "center" },
  chipActive: { backgroundColor: c.brandPrimary, borderColor: c.brandPrimary },
  chipAlert: { backgroundColor: c.error, borderColor: c.error },
  chipText: { fontSize: 13, fontWeight: "600", color: c.onSurfaceTertiary },
  chipTextActive: { color: c.onBrandPrimary },
  notice: { flexDirection: "row", alignItems: "center", gap: spacing.sm, padding: spacing.md, borderRadius: radius.md, backgroundColor: c.warningSoft },
  noticeText: { flex: 1, fontSize: 12, color: c.onWarningSoft, fontWeight: "600" },
  label: { fontSize: 14, fontWeight: "600", color: c.onSurfaceTertiary },
  stats: { flexDirection: "row", marginVertical: spacing.md },
  statValue: { fontSize: 20, fontWeight: "800", color: c.onSurface, fontVariant: ["tabular-nums"] },
  caption: { fontSize: 12, color: c.muted, textAlign: "left" },
  emptyTitle: { fontSize: 15, fontWeight: "700", color: c.onSurface },
  row: { flexDirection: "row", alignItems: "center", gap: spacing.md, padding: spacing.md, borderRadius: radius.md, backgroundColor: c.surfaceSecondary, borderWidth: 1, borderColor: c.border },
  rowTime: { fontSize: 12, color: c.muted, fontWeight: "600" },
  rowVals: { fontSize: 14, color: c.onSurface, fontWeight: "600", fontVariant: ["tabular-nums"] },
}));
