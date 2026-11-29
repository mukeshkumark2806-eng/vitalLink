import { useRouter } from "expo-router";
import { Image } from "expo-image";
import React from "react";
import { Pressable, ScrollView, Switch, Text, View } from "react-native";
import QRCode from "react-native-qrcode-svg";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { api, resolveBaseUrl, type User } from "@/src/api";
import { useAuth } from "@/src/auth";
import { Button, Card, Disclaimer, Icon, SectionTitle, useToast, type IconName } from "@/src/components/ui";
import { useContacts } from "@/src/hooks";
import { usesNativeTabs } from "@/src/navigation";
import { makeStyles, radius, spacing, useTheme } from "@/src/theme";

export default function Profile() {
  const s = useStyles();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const toast = useToast();
  const { user, setUser, signOut } = useAuth();
  const contacts = useContacts();
  if (!user) return null;
  const u = user;
  const primary = (contacts.data ?? []).find((c) => c.kind === "person" && c.phone);
  const qrValue = [
    "VITALLINK PATIENT ID",
    `ID: ${u.patient_id}`,
    `Name: ${u.name}`,
    u.date_of_birth && `DOB: ${u.date_of_birth}`,
    u.blood_type && `Blood: ${u.blood_type}`,
    u.allergies && `Allergies: ${u.allergies}`,
    u.conditions && `Conditions: ${u.conditions}`,
    u.medications && `Meds: ${u.medications}`,
    primary && `ICE: ${primary.name} ${primary.phone}`,
  ].filter(Boolean).join("\n");
  const bottomChrome = usesNativeTabs ? insets.bottom : 0;

  const toggle = async (key: "demo_mode" | "auto_notify", value: boolean) => {
    setUser({ ...u, [key]: value });
    try {
      setUser(await api<User>("/settings", { method: "PUT", body: { [key]: value } }));
    } catch (e: any) {
      setUser(u);
      toast(e.message, "error");
    }
  };

  return (
    <View style={s.root}>
      <View style={[s.header, { paddingTop: insets.top + spacing.sm }]}>
        <Text style={s.title}>Profile</Text>
      </View>
      <ScrollView contentContainerStyle={{ padding: spacing.lg, paddingBottom: bottomChrome + spacing.xl }}>
        <Card style={s.profile} testID="profile-card">
          {u.picture ? <Image source={{ uri: u.picture }} style={s.avatar} /> : (
            <View style={s.avatar}><Text style={s.initials}>{u.name.slice(0, 1).toUpperCase()}</Text></View>
          )}
          <View style={{ flex: 1 }}>
            <Text testID="profile-name" style={s.name}>{u.name}</Text>
            <Text style={s.meta}>{u.email}</Text>
            <Text testID="profile-patient-id" style={s.pid}>Patient ID {u.patient_id}</Text>
          </View>
          <Pressable testID="edit-profile-button" onPress={() => router.push("/edit-profile")} style={s.round} hitSlop={4}>
            <Icon name="create-outline" size={20} color={colors.brandPrimary} />
          </Pressable>
        </Card>

        <SectionTitle title="Patient identification QR" />
        <Card style={s.qrCard} testID="patient-qr-card">
          <View style={s.qrBox}><QRCode value={qrValue} size={168} color={colors.onSurface} backgroundColor={colors.surfaceSecondary} /></View>
          <Text style={s.meta}>Show this to responders. Contains your ID, medical notes and emergency contact — no live readings.</Text>
        </Card>

        <SectionTitle title="Medical info" />
        <Card>
          <Info label="Date of birth" value={u.date_of_birth} />
          <Info label="Blood type" value={u.blood_type} />
          <Info label="Conditions" value={u.conditions} />
          <Info label="Medications" value={u.medications} />
          <Info label="Allergies" value={u.allergies} last />
        </Card>

        <SectionTitle title="Monitoring" />
        <Card style={{ paddingVertical: spacing.xs }}>
          <Row icon="watch-outline" label="Wristband & device setup" sub="Bluetooth Low Energy (BLE) pairing" onPress={() => router.push("/device")} testID="settings-device" />
          <Row icon="options-outline" label="Alert thresholds" sub={`HR ${u.thresholds.hr_min}–${u.thresholds.hr_max} bpm  Temp  ${u.thresholds.temp_max}C`} onPress={() => router.push("/thresholds")} testID="settings-thresholds" />
          <ToggleRow icon="flask-outline" label="Demo mode" sub="Show simulated data while no wristband is connected" value={u.demo_mode} onChange={(v) => toggle("demo_mode", v)} testID="settings-demo-switch" />
          <ToggleRow icon="megaphone-outline" label="Auto-notify on critical alerts" sub="Real wristband data only. Uses FCM push, SMTP email & SIM SMS." value={u.auto_notify} onChange={(v) => toggle("auto_notify", v)} testID="settings-auto-notify-switch" last />
        </Card>
        <Text style={[s.meta, { marginTop: spacing.sm }]}>Sync server: {resolveBaseUrl()}</Text>

        <Button testID="sign-out-button" title="Sign out" icon="log-out-outline" variant="secondary" onPress={signOut} style={{ marginTop: spacing.xl }} />
        <Disclaimer />
      </ScrollView>
    </View>
  );
}

