import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "expo-router";
import React, { useCallback, useEffect, useState } from "react";
import { Platform, Pressable, Switch, Text, TextInput, View } from "react-native";
import { KeyboardAwareScrollView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { api, type NotificationSettings, type PushDevice, type User } from "@/src/api";
import { useAuth } from "@/src/auth";
import { Button, Card, Field, Icon, Pill, SectionTitle, StackHeader, useToast } from "@/src/components/ui";
import {
  fireLocalAlertNotification,
  initializeNotifications,
  registerCurrentDevicePushToken,
} from "@/src/services/notifications";
import {
  getTelephonyCapabilities,
  requestAndroidCallPermission,
  requestAndroidSmsPermission,
  type TelephonyCapabilities,
} from "@/src/services/telephony";
import { useVitalsMonitor } from "@/src/services/vitalsMonitor";
import { makeStyles, radius, spacing, useTheme } from "@/src/theme";

export default function AlertSettings() {
  const s = useStyles();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const toast = useToast();
  const qc = useQueryClient();
  const { user, setUser } = useAuth();
  const { refreshHistory } = useVitalsMonitor();

  const q = useQuery({
    queryKey: ["notification-settings"],
    queryFn: () => api<NotificationSettings>("/settings/notifications"),
    enabled: !!user,
  });
  const devicesQ = useQuery({
    queryKey: ["push-devices"],
    queryFn: () => api<PushDevice[]>("/devices/push-tokens"),
    enabled: !!user,
  });

  const [smtpHostDraft, setSmtpHost] = useState<string | null>(null);
  const [smtpPortDraft, setSmtpPort] = useState<string | null>(null);
  const [smtpUserDraft, setSmtpUser] = useState<string | null>(null);
  const [smtpPass, setSmtpPass] = useState("");
  const [smtpFromDraft, setSmtpFrom] = useState<string | null>(null);
  const [testEmailTo, setTestEmailTo] = useState("");
  const [fcmJson, setFcmJson] = useState("");
  const [notifyPatientPushDraft, setNotifyPatientPush] = useState<boolean | null>(null);
  const [autoSmsDraft, setAutoSms] = useState<boolean | null>(null);
  const [autoWarnDraft, setAutoWarn] = useState<boolean | null>(null);
  const [alertCooldownDraft, setAlertCooldown] = useState<string | null>(null);
  const [dispatchCooldownDraft, setDispatchCooldown] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [testingEmail, setTestingEmail] = useState(false);
  const [testingPush, setTestingPush] = useState(false);
  const [registeringDevice, setRegisteringDevice] = useState(false);
  const [telCaps, setTelCaps] = useState<TelephonyCapabilities | null>(null);

  const smtpHost = smtpHostDraft ?? (q.data?.smtp_host || "smtp.gmail.com");
  const smtpPort = smtpPortDraft ?? String(q.data?.smtp_port ?? 587);
  const smtpUser = smtpUserDraft ?? (q.data?.smtp_username ?? "");
  const smtpFrom = smtpFromDraft ?? (q.data?.smtp_from_email ?? "");
  const notifyPatientPush = notifyPatientPushDraft ?? (q.data?.notify_patient_push ?? true);
  const autoSms = autoSmsDraft ?? Boolean(user?.auto_sms_on_critical);
  const autoWarn = autoWarnDraft ?? Boolean(user?.auto_notify_warnings);
  const alertCooldown = alertCooldownDraft ?? String(user?.alert_cooldown_seconds ?? 60);
  const dispatchCooldown = dispatchCooldownDraft ?? String(user?.dispatch_cooldown_seconds ?? 180);

  const refreshCaps = useCallback(() => {
    getTelephonyCapabilities().then(setTelCaps).catch(() => {});
  }, []);

  useEffect(() => {
    refreshCaps();
  }, [refreshCaps]);

  if (!user) return null;

  const save = async () => {
    const portNum = parseInt(smtpPort, 10);
    if (smtpPort.trim() && (!Number.isFinite(portNum) || portNum < 1 || portNum > 65535)) {
      return toast("SMTP port must be between 1 and 65535", "error");
    }
    const alertCd = parseInt(alertCooldown, 10);
    const dispCd = parseInt(dispatchCooldown, 10);
    if (!Number.isFinite(alertCd) || alertCd < 10 || alertCd > 3600) {
      return toast("Alert cooldown must be between 10 and 3600 seconds", "error");
    }
    if (!Number.isFinite(dispCd) || dispCd < 30 || dispCd > 3600) {
      return toast("Dispatch cooldown must be between 30 and 3600 seconds", "error");
    }

    setSaving(true);
    try {
      const notifBody: Record<string, any> = {
        smtp_host: smtpHost.trim(),
        smtp_port: portNum || 587,
        smtp_username: smtpUser.trim(),
        smtp_from_email: smtpFrom.trim(),
        notify_patient_push: notifyPatientPush,
      };
      if (smtpPass.trim()) notifBody.smtp_password = smtpPass.trim();
      if (fcmJson.trim()) notifBody.fcm_service_account_json = fcmJson.trim();

      await api<NotificationSettings>("/settings/notifications", { method: "PUT", body: notifBody });
      const updatedUser = await api<User>("/settings", {
        method: "PUT",
        body: {
          auto_sms_on_critical: autoSms,
          auto_notify_warnings: autoWarn,
          alert_cooldown_seconds: alertCd,
          dispatch_cooldown_seconds: dispCd,
        },
      });
      setUser(updatedUser);
      qc.invalidateQueries({ queryKey: ["notification-settings"] });
      toast("Real-time alert settings saved", "success");
      router.back();
    } catch (e: any) {
      toast(e.message, "error");
    } finally {
      setSaving(false);
    }
  };

  const sendTestEmail = async () => {
    setTestingEmail(true);
    try {
      const res = await api<{ ok: boolean; to: string; detail: string }>("/settings/notifications/test-email", {
        method: "POST",
        body: { to_email: testEmailTo.trim() || undefined },
      });
      toast(`Test email sent to ${res.to}`, "success");
    } catch (e: any) {
      toast(e.message, "error");
    } finally {
      setTestingEmail(false);
    }
  };

  const registerPhoneForPush = async () => {
    setRegisteringDevice(true);
    try {
      const res = await registerCurrentDevicePushToken({ role: "patient" });
      if (res.ok) {
        qc.invalidateQueries({ queryKey: ["push-devices"] });
        toast(`Registered ${res.deviceName} for FCM push alerts`, "success");
      } else {
        toast(res.error || "Could not register device push token", "error");
      }
    } finally {
      setRegisteringDevice(false);
    }
  };

  const sendTestPush = async (tokenId?: string) => {
    setTestingPush(true);
    try {
      const res = await api<{ ok: boolean; message_id: string }>("/settings/notifications/test-fcm", {
        method: "POST",
        body: tokenId ? { token_id: tokenId } : {},
      });
      toast(`FCM push sent (${res.message_id.split("/").pop()})`, "success");
    } catch (e: any) {
      toast(e.message, "error");
      qc.invalidateQueries({ queryKey: ["push-devices"] });
    } finally {
      setTestingPush(false);
    }
  };

  const sendTestLocalNotification = async () => {
    const perms = await initializeNotifications(user.user_id);
    const rec = await fireLocalAlertNotification({
      userId: user.user_id,
      title: `VitalLink Alert Test (${user.name})`,
      body: "Local real-time threshold alert channel is active on this device.",
      severity: "critical",
      metric: "test",
      patientName: user.name,
      source: "local",
    });
    await refreshHistory();
    if (rec.status === "delivered") {
      toast("Local notification triggered", "success");
    } else {
      toast(rec.error || (perms.granted ? "Failed to deliver notification" : "Notification permission denied"), "error");
    }
  };

  const removeDevice = async (tokenId: string) => {
    await api(`/devices/push-token/${tokenId}`, { method: "DELETE" }).catch(() => {});
    qc.invalidateQueries({ queryKey: ["push-devices"] });
  };

  return (
    <View style={s.root}>
      <StackHeader title="Real-time alert setup" />
      <KeyboardAwareScrollView
        contentContainerStyle={{ padding: spacing.lg, paddingBottom: insets.bottom + spacing.xl }}
        keyboardShouldPersistTaps="handled"
        bottomOffset={24}
      >
        <Card style={{ gap: spacing.sm }}>
          <Text style={s.label}>Zero-cost real delivery channels</Text>
          <Text style={s.meta}>
            Simulated delivery is disabled. Alerts report real carrier, SMTP, FCM, or local OS status only.
          </Text>
          <View style={s.badges}>
            <Pill label={q.data?.smtp_configured ? "SMTP Email ready" : "SMTP not set"} tone={q.data?.smtp_configured ? "success" : "warning"} />
            <Pill label={q.data?.fcm_configured ? "Firebase FCM ready" : "FCM not set"} tone={q.data?.fcm_configured ? "success" : "warning"} />
            <Pill
              label={
                telCaps?.nativeModuleAvailable && telCaps.sendSmsGranted
                  ? "SIM SMS ready"
                  : Platform.OS === "android"
                    ? "SIM SMS needs permission"
                    : "SIM SMS Android-only"
              }
              tone={telCaps?.nativeModuleAvailable && telCaps.sendSmsGranted ? "success" : "neutral"}
            />
          </View>
          <Button
            testID="test-local-notif-button"
            title="Test local notification"
            icon="notifications-outline"
            variant="secondary"
            onPress={sendTestLocalNotification}
          />
        </Card>

        <SectionTitle title="Free Hospital Email (SMTP)" />
        <Text style={s.note}>
          Use a free Gmail account with a 16-character Google App Password (smtp.gmail.com, port 587), Outlook, or your institution&apos;s free SMTP relay.
        </Text>
        <Field testID="smtp-host-input" label="SMTP host" value={smtpHost} onChangeText={setSmtpHost} placeholder="smtp.gmail.com" autoCapitalize="none" />
        <Field testID="smtp-port-input" label="SMTP port" value={smtpPort} onChangeText={setSmtpPort} placeholder="587" keyboardType="number-pad" />
        <Field testID="smtp-user-input" label="SMTP username / email" value={smtpUser} onChangeText={setSmtpUser} placeholder="you@gmail.com" autoCapitalize="none" keyboardType="email-address" />
        <Field
          testID="smtp-pass-input"
          label={q.data?.has_smtp_password ? "SMTP password / App Password (saved — enter to replace)" : "SMTP password / App Password"}
          value={smtpPass}
          onChangeText={setSmtpPass}
          placeholder="xxxx xxxx xxxx xxxx"
          secureTextEntry
          autoCapitalize="none"
        />
        <Field testID="smtp-from-input" label="From email (optional)" value={smtpFrom} onChangeText={setSmtpFrom} placeholder="you@gmail.com" autoCapitalize="none" keyboardType="email-address" />
        <Card style={{ gap: spacing.sm, marginBottom: spacing.sm }}>
          <Field
            testID="test-email-to-input"
            label="Test recipient email (optional)"
            value={testEmailTo}
            onChangeText={setTestEmailTo}
            placeholder={smtpUser || user.email}
            autoCapitalize="none"
            keyboardType="email-address"
          />
          <Button
            testID="test-email-button"
            title="Verify & send test email"
            icon="mail-outline"
            variant="secondary"
            onPress={sendTestEmail}
            loading={testingEmail}
          />
        </Card>

        <SectionTitle title="Free Push Alerts (Firebase FCM)" />
        <Text style={s.note}>
          Uses Firebase Cloud Messaging free Spark tier. Paste your Firebase Service Account JSON (Firebase Console → Project Settings → Service Accounts → Generate new private key).
        </Text>
        <Card style={{ gap: spacing.sm, marginBottom: spacing.md }}>
          <View style={s.row}>
            <View style={{ flex: 1, paddingRight: spacing.md }}>
              <Text style={s.label}>Notify patient&apos;s own devices</Text>
              <Text style={s.meta}>Also send FCM push alerts to your registered phone(s) on automatic critical readings.</Text>
            </View>
            <Switch
              testID="notif-patient-push-switch"
              value={notifyPatientPush}
              onValueChange={setNotifyPatientPush}
              trackColor={{ true: colors.brandPrimary, false: colors.border }}
            />
          </View>
          {q.data?.fcm_configured && (
            <Text style={s.meta}>
              Project: {q.data.fcm_project_id} ({q.data.fcm_client_email})
            </Text>
          )}
          {!!q.data?.fcm_error && <Text style={[s.meta, { color: colors.error }]}>{q.data.fcm_error}</Text>}
        </Card>

        <View style={s.fieldWrap}>
          <Text style={s.fieldLabel}>
            {q.data?.has_fcm_service_account
              ? "Firebase Service Account JSON (saved — paste to replace)"
              : "Firebase Service Account JSON"}
          </Text>
          <TextInput
            testID="fcm-service-account-input"
            value={fcmJson}
            onChangeText={setFcmJson}
            placeholder='{"type": "service_account", "project_id": "...", ...}'
            placeholderTextColor={colors.muted}
            style={s.jsonInput}
            multiline
            autoCapitalize="none"
            autoCorrect={false}
          />
        </View>

        <Card style={{ gap: spacing.sm, marginBottom: spacing.md }}>
          <Text style={s.label}>Registered Push Devices ({devicesQ.data?.length ?? 0})</Text>
          {(devicesQ.data ?? []).map((d) => (
            <View key={d.token_id} style={s.devRow}>
              <View style={{ flex: 1 }}>
                <Text style={s.devName}>{d.device_name} ({d.role})</Text>
                <Text style={s.meta}>{d.platform.toUpperCase()} · {d.token_preview} · {d.active ? "Active" : "Inactive"}</Text>
              </View>
              <Pressable onPress={() => sendTestPush(d.token_id)} style={s.smallIconBtn}>
                <Icon name="paper-plane-outline" size={18} color={colors.brandPrimary} />
              </Pressable>
              <Pressable onPress={() => removeDevice(d.token_id)} style={s.smallIconBtn}>
                <Icon name="trash-outline" size={18} color={colors.error} />
              </Pressable>
            </View>
          ))}
          <View style={{ flexDirection: "row", gap: spacing.sm }}>
            <Button
              testID="register-push-device-button"
              title="Register this phone"
              variant="secondary"
              style={{ flex: 1 }}
              onPress={registerPhoneForPush}
              loading={registeringDevice}
            />
            <Button
              testID="test-fcm-button"
              title="Test FCM push"
              variant="secondary"
              style={{ flex: 1 }}
              onPress={() => sendTestPush()}
              loading={testingPush}
            />
          </View>
        </Card>

        <SectionTitle title="Android SIM SMS & Calling (No Paid API)" />
        <Card style={{ gap: spacing.md }}>
          <Text style={s.meta}>
            Emergency SMS and calls use your Android phone&apos;s cellular SIM directly. Standard carrier SMS and call rates may apply. Direct background SMS requires the native Android APK build with SEND_SMS permission.
          </Text>
          <View style={s.row}>
            <View style={{ flex: 1, paddingRight: spacing.md }}>
              <Text style={s.label}>Auto-send SIM SMS on critical alerts</Text>
              <Text style={s.meta}>Automatically dispatch SIM SMS via Android when critical thresholds breach while app is connected.</Text>
            </View>
            <Switch
              testID="auto-sms-switch"
              value={autoSms}
              onValueChange={setAutoSms}
              trackColor={{ true: colors.brandPrimary, false: colors.border }}
            />
          </View>
          {Platform.OS === "android" && (
            <View style={{ flexDirection: "row", gap: spacing.sm }}>
              <Button
                testID="grant-sms-perm-button"
                title={telCaps?.sendSmsGranted ? "SMS Permitted" : "Allow SIM SMS"}
                variant="secondary"
                style={{ flex: 1 }}
                onPress={async () => {
                  const ok = await requestAndroidSmsPermission();
                  refreshCaps();
                  toast(ok ? "SEND_SMS permission granted" : "SEND_SMS permission denied", ok ? "success" : "error");
                }}
              />
              <Button
                testID="grant-call-perm-button"
                title={telCaps?.callPhoneGranted ? "Call Permitted" : "Allow Direct Call"}
                variant="secondary"
                style={{ flex: 1 }}
                onPress={async () => {
                  const ok = await requestAndroidCallPermission();
                  refreshCaps();
                  toast(ok ? "CALL_PHONE permission granted" : "CALL_PHONE permission denied", ok ? "success" : "error");
                }}
              />
            </View>
          )}
        </Card>

        <SectionTitle title="Cooldowns & Duplicate Prevention" />
        <Card style={{ gap: spacing.md, marginBottom: spacing.md }}>
          <View style={s.row}>
            <View style={{ flex: 1, paddingRight: spacing.md }}>
              <Text style={s.label}>Auto-notify on warning thresholds</Text>
              <Text style={s.meta}>Also trigger emergency contacts on warning-level fever/hypothermia, not only critical HR/SpO2.</Text>
            </View>
            <Switch
              testID="auto-warn-switch"
              value={autoWarn}
              onValueChange={setAutoWarn}
              trackColor={{ true: colors.brandPrimary, false: colors.border }}
            />
          </View>
        </Card>
        <Field testID="alert-cooldown-input" label="Per-metric alert cooldown (seconds, 10–3600)" value={alertCooldown} onChangeText={setAlertCooldown} keyboardType="number-pad" />
        <Field testID="dispatch-cooldown-input" label="Auto emergency dispatch cooldown (seconds, 30–3600)" value={dispatchCooldown} onChangeText={setDispatchCooldown} keyboardType="number-pad" />

        <Button testID="notif-save-button" title="Save alert settings" onPress={save} loading={saving} style={{ marginTop: spacing.md }} />
      </KeyboardAwareScrollView>
    </View>
  );
}

const useStyles = makeStyles((c) => ({
  root: { flex: 1, backgroundColor: c.surface },
  row: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  label: { fontSize: 15, fontWeight: "700", color: c.onSurface },
  meta: { fontSize: 12, color: c.muted, lineHeight: 17, marginTop: 2 },
  note: { fontSize: 12, color: c.muted, lineHeight: 17, marginBottom: spacing.md },
  badges: { flexDirection: "row", flexWrap: "wrap", gap: spacing.xs, marginTop: spacing.xs },
  fieldWrap: { marginBottom: spacing.md, gap: 6 },
  fieldLabel: { fontSize: 13, fontWeight: "600", color: c.onSurfaceTertiary },
  jsonInput: {
    minHeight: 96,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: c.border,
    backgroundColor: c.surfaceSecondary,
    padding: spacing.md,
    fontSize: 12,
    fontFamily: "monospace",
    color: c.onSurface,
    textAlignVertical: "top",
  },
  devRow: { flexDirection: "row", alignItems: "center", gap: spacing.xs, paddingVertical: 6, borderTopWidth: 0.5, borderTopColor: c.divider },
  devName: { fontSize: 13, fontWeight: "700", color: c.onSurface },
  smallIconBtn: { width: 36, height: 36, borderRadius: 18, backgroundColor: c.surfaceTertiary, alignItems: "center", justifyContent: "center" },
}));
