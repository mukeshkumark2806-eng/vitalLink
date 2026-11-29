import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "expo-router";
import React, { useEffect, useState } from "react";
import { Modal, Platform, Pressable, RefreshControl, ScrollView, Switch, Text, TextInput, View } from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { api, type Contact, type Dispatch, type DispatchResult, type NotificationSettings } from "@/src/api";
import { useAuth } from "@/src/auth";
import { Button, Card, Disclaimer, Icon, Pill, SectionTitle, useToast } from "@/src/components/ui";
import { useContacts, useLatest } from "@/src/hooks";
import { usesNativeTabs } from "@/src/navigation";
import { fireLocalAlertNotification } from "@/src/services/notifications";
import { enqueueOfflineItem, getOfflineQueue } from "@/src/services/offlineQueue";
import { placeConfirmedEmergencyCall } from "@/src/services/telephony";
import { useVitalsMonitor } from "@/src/services/vitalsMonitor";
import { makeStyles, radius, spacing, useTheme } from "@/src/theme";
import { fmtDateTime, formatReadingsSummary } from "@/src/vitals";

function statusTone(status: string): "success" | "warning" | "error" | "neutral" {
  if (status === "sent" || status === "delivered" || status === "call_initiated") return "success";
  if (status === "pending_device" || status === "composer_opened" || status === "dialer_opened" || status === "queued_offline") {
    return "warning";
  }
  if (status === "failed") return "error";
  return "neutral";
}

