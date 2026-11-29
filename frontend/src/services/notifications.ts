import * as BackgroundTask from "expo-background-task";
import * as Device from "expo-device";
import * as Notifications from "expo-notifications";
import * as TaskManager from "expo-task-manager";
import { Platform } from "react-native";

import { api, TOKEN_KEY, type Alert } from "@/src/api";
import { storage } from "@/src/utils/storage";

export const EMERGENCY_CHANNEL_ID = "vitallink-emergency";
export const ALERTS_CHANNEL_ID = "vitallink-alerts";
export const EMERGENCY_CATEGORY_ID = "vitallink-emergency-actions";
export const BACKGROUND_PUSH_TASK = "VITALLINK_BACKGROUND_PUSH_TASK";
export const BACKGROUND_SYNC_TASK = "VITALLINK_BACKGROUND_MONITOR_TASK";

const HISTORY_KEY_PREFIX = "vitallink_notif_history_";
const NOTIFIED_IDS_PREFIX = "vitallink_notified_ids_";
const ACTIVE_USER_KEY = "vitallink_active_user_id";
const MAX_HISTORY_ITEMS = 120;

export interface LocalNotificationRecord {
  id: string;
  timestamp: string;
  title: string;
  body: string;
  severity: "critical" | "warning" | "info";
  metric?: string;
  source: "device" | "push" | "local";
  delivery_channel: "android_local" | "fcm_push" | "web_local";
  status: "delivered" | "failed";
  error?: string;
  patient_name?: string;
  readings_summary?: string;
  acknowledged: boolean;
  alert_id?: string;
  dispatch_id?: string;
}

function historyKey(userId: string): string {
  return `${HISTORY_KEY_PREFIX}${userId || "anon"}`;
}