function Info({ label, value, last }: { label: string; value?: string | null; last?: boolean }) {
  const s = useStyles();
  return (
    <View style={[s.info, !last && s.divider]}>
      <Text style={s.meta}>{label}</Text>
      <Text style={s.infoVal}>{value || "Not set"}</Text>
    </View>
  );
}

function Row({ icon, label, sub, onPress, testID }: { icon: IconName; label: string; sub?: string; onPress: () => void; testID: string }) {
  const s = useStyles();
  const { colors } = useTheme();
  return (
    <Pressable testID={testID} onPress={onPress} style={[s.row, s.divider]}>
      <Icon name={icon} size={22} color={colors.brandPrimary} />
      <View style={{ flex: 1 }}>
        <Text style={s.rowLabel}>{label}</Text>
        {sub && <Text style={s.meta}>{sub}</Text>}
      </View>
      <Icon name="chevron-forward" size={18} color={colors.muted} />
    </Pressable>
  );
}

function ToggleRow({ icon, label, sub, value, onChange, testID, last }: { icon: IconName; label: string; sub: string; value: boolean; onChange: (v: boolean) => void; testID: string; last?: boolean }) {
  const s = useStyles();
  const { colors } = useTheme();
  return (
    <View style={[s.row, !last && s.divider]}>
      <Icon name={icon} size={22} color={colors.brandPrimary} />
      <View style={{ flex: 1 }}>
        <Text style={s.rowLabel}>{label}</Text>
        <Text style={s.meta}>{sub}</Text>
      </View>
      <Switch testID={testID} value={value} onValueChange={onChange} trackColor={{ true: colors.brandPrimary, false: colors.border }} />
    </View>
  );
}

const useStyles = makeStyles((c) => ({
  root: { flex: 1, backgroundColor: c.surface },
  header: { paddingHorizontal: spacing.lg, paddingBottom: spacing.md, backgroundColor: c.surface, borderBottomWidth: 0.5, borderBottomColor: c.divider },
  title: { fontSize: 26, fontWeight: "800", color: c.onSurface, letterSpacing: -0.6 },
  profile: { flexDirection: "row", alignItems: "center", gap: spacing.md },
  avatar: { width: 56, height: 56, borderRadius: 28, backgroundColor: c.brandPrimary, alignItems: "center", justifyContent: "center" },
  initials: { color: c.onBrandPrimary, fontSize: 22, fontWeight: "800" },
  name: { fontSize: 18, fontWeight: "800", color: c.onSurface },
  meta: { fontSize: 13, color: c.muted, lineHeight: 18 },
  pid: { fontSize: 13, fontWeight: "700", color: c.brandPrimary, marginTop: 2 },
  round: { width: 44, height: 44, borderRadius: 22, backgroundColor: c.brandTertiary, alignItems: "center", justifyContent: "center" },
  qrCard: { alignItems: "center", gap: spacing.md },
  qrBox: { padding: spacing.md, borderRadius: radius.md, borderWidth: 1, borderColor: c.border, backgroundColor: c.surfaceSecondary },
  info: { paddingVertical: spacing.sm, gap: 2 },
  infoVal: { fontSize: 15, fontWeight: "600", color: c.onSurface },
  divider: { borderBottomWidth: 0.5, borderBottomColor: c.divider },
  row: { flexDirection: "row", alignItems: "center", gap: spacing.md, minHeight: 56, paddingVertical: spacing.sm },
  rowLabel: { fontSize: 15, fontWeight: "600", color: c.onSurface },
}));