export default function Emergency() {
  const s = useStyles();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const toast = useToast();
  const qc = useQueryClient();
  const { user } = useAuth();
  const contacts = useContacts();
  const latest = useLatest();
  const {
    isOnline,
    offlineQueueCount,
    notificationHistory,
    refreshHistory,
    clearHistory,
    flushOffline,
    pendingCallContact,
    dismissPendingCall,
    setPendingCallContact,
    runEmergencySmsForContacts,
  } = useVitalsMonitor();

  const log = useQuery({ queryKey: ["dispatch-log"], queryFn: () => api<Dispatch[]>("/emergency/log") });
  const notif = useQuery({ queryKey: ["notification-settings"], queryFn: () => api<NotificationSettings>("/settings/notifications") });

  const [open, setOpen] = useState(false);
  const [message, setMessage] = useState("");
  const [includeVitals, setIncludeVitals] = useState(true);
  const [sending, setSending] = useState(false);
  const [calling, setCalling] = useState(false);

  const people = (contacts.data ?? []).filter((c) => c.kind === "person");
  const hospitals = (contacts.data ?? []).filter((c) => c.kind === "hospital");
  const bottomChrome = usesNativeTabs ? insets.bottom : 0;
  const liveReady = !!(notif.data?.smtp_configured || notif.data?.fcm_configured);

  useEffect(() => {
    refreshHistory();
  }, [refreshHistory]);

  const send = async () => {
    if (!user) return;
    setSending(true);
    const allContacts = contacts.data ?? [];
    const realReading = includeVitals ? latest.data?.latest_device ?? null : null;
    const isMobile = Platform.OS === "android" || Platform.OS === "ios";
    const summaryText = message.trim() || "Emergency assistance requested via VitalLink";

    try {
      const d = await api<Dispatch>("/emergency/dispatch", {
        method: "POST",
        body: {
          message,
          include_vitals: includeVitals,
          client_channels_handled: isMobile,
          client_platform: Platform.OS,
        },
        timeoutMs: 12000,
      });

      const smsResults = isMobile
        ? await runEmergencySmsForContacts({
            contacts: allContacts,
            message: summaryText,
            reading: realReading,
            dispatchId: d.dispatch_id,
            allowComposerFallback: true,
          })
        : [];

      await fireLocalAlertNotification({
        userId: user.user_id,
        title: `VitalLink SOS Dispatched (${user.name})`,
        body: `${summaryText} | ${formatReadingsSummary(realReading)}`,
        severity: "critical",
        metric: "manual_sos",
        dispatchId: d.dispatch_id,
        patientName: user.name,
        readingsSummary: formatReadingsSummary(realReading),
        source: "local",
      });
      await refreshHistory();

      const mergedSent = d.sent + smsResults.filter((r) => r.status === "sent" || r.status === "delivered").length;
      const mergedFailed = d.failed + smsResults.filter((r) => r.status === "failed").length;
      const composerCount = smsResults.filter((r) => r.status === "composer_opened").length;

      if (mergedFailed > 0 && mergedSent === 0) {
        toast(`Alert processed with ${mergedFailed} failed channel(s). Check log below.`, "error");
      } else if (mergedSent > 0) {
        toast(
          `Confirmed sent on ${mergedSent} channel(s)${composerCount ? `, ${composerCount} SMS composer opened` : ""}${mergedFailed ? `, ${mergedFailed} failed` : ""}.`,
          mergedFailed > 0 ? "info" : "success",
        );
      } else if (composerCount > 0) {
        toast(`Opened SMS composer for ${composerCount} contact(s). Delivery not confirmed by Android.`, "info");
      } else {
        toast("SOS logged. Configure SMTP/FCM or use Android SIM for live delivery.", "info");
      }

      setOpen(false);
      setMessage("");
      qc.invalidateQueries({ queryKey: ["dispatch-log"] });

      const callTarget = allContacts.find((c) => c.phone && c.notify_call);
      if (callTarget) {
        setPendingCallContact(callTarget);
      }
    } catch (e: any) {
      // If network/backend unreachable, execute offline local notifications + SIM SMS and queue online channels
      const msgStr = String(e?.message || "");
      const looksOffline =
        !isOnline ||
        msgStr.includes("Network") ||
        msgStr.includes("Failed to fetch") ||
        msgStr.includes("Aborted") ||
        msgStr.includes("timed out");

      if (!looksOffline) {
        toast(msgStr, "error");
      } else {
        const localSmsResults: DispatchResult[] = isMobile
          ? await runEmergencySmsForContacts({
              contacts: allContacts,
              message: summaryText,
              reading: realReading,
              dispatchId: null,
              allowComposerFallback: true,
            })
          : [];

        const localNotif = await fireLocalAlertNotification({
          userId: user.user_id,
          title: `VitalLink OFFLINE SOS (${user.name})`,
          body: `${summaryText} | ${formatReadingsSummary(realReading)}`,
          severity: "critical",
          metric: "offline_sos",
          patientName: user.name,
          readingsSummary: formatReadingsSummary(realReading),
          source: "local",
        });

        await enqueueOfflineItem(user.user_id, {
          kind: "offline_incident",
          id: `sos_${Date.now()}`,
          timestamp: new Date().toISOString(),
          trigger: "manual",
          message: summaryText,
          reading: realReading,
          results: [
            ...localSmsResults,
            {
              channel: "local_notification",
              name: user.name,
              to: Platform.OS,
              status: localNotif.status === "delivered" ? "delivered" : "failed",
              detail: localNotif.status === "delivered" ? "Local emergency notification shown offline" : localNotif.error,
              timestamp: localNotif.timestamp,
            },
          ],
          redispatch_online_channels: true,
        });
        await getOfflineQueue(user.user_id);
        await refreshHistory();
        toast("Offline SOS: local alert/SMS triggered. Email & FCM queued until online.", "info");
        setOpen(false);
        setMessage("");

        const callTarget = allContacts.find((c) => c.phone && c.notify_call);
        if (callTarget) {
          setPendingCallContact(callTarget);
        }
      }
    } finally {
      setSending(false);
    }
  };

  const confirmAndPlaceCall = async () => {
    if (!pendingCallContact?.phone || !user) return;
    setCalling(true);
    try {
      const res = await placeConfirmedEmergencyCall({
        contact_id: pendingCallContact.contact_id,
        name: pendingCallContact.name,
        phone: pendingCallContact.phone,
      });

      const latestDispatch = (log.data ?? [])[0];
      if (latestDispatch && isOnline) {
        await api(`/emergency/dispatch/${latestDispatch.dispatch_id}/client-results`, {
          method: "POST",
          body: { results: [res] },
        }).catch(() => {});
        qc.invalidateQueries({ queryKey: ["dispatch-log"] });
      } else {
        await enqueueOfflineItem(user.user_id, {
          kind: "offline_incident",
          id: `call_${Date.now()}`,
          timestamp: new Date().toISOString(),
          trigger: "manual",
          message: `Emergency call action for ${pendingCallContact.name}`,
          results: [res],
          redispatch_online_channels: false,
        });
      }

      if (res.status === "failed") {
        toast(res.error || "Could not place emergency call", "error");
      } else {
        toast(res.detail || `Call status: ${res.status}`, "success");
      }
      dismissPendingCall();
    } finally {
      setCalling(false);
    }
  };

  return (
    <View style={s.root}>
      <View style={[s.header, { paddingTop: insets.top + spacing.sm }]}>
        <Text style={s.title}>Emergency</Text>
        <Pressable testID="alert-settings-button" onPress={() => router.push("/alert-settings")} style={s.setupBtn}>
          <Icon name="settings-outline" size={16} color={colors.brandPrimary} />
          <Text style={s.setupText}>Alert setup</Text>
        </Pressable>
      </View>

      <ScrollView
        contentContainerStyle={{ padding: spacing.lg, paddingBottom: bottomChrome + spacing.xl }}
        refreshControl={
          <RefreshControl
            refreshing={contacts.isRefetching}
            onRefresh={() => {
              contacts.refetch();
              log.refetch();
              notif.refetch();
              refreshHistory();
            }}
            tintColor={colors.brandPrimary}
          />
        }
      >
        <Pressable
          testID="sos-button"
          onPress={() => (contacts.data?.length ? setOpen(true) : toast("Add an emergency contact or hospital first.", "error"))}
          style={({ pressed }) => [s.sos, pressed && { transform: [{ scale: 0.98 }] }]}
        >
          <View style={s.sosIcon}><Icon name="alert" size={30} color={colors.error} /></View>
          <View style={{ flex: 1 }}>
            <Text style={s.sosTitle}>Send emergency alert</Text>
            <Text style={s.sosBody}>
              Dispatches real SIM SMS, FCM push alerts, and hospital SMTP email{latest.data?.mode === "live" ? " with live wristband readings" : ""}.
            </Text>
          </View>
        </Pressable>

        {(!isOnline || offlineQueueCount > 0) && (
          <View style={s.offlineBanner}>
            <Icon name="cloud-offline-outline" size={18} color={colors.onWarningSoft} />
            <Text style={s.setupNoticeText}>
              {!isOnline
                ? `Offline mode: local alerts and carrier SIM SMS/calls stay active. ${offlineQueueCount} online alert(s) queued.`
                : `${offlineQueueCount} offline alert(s) waiting to sync.`}
            </Text>
            {isOnline && offlineQueueCount > 0 && (
              <Pressable onPress={() => flushOffline().then((r) => toast(`Synced ${r.flushed} queued item(s)`, "success"))}>
                <Text style={[s.setupText, { paddingHorizontal: 8 }]}>Sync</Text>
              </Pressable>
            )}
          </View>
        )}

        {notif.data && !liveReady && (
          <Pressable testID="delivery-setup-banner" onPress={() => router.push("/alert-settings")} style={s.setupNotice}>
            <Icon name="information-circle-outline" size={18} color={colors.onWarningSoft} />
            <Text style={s.setupNoticeText}>
              Free SMTP Email and Firebase FCM Push are not configured yet. Tap Alert setup to configure them (Android SIM SMS & Calls work without them).
            </Text>
          </Pressable>
        )}

        <SectionTitle
          title="Emergency contacts"
          action={
            <Button
              testID="add-contact-button"
              title="Add"
              icon="add"
              variant="secondary"
              style={s.smallBtn}
              onPress={() => router.push({ pathname: "/contact-form", params: { kind: "person" } })}
            />
          }
        />
        {people.length === 0 ? (
          <Empty text="No emergency contacts added yet." testID="contacts-empty" />
        ) : (
          people.map((c) => <ContactRow key={c.contact_id} c={c} onRequestCall={() => setPendingCallContact(c)} />)
        )}

        <SectionTitle
          title="Hospitals"
          action={
            <Button
              testID="add-hospital-button"
              title="Add"
              icon="add"
              variant="secondary"
              style={s.smallBtn}
              onPress={() => router.push({ pathname: "/contact-form", params: { kind: "hospital" } })}
            />
          }
        />
        {hospitals.length === 0 ? (
          <Empty text="No hospitals added. Add one to receive free SMTP email notifications." testID="hospitals-empty" />
        ) : (
          hospitals.map((c) => <ContactRow key={c.contact_id} c={c} onRequestCall={() => setPendingCallContact(c)} />)
        )}

        <SectionTitle title="Dispatch delivery log" />
        {(log.data ?? []).length === 0 ? (
          <Empty text="No real emergency alerts have been dispatched yet." testID="dispatch-log-empty" />
        ) : (
          (log.data ?? []).map((d) => (
            <Card key={d.dispatch_id} testID={`dispatch-${d.dispatch_id}`} style={{ marginBottom: spacing.sm, gap: 6 }}>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: spacing.xs, alignItems: "center" }}>
                <Text style={s.logTime}>{fmtDateTime(d.timestamp)}</Text>
                <View style={{ flex: 1 }} />
                {d.trigger === "auto" && <Pill label="AUTO" tone="brand" />}
                {d.sent > 0 && <Pill label={`${d.sent} confirmed`} tone="success" />}
                {(d.pending ?? 0) > 0 && <Pill label={`${d.pending} action/pending`} tone="warning" />}
                {d.failed > 0 && <Pill label={`${d.failed} failed`} tone="error" />}
              </View>
              {!!d.emergency_type && <Text style={s.small}>{d.emergency_type}</Text>}
              {!!d.message && <Text style={s.cMeta}>{d.message}</Text>}
              {d.results.map((r, i) => (
                <View key={i} style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                  <Pill label={`${r.channel.toUpperCase()} · ${r.status.replace("_", " ")}`} tone={statusTone(r.status)} />
                  <Text style={[s.cMeta, { flex: 1 }]} numberOfLines={2}>
                    {r.name}{r.error ? ` — ${r.error}` : r.detail ? ` — ${r.detail}` : ""}
                  </Text>
                </View>
              ))}
            </Card>
          ))
        )}

        <SectionTitle
          title="Device notification history"
          action={
            notificationHistory.length > 0 ? (
              <Button title="Clear" variant="ghost" style={s.smallBtn} onPress={clearHistory} />
            ) : undefined
          }
        />
        {notificationHistory.length === 0 ? (
          <Empty text="No local or push alerts recorded on this device yet." testID="local-notif-history-empty" />
        ) : (
          notificationHistory.slice(0, 20).map((item) => (
            <Card key={item.id} style={{ marginBottom: spacing.sm, gap: 4 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: spacing.xs, flexWrap: "wrap" }}>
                <Pill
                  label={item.delivery_channel.replace("_", " ").toUpperCase()}
                  tone={item.status === "delivered" ? "success" : "error"}
                />
                <Pill label={item.severity.toUpperCase()} tone={item.severity === "critical" ? "error" : "warning"} />
                <View style={{ flex: 1 }} />
                <Text style={s.small}>{fmtDateTime(item.timestamp)}</Text>
              </View>
              <Text style={s.cName}>{item.title}</Text>
              <Text style={s.cMeta}>{item.body}</Text>
              {!!item.error && <Text style={[s.small, { color: colors.error }]}>{item.error}</Text>}
            </Card>
          ))
        )}

        <Disclaimer />
      </ScrollView>

      <Modal visible={open} transparent animationType="slide" onRequestClose={() => setOpen(false)}>
        <KeyboardAvoidingView behavior="padding" style={{ flex: 1 }}>
          <Pressable style={s.backdrop} onPress={() => setOpen(false)} testID="sos-sheet-backdrop" />
          <View style={[s.sheet, { paddingBottom: insets.bottom + spacing.lg }]} testID="sos-sheet">
            <View style={s.grabber} />
            <Text style={s.sheetTitle}>Confirm emergency alert</Text>
            <Text style={s.cMeta}>
              Will dispatch to {people.length} contact(s) and {hospitals.length} hospital(s). SMS uses your mobile carrier SIM (standard SMS charges may apply).
            </Text>
            <TextInput
              testID="sos-message-input"
              value={message}
              onChangeText={setMessage}
              placeholder="Optional message (e.g. location, symptoms)"
              placeholderTextColor={colors.muted}
              style={s.input}
              multiline
              maxLength={500}
            />
            <View style={s.switchRow}>
              <Text style={s.cName}>Include latest wristband readings</Text>
              <Switch
                testID="sos-include-vitals-switch"
                value={includeVitals}
                onValueChange={setIncludeVitals}
                trackColor={{ true: colors.brandPrimary, false: colors.border }}
              />
            </View>
            <Text style={s.small}>Only real wristband readings are shared. Demo data is never sent.</Text>
            <Button testID="sos-confirm-button" title="Send real alert now" icon="send" variant="danger" onPress={send} loading={sending} style={{ marginTop: spacing.md }} />
            <Button testID="sos-cancel-button" title="Cancel" variant="ghost" onPress={() => setOpen(false)} />
          </View>
        </KeyboardAvoidingView>
      </Modal>

      <Modal visible={!!pendingCallContact} transparent animationType="fade" onRequestClose={dismissPendingCall}>
        <View style={s.callModalWrap}>
          <Card style={{ width: "100%", maxWidth: 400, gap: spacing.md }}>
            <Text style={s.sheetTitle}>Confirm emergency phone call</Text>
            <Text style={s.cMeta}>
              Call {pendingCallContact?.name} at {pendingCallContact?.phone}? This places a real voice call through your device&apos;s phone/SIM (carrier call charges may apply).
            </Text>
            <Button
              testID="confirm-emergency-call-button"
              title={`Call ${pendingCallContact?.name ?? ""}`}
              icon="call"
              variant="danger"
              onPress={confirmAndPlaceCall}
              loading={calling}
            />
            <Button testID="cancel-emergency-call-button" title="Cancel" variant="ghost" onPress={dismissPendingCall} />
          </Card>
        </View>
      </Modal>
    </View>
  );
}