export async function getNotificationHistory(userId: string): Promise<LocalNotificationRecord[]> {
  const raw = await storage.getItem<string | null>(historyKey(userId), null);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export async function appendNotificationHistory(
  userId: string,
  entry: LocalNotificationRecord,
): Promise<LocalNotificationRecord[]> {
  const current = await getNotificationHistory(userId);
  const filtered = current.filter((x) => x.id !== entry.id);
  const updated = [entry, ...filtered].slice(0, MAX_HISTORY_ITEMS);
  await storage.setItem(historyKey(userId), JSON.stringify(updated));
  return updated;
}

export async function acknowledgeLocalNotification(userId: string, idOrAlertId: string): Promise<void> {
  const current = await getNotificationHistory(userId);
  const updated = current.map((item) =>
    item.id === idOrAlertId || item.alert_id === idOrAlertId
      ? { ...item, acknowledged: true }
      : item,
  );
  await storage.setItem(historyKey(userId), JSON.stringify(updated));
}

export async function clearNotificationHistory(userId: string): Promise<void> {
  await storage.removeItem(historyKey(userId));
}

export async function getNotifiedAlertIds(userId: string): Promise<string[]> {
  const raw = await storage.getItem<string | null>(`${NOTIFIED_IDS_PREFIX}${userId}`, null);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export async function markAlertIdNotified(userId: string, alertId: string): Promise<void> {
  const cur = await getNotifiedAlertIds(userId);
  if (cur.includes(alertId)) return;
  const next = [alertId, ...cur].slice(0, 200);
  await storage.setItem(`${NOTIFIED_IDS_PREFIX}${userId}`, JSON.stringify(next));
}

if (Platform.OS !== "web") {
  Notifications.setNotificationHandler({
    handleNotification: async () => ({
      shouldPlaySound: true,
      shouldSetBadge: true,
      shouldShowBanner: true,
      shouldShowList: true,
    }),
  });

  if (!TaskManager.isTaskDefined(BACKGROUND_PUSH_TASK)) {
    TaskManager.defineTask<Notifications.NotificationTaskPayload>(
      BACKGROUND_PUSH_TASK,
      async ({ data, error }) => {
        if (error || !data) {
          return Notifications.BackgroundNotificationTaskResult.Failed;
        }
        try {
          const activeUser = (await storage.getItem<string | null>(ACTIVE_USER_KEY, null)) || "anon";
          const payload: any = (data as any)?.notification?.request?.content?.data || (data as any)?.data || {};
          const title = String(
            (data as any)?.notification?.request?.content?.title ||
              `VitalLink EMERGENCY: ${payload.patient_name || "Patient"}`,
          );
          const body = String(
            (data as any)?.notification?.request?.content?.body ||
              payload.message ||
              "Background emergency push alert received.",
          );
          await appendNotificationHistory(activeUser, {
            id: String(payload.dispatch_id || `bg_push_${Date.now()}`),
            timestamp: String(payload.timestamp || new Date().toISOString()),
            title,
            body,
            severity: "critical",
            metric: payload.emergency_type ? String(payload.emergency_type) : undefined,
            source: "push",
            delivery_channel: "fcm_push",
            status: "delivered",
            patient_name: payload.patient_name ? String(payload.patient_name) : undefined,
            acknowledged: false,
            dispatch_id: payload.dispatch_id ? String(payload.dispatch_id) : undefined,
          });
          return Notifications.BackgroundNotificationTaskResult.NewData;
        } catch {
          return Notifications.BackgroundNotificationTaskResult.Failed;
        }
      },
    );
  }

  if (!TaskManager.isTaskDefined(BACKGROUND_SYNC_TASK)) {
    TaskManager.defineTask(BACKGROUND_SYNC_TASK, async () => {
      try {
        const token = await storage.secureGet<string | null>(TOKEN_KEY, null);
        const userId = await storage.getItem<string | null>(ACTIVE_USER_KEY, null);
        if (!token || !userId) {
          return BackgroundTask.BackgroundTaskResult.Success;
        }

        const notified = await getNotifiedAlertIds(userId);
        let newAlertsFound = false;

        try {
          const alerts = await api<Alert[]>("/alerts?limit=20", { token, timeoutMs: 8000 });
          for (const a of alerts) {
            if (a.source !== "device" || a.acknowledged || notified.includes(a.alert_id)) {
              continue;
            }
            newAlertsFound = true;
            await fireLocalAlertNotification({
              userId,
              title: `VitalLink ${a.severity.toUpperCase()}: ${a.metric.replace("_", " ").toUpperCase()}`,
              body: a.message,
              severity: a.severity,
              metric: a.metric,
              alertId: a.alert_id,
              source: "device",
              timestamp: a.timestamp,
            });
            await markAlertIdNotified(userId, a.alert_id);
          }
        } catch {
          // Backend unreachable in background; live BLE alerts run directly on the foreground BLE session
        }

        return newAlertsFound
          ? BackgroundTask.BackgroundTaskResult.Success
          : BackgroundTask.BackgroundTaskResult.Success;
      } catch {
        return BackgroundTask.BackgroundTaskResult.Failed;
      }
    });
  }
}

export async function initializeNotifications(userId: string): Promise<{
  granted: boolean;
  platform: string;
}> {
  await storage.setItem(ACTIVE_USER_KEY, userId);

  if (Platform.OS === "web") {
    if (typeof window !== "undefined" && "Notification" in window) {
      if (Notification.permission === "granted") return { granted: true, platform: "web" };
      if (Notification.permission !== "denied") {
        const perm = await Notification.requestPermission();
        return { granted: perm === "granted", platform: "web" };
      }
    }
    return { granted: false, platform: "web" };
  }

  if (Platform.OS === "android") {
    const IMPORTANCE_MAX: Notifications.AndroidImportance = 7;
    const IMPORTANCE_HIGH: Notifications.AndroidImportance = 6;
    const VISIBILITY_PUBLIC: Notifications.AndroidNotificationVisibility = 1;

    await Notifications.setNotificationChannelAsync(EMERGENCY_CHANNEL_ID, {
      name: "Critical Emergency Alerts",
      description: "High-priority alerts for critical vital threshold breaches and SOS triggers",
      importance: IMPORTANCE_MAX,
      sound: "default",
      enableVibrate: true,
      vibrationPattern: [0, 500, 250, 500, 250, 500],
      enableLights: true,
      lightColor: "#D32F2F",
      bypassDnd: true,
      lockscreenVisibility: VISIBILITY_PUBLIC,
    });

    await Notifications.setNotificationChannelAsync(ALERTS_CHANNEL_ID, {
      name: "Vital Threshold Warnings",
      description: "Warnings for temperature or battery threshold events",
      importance: IMPORTANCE_HIGH,
      sound: "default",
      enableVibrate: true,
      vibrationPattern: [0, 250, 150, 250],
    });
  }

  await Notifications.setNotificationCategoryAsync(EMERGENCY_CATEGORY_ID, [
    {
      identifier: "CALL_EMERGENCY",
      buttonTitle: "Call Contact",
      options: { opensAppToForeground: true },
    },
    {
      identifier: "ACK_ALERT",
      buttonTitle: "Acknowledge",
      options: { opensAppToForeground: false },
    },
  ]);

  const perms = await Notifications.getPermissionsAsync();
  let finalStatus = perms.status;
  if (finalStatus !== "granted") {
    const req = await Notifications.requestPermissionsAsync({
      ios: { allowAlert: true, allowBadge: true, allowSound: true, allowCriticalAlerts: true },
      android: {},
    });
    finalStatus = req.status;
  }

  try {
    await Notifications.registerTaskAsync(BACKGROUND_PUSH_TASK);
  } catch {
    // Task registration may already be registered or unsupported in current host
  }

  try {
    const status = await BackgroundTask.getStatusAsync();
    if (status === BackgroundTask.BackgroundTaskStatus.Available) {
      await BackgroundTask.registerTaskAsync(BACKGROUND_SYNC_TASK, { minimumInterval: 15 });
    }
  } catch {
    // Background task optional in Expo Go / simulator
  }

  return { granted: finalStatus === "granted", platform: Platform.OS };
}

export async function getNativeFcmPushToken(): Promise<{
  ok: boolean;
  token?: string;
  deviceName: string;
  error?: string;
}> {
  const deviceName = Device.modelName || Device.deviceName || `${Platform.OS} device`;
  if (Platform.OS === "web") {
    return {
      ok: false,
      deviceName,
      error: "Native FCM device token requires the VitalLink Android app",
    };
  }
  try {
    const perms = await Notifications.getPermissionsAsync();
    if (perms.status !== "granted") {
      const req = await Notifications.requestPermissionsAsync();
      if (req.status !== "granted") {
        return { ok: false, deviceName, error: "Notification permission denied on this device" };
      }
    }
    const pushToken = await Notifications.getDevicePushTokenAsync();
    const raw = typeof pushToken.data === "string" ? pushToken.data : String(pushToken.data || "");
    if (!raw) {
      return { ok: false, deviceName, error: "Empty FCM push token returned by OS" };
    }
    return { ok: true, token: raw, deviceName };
  } catch (e: any) {
    return {
      ok: false,
      deviceName,
      error: e?.message || "Could not obtain native FCM token (verify google-services.json in Android build)",
    };
  }
}

export async function registerCurrentDevicePushToken(opts: {
  role?: "patient" | "contact";
  contactId?: string;
}): Promise<{ ok: boolean; deviceName: string; error?: string }> {
  const tok = await getNativeFcmPushToken();
  if (!tok.ok || !tok.token) {
    return { ok: false, deviceName: tok.deviceName, error: tok.error };
  }
  try {
    await api("/devices/push-token", {
      method: "POST",
      body: {
        token: tok.token,
        platform: Platform.OS === "ios" ? "ios" : "android",
        device_name: tok.deviceName,
        role: opts.contactId ? "contact" : (opts.role ?? "patient"),
        contact_id: opts.contactId ?? null,
      },
    });
    return { ok: true, deviceName: tok.deviceName };
  } catch (e: any) {
    return { ok: false, deviceName: tok.deviceName, error: e?.message || "Failed to save token on server" };
  }
}

export async function fireLocalAlertNotification(opts: {
  userId: string;
  title: string;
  body: string;
  severity: "critical" | "warning" | "info";
  metric?: string;
  alertId?: string;
  dispatchId?: string;
  patientName?: string;
  readingsSummary?: string;
  source?: "device" | "push" | "local";
  timestamp?: string;
}): Promise<LocalNotificationRecord> {
  const ts = opts.timestamp || new Date().toISOString();
  const id = opts.alertId || opts.dispatchId || `loc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

  if (Platform.OS === "web") {
    let status: "delivered" | "failed" = "failed";
    let error: string | undefined;
    try {
      if (typeof window !== "undefined" && "Notification" in window) {
        if (Notification.permission === "granted") {
          new Notification(opts.title, { body: opts.body });
          status = "delivered";
        } else {
          error = "Browser notification permission not granted";
        }
      } else {
        error = "Web Notification API unavailable";
      }
    } catch (e: any) {
      error = e?.message || "Web notification blocked";
    }
    const rec: LocalNotificationRecord = {
      id,
      timestamp: ts,
      title: opts.title,
      body: opts.body,
      severity: opts.severity,
      metric: opts.metric,
      source: opts.source ?? "local",
      delivery_channel: "web_local",
      status,
      error,
      patient_name: opts.patientName,
      readings_summary: opts.readingsSummary,
      acknowledged: false,
      alert_id: opts.alertId,
      dispatch_id: opts.dispatchId,
    };
    await appendNotificationHistory(opts.userId, rec);
    return rec;
  }

  let status: "delivered" | "failed" = "failed";
  let error: string | undefined;
  try {
    await Notifications.scheduleNotificationAsync({
      content: {
        title: opts.title,
        body: opts.body,
        sound: "default",
        priority:
          opts.severity === "critical"
            ? Notifications.AndroidNotificationPriority.MAX
            : Notifications.AndroidNotificationPriority.HIGH,
        categoryIdentifier: opts.severity === "critical" ? EMERGENCY_CATEGORY_ID : undefined,
        data: {
          alert_id: opts.alertId ?? "",
          dispatch_id: opts.dispatchId ?? "",
          severity: opts.severity,
          metric: opts.metric ?? "",
          timestamp: ts,
        },
      },
      trigger:
        Platform.OS === "android"
          ? {
              channelId: opts.severity === "critical" ? EMERGENCY_CHANNEL_ID : ALERTS_CHANNEL_ID,
            }
          : null,
    });
    status = "delivered";
  } catch (e: any) {
    error = e?.message || "Local notification scheduling failed";
  }

  const rec: LocalNotificationRecord = {
    id,
    timestamp: ts,
    title: opts.title,
    body: opts.body,
    severity: opts.severity,
    metric: opts.metric,
    source: opts.source ?? "local",
    delivery_channel: "android_local",
    status,
    error,
    patient_name: opts.patientName,
    readings_summary: opts.readingsSummary,
    acknowledged: false,
    alert_id: opts.alertId,
    dispatch_id: opts.dispatchId,
  };
  await appendNotificationHistory(opts.userId, rec);
  return rec;
}