function Empty({ text, testID }: { text: string; testID: string }) {
  const s = useStyles();
  return <Card testID={testID}><Text style={s.cMeta}>{text}</Text></Card>;
}

function ContactRow({ c, onRequestCall }: { c: Contact; onRequestCall: () => void }) {
  const s = useStyles();
  const { colors } = useTheme();
  const router = useRouter();
  const channels = [
    c.notify_sms && c.phone && "SIM SMS",
    c.notify_call && c.phone && "Call",
    c.notify_email && c.email && "Email",
    c.notify_push !== false && `Push (${c.push_devices_count ?? 0})`,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <Pressable testID={`contact-row-${c.contact_id}`} onPress={() => router.push({ pathname: "/contact-form", params: { id: c.contact_id } })}>
      <Card style={s.cRow}>
        <View style={s.avatar}><Icon name={c.kind === "hospital" ? "business" : "person"} size={20} color={colors.brandPrimary} /></View>
        <View style={{ flex: 1 }}>
          <Text style={s.cName}>{c.name}{c.relation ? ` · ${c.relation}` : ""}</Text>
          <Text style={s.cMeta} numberOfLines={1}>{c.phone || c.email}</Text>
          <Text style={s.small}>{channels || "No notification channel enabled"}</Text>
        </View>
        {!!c.phone && (
          <Pressable testID={`contact-call-${c.contact_id}`} onPress={onRequestCall} style={s.round} hitSlop={4}>
            <Icon name="call" size={18} color={colors.error} />
          </Pressable>
        )}
      </Card>
    </Pressable>
  );
}

const useStyles = makeStyles((c) => ({
  root: { flex: 1, backgroundColor: c.surface },
  header: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: spacing.lg, paddingBottom: spacing.md, backgroundColor: c.surface, borderBottomWidth: 0.5, borderBottomColor: c.divider },
  title: { fontSize: 26, fontWeight: "800", color: c.onSurface, letterSpacing: -0.6 },
  setupBtn: { flexDirection: "row", alignItems: "center", gap: 6, height: 36, paddingHorizontal: spacing.md, borderRadius: radius.pill, backgroundColor: c.brandTertiary },
  setupText: { fontSize: 13, fontWeight: "700", color: c.brandPrimary },
  setupNotice: { flexDirection: "row", alignItems: "center", gap: spacing.sm, marginTop: spacing.md, padding: spacing.md, borderRadius: radius.md, backgroundColor: c.warningSoft },
  offlineBanner: { flexDirection: "row", alignItems: "center", gap: spacing.sm, marginTop: spacing.md, padding: spacing.md, borderRadius: radius.md, backgroundColor: c.warningSoft },
  setupNoticeText: { flex: 1, fontSize: 12, lineHeight: 17, color: c.onWarningSoft, fontWeight: "600" },
  sos: { flexDirection: "row", alignItems: "center", gap: spacing.lg, padding: spacing.lg, borderRadius: radius.lg, backgroundColor: c.error },
  sosIcon: { width: 56, height: 56, borderRadius: 28, backgroundColor: c.onError, alignItems: "center", justifyContent: "center" },
  sosTitle: { color: c.onError, fontSize: 18, fontWeight: "800" },
  sosBody: { color: c.onError, fontSize: 13, lineHeight: 18, marginTop: 2, opacity: 0.92 },
  smallBtn: { minHeight: 36, paddingHorizontal: spacing.md },
  cRow: { flexDirection: "row", alignItems: "center", gap: spacing.md, marginBottom: spacing.sm, padding: spacing.md },
  avatar: { width: 40, height: 40, borderRadius: 20, backgroundColor: c.brandTertiary, alignItems: "center", justifyContent: "center" },
  cName: { fontSize: 15, fontWeight: "700", color: c.onSurface, flexShrink: 1 },
  cMeta: { fontSize: 13, color: c.onSurfaceTertiary, lineHeight: 18 },
  small: { fontSize: 12, color: c.muted, marginTop: 2 },
  round: { width: 44, height: 44, borderRadius: 22, backgroundColor: c.errorSoft, alignItems: "center", justifyContent: "center" },
  logTime: { fontSize: 13, fontWeight: "700", color: c.onSurface },
  backdrop: { flex: 1, backgroundColor: c.overlay },
  sheet: { backgroundColor: c.surfaceSecondary, borderTopLeftRadius: radius.lg, borderTopRightRadius: radius.lg, padding: spacing.lg, gap: spacing.sm },
  grabber: { alignSelf: "center", width: 40, height: 5, borderRadius: 3, backgroundColor: c.border, marginBottom: spacing.sm },
  sheetTitle: { fontSize: 20, fontWeight: "800", color: c.onSurface },
  input: { minHeight: 88, borderRadius: radius.md, borderWidth: 1, borderColor: c.border, padding: spacing.md, fontSize: 15, color: c.onSurface, textAlignVertical: "top", marginTop: spacing.sm },
  switchRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: spacing.md, marginTop: spacing.sm },
  callModalWrap: { flex: 1, backgroundColor: c.overlay, alignItems: "center", justifyContent: "center", padding: spacing.lg },
}));
