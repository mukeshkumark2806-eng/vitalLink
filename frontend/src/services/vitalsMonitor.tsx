import NetInfo from "@react-native-community/netinfo";
import * as Notifications from "expo-notifications";
import { useRouter } from "expo-router";
import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { AppState, Platform } from "react-native";

import {
  api,
  DEFAULT_THRESHOLDS,
  resolveWsBaseUrl,
  TOKEN_KEY,
  type Alert,
  type BluetoothReadingPayload,
  type BluetoothSyncResponse,
  type Contact,
  type DeviceStatus,
  type Dispatch,
  type DispatchResult,
  type LatestResponse,
  type Reading,
  type User,
} from "@/src/api";
import { useAuth } from "@/src/auth";
import { queryClient } from "@/src/query-client";
import {
  BleTransportClient,
  getBleCapabilities,
  requestAndroidBlePermissions,
  type BleCapabilityInfo,
  type BleConfig,
  type BleConnectionState,
  type BleDiscoveredDevice,
  type BleServiceSummary,
} from "@/src/services/ble";
import { BLE_UUID_PRESETS, type ParsedBleTelemetry } from "@/src/services/bleParser";
import {
  acknowledgeLocalNotification,
  clearNotificationHistory,
  fireLocalAlertNotification,
  getNotificationHistory,
  getNotifiedAlertIds,
  initializeNotifications,
  markAlertIdNotified,
  registerCurrentDevicePushToken,
  type LocalNotificationRecord,
} from "@/src/services/notifications";
import { enqueueOfflineItem, flushOfflineQueue, getOfflineQueue } from "@/src/services/offlineQueue";
import { sendEmergencySmsToContact, subscribeSmsDelivery } from "@/src/services/telephony";
import { storage } from "@/src/utils/storage";
import { evaluateReadingLocally, formatReadingsSummary } from "@/src/vitals";

const CACHED_USER_PREFIX = "vitallink_cached_user_";
const CACHED_CONTACTS_PREFIX = "vitallink_cached_contacts_";
const LEGACY_ESP32_WIFI_PREFIX = "vitallink_esp32_local_url_";
const BLE_CONFIG_PREFIX = "vitallink_ble_config_";
const BLE_SAVED_DEVICE_PREFIX = "vitallink_ble_saved_";

const DEFAULT_BLE_CONFIG: BleConfig = {
  preset: BLE_UUID_PRESETS[0].key,
  serviceUuid: BLE_UUID_PRESETS[0].serviceUuid,
  characteristicUuid: BLE_UUID_PRESETS[0].characteristicUuid,
};

export interface SavedBleDevice {
  id: string;
  name: string;
  autoReconnect: boolean;
}

interface VitalsMonitorContextValue {
  isOnline: boolean;
  wsConnected: boolean;
  offlineQueueCount: number;
  bleCapabilities: BleCapabilityInfo;
  bleState: BleConnectionState;
  bleScanning: boolean;
  bleError: string | null;
  bleDevices: BleDiscoveredDevice[];
  connectedBleDevice: BleDiscoveredDevice | null;
  savedBleDevice: SavedBleDevice | null;
  bleConfig: BleConfig;
  bleServices: BleServiceSummary[];
  blePacketsReceived: number;
  bleLastPacketAt: string | null;
  bleLastRawPreview: string | null;
  refreshBleCapabilities: () => Promise<BleCapabilityInfo>;
  requestBlePermissions: () => Promise<boolean>;
  startBleScan: () => Promise<void>;
  stopBleScan: () => Promise<void>;
  connectBleDevice: (device: BleDiscoveredDevice) => Promise<void>;
  reconnectSavedBleDevice: () => Promise<boolean>;
  disconnectBleDevice: () => Promise<void>;
  forgetSavedBleDevice: () => Promise<void>;
  setBleConfig: (cfg: BleConfig) => Promise<void>;
  setBleAutoReconnect: (enabled: boolean) => Promise<void>;
  notificationHistory: LocalNotificationRecord[];
  refreshHistory: () => Promise<void>;
  clearHistory: () => Promise<void>;
  flushOffline: () => Promise<{ flushed: number; remaining: number }>;
  pendingCallContact: Contact | null;
  dismissPendingCall: () => void;
  setPendingCallContact: (c: Contact | null) => void;
  runEmergencySmsForContacts: (opts: {
    contacts: Contact[];
    message: string;
    reading?: Partial<Reading> | null;
    dispatchId?: string | null;
    allowComposerFallback: boolean;
  }) => Promise<DispatchResult[]>;
}

const VitalsMonitorContext = createContext<VitalsMonitorContextValue | null>(null);

export function VitalsMonitorProvider({ children }: { children: React.ReactNode }) {
  const { user } = useAuth();
  const router = useRouter();

  const [isOnline, setIsOnline] = useState(true);
  const [wsConnected, setWsConnected] = useState(false);
  const [offlineQueueCount, setOfflineQueueCount] = useState(0);
  const [notificationHistory, setNotificationHistory] = useState<LocalNotificationRecord[]>([]);
  const [pendingCallContact, setPendingCallContact] = useState<Contact | null>(null);

  const [bleCapabilities, setBleCapabilities] = useState<BleCapabilityInfo>({
    supported: false,
    mode: "unsupported",
    hardwarePresent: false,
    bluetoothEnabled: false,
    permissionsGranted: false,
  });
  const [bleState, setBleState] = useState<BleConnectionState>("idle");
  const [bleScanning, setBleScanning] = useState(false);
  const [bleError, setBleError] = useState<string | null>(null);
  const [bleDevices, setBleDevices] = useState<BleDiscoveredDevice[]>([]);
  const [connectedBleDevice, setConnectedBleDevice] = useState<BleDiscoveredDevice | null>(null);
  const [savedBleDevice, setSavedBleDevice] = useState<SavedBleDevice | null>(null);
  const [bleConfig, setBleConfigState] = useState<BleConfig>(DEFAULT_BLE_CONFIG);
  const [bleServices, setBleServices] = useState<BleServiceSummary[]>([]);
  const [blePacketsReceived, setBlePacketsReceived] = useState(0);
  const [bleLastPacketAt, setBleLastPacketAt] = useState<string | null>(null);
  const [bleLastRawPreview, setBleLastRawPreview] = useState<string | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const backoffRef = useRef(1000);
  const localCooldownRef = useRef<Record<string, number>>({});
  const smsDispatchTrackingRef = useRef<Record<string, { dispatchId?: string; contact: Contact }>>({});
  const userRef = useRef<User | null>(user);
  const bleClientRef = useRef<BleTransportClient | null>(null);
  const bleConfigRef = useRef<BleConfig>(DEFAULT_BLE_CONFIG);
  const savedBleRef = useRef<SavedBleDevice | null>(null);
  const wsConnectedRef = useRef(false);
  const manualDisconnectRef = useRef(false);
  const lastAutoReconnectAttemptRef = useRef(0);

  // Coalescing & session metric tracking for multi-characteristic BLE peripherals
  const bleSessionMetricsRef = useRef<{
    heart_rate?: number;
    temperature?: number;
    spo2?: number;
    battery_voltage?: number;
    firmware?: string;
    extras?: Record<string, any>;
    device?: BleDiscoveredDevice;
    rawPreview?: string;
  }>({});
  const bleFlushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastBackendSyncAtRef = useRef(0);
  const pendingBackendPayloadRef = useRef<BluetoothReadingPayload | null>(null);
  const syncInFlightRef = useRef(false);

  useEffect(() => {
    userRef.current = user;
  }, [user]);

  useEffect(() => {
    bleConfigRef.current = bleConfig;
  }, [bleConfig]);

  useEffect(() => {
    savedBleRef.current = savedBleDevice;
  }, [savedBleDevice]);

  useEffect(() => {
    wsConnectedRef.current = wsConnected;
  }, [wsConnected]);

  const userId = user?.user_id ?? null;

  const refreshBleCapabilities = useCallback(async () => {
    const caps = await getBleCapabilities();
    setBleCapabilities(caps);
    return caps;
  }, []);

  const refreshHistory = useCallback(async () => {
    if (!userId) {
      setNotificationHistory([]);
      return;
    }
    const items = await getNotificationHistory(userId);
    setNotificationHistory(items);
  }, [userId]);

  const clearHistory = useCallback(async () => {
    if (!userId) return;
    await clearNotificationHistory(userId);
    setNotificationHistory([]);
  }, [userId]);

  const flushOffline = useCallback(async () => {
    if (!userId) return { flushed: 0, remaining: 0 };
    const res = await flushOfflineQueue(userId);
    setOfflineQueueCount(res.remaining);
    if (res.flushed > 0) {
      queryClient.invalidateQueries({ queryKey: ["dispatch-log"] });
      queryClient.invalidateQueries({ queryKey: ["readings"] });
      queryClient.invalidateQueries({ queryKey: ["latest"] });
      queryClient.invalidateQueries({ queryKey: ["device"] });
    }
    return res;
  }, [userId]);

  const setBleConfig = useCallback(
    async (cfg: BleConfig) => {
      setBleConfigState(cfg);
      if (!userId) return;
      await storage.setItem(`${BLE_CONFIG_PREFIX}${userId}`, JSON.stringify(cfg));
    },
    [userId],
  );

  const persistSavedBleDevice = useCallback(
    async (saved: SavedBleDevice | null) => {
      setSavedBleDevice(saved);
      if (!userId) return;
      if (saved) {
        await storage.setItem(`${BLE_SAVED_DEVICE_PREFIX}${userId}`, JSON.stringify(saved));
      } else {
        await storage.removeItem(`${BLE_SAVED_DEVICE_PREFIX}${userId}`);
      }
    },
    [userId],
  );

  const setBleAutoReconnect = useCallback(
    async (enabled: boolean) => {
      const cur = savedBleRef.current;
      if (!cur) return;
      await persistSavedBleDevice({ ...cur, autoReconnect: enabled });
    },
    [persistSavedBleDevice],
  );

  const forgetSavedBleDevice = useCallback(async () => {
    manualDisconnectRef.current = true;
    await bleClientRef.current?.disconnect().catch(() => {});
    await persistSavedBleDevice(null);
    setBleServices([]);
    setBlePacketsReceived(0);
    setBleLastPacketAt(null);
    setBleLastRawPreview(null);
  }, [persistSavedBleDevice]);

  // Cache user & BLE prefs locally, and remove any legacy Wi-Fi ESP32 LAN URL
  useEffect(() => {
    if (!user) return;
    let active = true;
    storage.setItem(`${CACHED_USER_PREFIX}${user.user_id}`, JSON.stringify(user));
    storage.removeItem(`${LEGACY_ESP32_WIFI_PREFIX}${user.user_id}`).catch(() => {});

    storage.getItem<string | null>(`${BLE_CONFIG_PREFIX}${user.user_id}`, null).then((raw) => {
      if (!active || !raw) return;
      try {
        const parsed = JSON.parse(raw) as BleConfig;
        if (parsed && typeof parsed === "object") {
          setBleConfigState({
            preset: parsed.preset || DEFAULT_BLE_CONFIG.preset,
            serviceUuid: parsed.serviceUuid ?? DEFAULT_BLE_CONFIG.serviceUuid,
            characteristicUuid: parsed.characteristicUuid ?? DEFAULT_BLE_CONFIG.characteristicUuid,
          });
        }
      } catch {
        // ignore invalid stored config
      }
    });

    storage.getItem<string | null>(`${BLE_SAVED_DEVICE_PREFIX}${user.user_id}`, null).then((raw) => {
      if (!active) return;
      if (!raw) {
        setSavedBleDevice(null);
        return;
      }
      try {
        const parsed = JSON.parse(raw) as SavedBleDevice;
        if (parsed?.id) setSavedBleDevice(parsed);
      } catch {
        setSavedBleDevice(null);
      }
    });

    getOfflineQueue(user.user_id).then((q) => {
      if (active) setOfflineQueueCount(q.length);
    });
    getNotificationHistory(user.user_id).then((items) => {
      if (active) setNotificationHistory(items);
    });
    getBleCapabilities().then((caps) => {
      if (active) setBleCapabilities(caps);
    });

    return () => {
      active = false;
    };
  }, [user, refreshBleCapabilities]);

  const runEmergencySmsForContacts = useCallback(
    async (opts: {
      contacts: Contact[];
      message: string;
      reading?: Partial<Reading> | null;
      dispatchId?: string | null;
      allowComposerFallback: boolean;
    }): Promise<DispatchResult[]> => {
      const u = userRef.current;
      if (!u) return [];
      const smsTargets = opts.contacts.filter((c) => c.phone && c.notify_sms);
      if (smsTargets.length === 0) return [];

      const vitalsText = formatReadingsSummary(opts.reading);
      const bodyText = `VitalLink EMERGENCY for ${u.name} (${u.patient_id}). ${opts.message ? opts.message + ". " : ""}${vitalsText}.`;
      const results: DispatchResult[] = [];

      for (const c of smsTargets) {
        const res = await sendEmergencySmsToContact(c, bodyText, {
          allowComposerFallback: opts.allowComposerFallback,
        });
        results.push(res);
        if (res.ref && opts.dispatchId) {
          smsDispatchTrackingRef.current[res.ref] = { dispatchId: opts.dispatchId, contact: c };
        }
      }

      if (opts.dispatchId && results.length > 0) {
        try {
          await api(`/emergency/dispatch/${opts.dispatchId}/client-results`, {
            method: "POST",
            body: { results },
          });
          queryClient.invalidateQueries({ queryKey: ["dispatch-log"] });
        } catch {
          await enqueueOfflineItem(u.user_id, {
            kind: "client_results",
            id: `cr_${Date.now()}`,
            timestamp: new Date().toISOString(),
            dispatch_id: opts.dispatchId,
            results,
          });
          const q = await getOfflineQueue(u.user_id);
          setOfflineQueueCount(q.length);
        }
      }

      return results;
    },
    [],
  );

  const handleRealDeviceAlerts = useCallback(
    async (newAlerts: Alert[], reading?: Reading | null) => {
      const u = userRef.current;
      if (!u) return;
      const notified = await getNotifiedAlertIds(u.user_id);
      const cooldownMs = Math.max(10, u.alert_cooldown_seconds ?? 60) * 1000;

      for (const a of newAlerts) {
        if (a.source !== "device" || a.acknowledged || notified.includes(a.alert_id)) {
          continue;
        }
        const lastLocal = localCooldownRef.current[a.metric] || 0;
        if (Date.now() - lastLocal < cooldownMs) {
          continue;
        }
        localCooldownRef.current[a.metric] = Date.now();
        await fireLocalAlertNotification({
          userId: u.user_id,
          title: `VitalLink ${a.severity.toUpperCase()}: ${a.metric.replace("_", " ").toUpperCase()}`,
          body: `${a.message} (${formatReadingsSummary(reading)})`,
          severity: a.severity,
          metric: a.metric,
          alertId: a.alert_id,
          patientName: u.name,
          readingsSummary: formatReadingsSummary(reading),
          source: "device",
          timestamp: a.timestamp,
        });
        await markAlertIdNotified(u.user_id, a.alert_id);
      }
      await refreshHistory();
    },
    [refreshHistory],
  );

  const handleLocalOfflineThresholdCheck = useCallback(
    async (u: User, reading: Reading) => {
      const t = u.thresholds ?? DEFAULT_THRESHOLDS;
      const breaches = evaluateReadingLocally(reading, t);
      const critOrWarn = breaches.filter(
        (b) => b.severity === "critical" || (u.auto_notify_warnings && b.severity === "warning"),
      );
      if (critOrWarn.length === 0) return;

      const alertCooldownMs = Math.max(10, u.alert_cooldown_seconds ?? 60) * 1000;
      const freshBreaches = critOrWarn.filter((b) => {
        const lastTs = localCooldownRef.current[b.metric] || 0;
        return Date.now() - lastTs >= alertCooldownMs;
      });
      if (freshBreaches.length === 0) return;

      for (const b of freshBreaches) {
        localCooldownRef.current[b.metric] = Date.now();
      }
      const summaryMsg = freshBreaches.map((b) => b.message).join("; ");
      const ts = reading.timestamp;

      await fireLocalAlertNotification({
        userId: u.user_id,
        title: `VitalLink BLE ALERT: ${u.name}`,
        body: `${summaryMsg} (${formatReadingsSummary(reading)})`,
        severity: freshBreaches.some((b) => b.severity === "critical") ? "critical" : "warning",
        metric: freshBreaches.map((b) => b.metric).join(","),
        patientName: u.name,
        readingsSummary: formatReadingsSummary(reading),
        source: "local",
        timestamp: ts,
      });
      await refreshHistory();

      if (u.auto_notify) {
        const dispCooldownMs = Math.max(30, u.dispatch_cooldown_seconds ?? 180) * 1000;
        const lastDisp = localCooldownRef.current["ble_dispatch"] || 0;
        if (Date.now() - lastDisp >= dispCooldownMs) {
          localCooldownRef.current["ble_dispatch"] = Date.now();
          const cachedRaw = await storage.getItem<string | null>(`${CACHED_CONTACTS_PREFIX}${u.user_id}`, null);
          const cachedContacts: Contact[] = cachedRaw ? JSON.parse(cachedRaw) : [];
          let smsResults: DispatchResult[] = [];
          if (u.auto_sms_on_critical && cachedContacts.length > 0) {
            smsResults = await runEmergencySmsForContacts({
              contacts: cachedContacts,
              message: summaryMsg,
              reading,
              dispatchId: null,
              allowComposerFallback: false,
            });
          }
          await enqueueOfflineItem(u.user_id, {
            kind: "offline_incident",
            id: `off_${Date.now()}`,
            timestamp: ts,
            trigger: "auto",
            message: `BLE threshold breach: ${summaryMsg}`,
            reading,
            results: smsResults,
            redispatch_online_channels: true,
          });
          const q = await getOfflineQueue(u.user_id);
          setOfflineQueueCount(q.length);
        }
      }
    },
    [refreshHistory, runEmergencySmsForContacts],
  );

  const syncPayloadToBackendRef = useRef<
    ((u: User, payload: BluetoothReadingPayload, localReading: Reading) => Promise<void>) | null
  >(null);

  const syncPayloadToBackend = useCallback(
    async (u: User, payload: BluetoothReadingPayload, localReading: Reading) => {
      if (syncInFlightRef.current) {
        pendingBackendPayloadRef.current = payload;
        return;
      }
      const elapsed = Date.now() - lastBackendSyncAtRef.current;
      if (elapsed < 900) {
        pendingBackendPayloadRef.current = payload;
        return;
      }
      syncInFlightRef.current = true;
      lastBackendSyncAtRef.current = Date.now();

      try {
        const res = await api<BluetoothSyncResponse>("/readings/bluetooth", {
          method: "POST",
          body: payload,
          timeoutMs: 8000,
        });
        queryClient.setQueryData(["device"], res.device);
        queryClient.setQueryData<LatestResponse | undefined>(["latest"], (prev) => ({
          mode: "live",
          device: res.device,
          latest_device: res.reading,
          latest_demo: prev?.latest_demo ?? null,
        }));
        queryClient.invalidateQueries({ queryKey: ["readings"] });
        if (res.flags.length > 0) {
          queryClient.invalidateQueries({ queryKey: ["alerts"] });
          if (!wsConnectedRef.current) {
            await handleLocalOfflineThresholdCheck(u, res.reading);
          }
        }
      } catch {
        // Backend unreachable / offline: evaluate thresholds locally and queue reading for backfill
        await handleLocalOfflineThresholdCheck(u, localReading);
        await enqueueOfflineItem(u.user_id, {
          kind: "ble_reading",
          id: `ble_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          timestamp: localReading.timestamp,
          payload: { ...payload, recorded_at: localReading.timestamp },
        });
        const q = await getOfflineQueue(u.user_id);
        setOfflineQueueCount(q.length);
      } finally {
        syncInFlightRef.current = false;
        const queued = pendingBackendPayloadRef.current;
        if (queued) {
          pendingBackendPayloadRef.current = null;
          const uNow = userRef.current;
          if (uNow) {
            setTimeout(() => {
              const rNow: Reading = {
                reading_id: `ble_q_${Date.now()}`,
                user_id: uNow.user_id,
                source: "device",
                timestamp: queued.recorded_at || new Date().toISOString(),
                heart_rate: queued.heart_rate ?? null,
                temperature: queued.temperature ?? null,
                spo2: queued.spo2 ?? null,
                battery_voltage: queued.battery_voltage ?? null,
                extras: queued.extras,
                flags: [],
                transport: "bluetooth",
                ble_device_name: queued.ble_device_name ?? null,
                ble_device_id: queued.ble_device_id ?? null,
              };
              syncPayloadToBackendRef.current?.(uNow, queued, rNow);
            }, 950);
          }
        }
      }
    },
    [handleLocalOfflineThresholdCheck],
  );

  useEffect(() => {
    syncPayloadToBackendRef.current = syncPayloadToBackend;
  }, [syncPayloadToBackend]);

  const flushBlePacketBuffer = useCallback(() => {
    bleFlushTimerRef.current = null;
    const u = userRef.current;
    const snap = bleSessionMetricsRef.current;
    if (!u || !snap.device) return;
    if (
      snap.heart_rate === undefined &&
      snap.temperature === undefined &&
      snap.spo2 === undefined &&
      snap.battery_voltage === undefined &&
      !snap.extras
    ) {
      return;
    }

    const ts = new Date().toISOString();
    const breaches = evaluateReadingLocally(
      {
        heart_rate: snap.heart_rate,
        temperature: snap.temperature,
        spo2: snap.spo2,
        battery_voltage: snap.battery_voltage,
      },
      u.thresholds ?? DEFAULT_THRESHOLDS,
    );

    const localReading: Reading = {
      reading_id: `ble_${Date.now()}`,
      user_id: u.user_id,
      source: "device",
      timestamp: ts,
      heart_rate: snap.heart_rate ?? null,
      temperature: snap.temperature ?? null,
      spo2: snap.spo2 ?? null,
      battery_voltage: snap.battery_voltage ?? null,
      extras: snap.extras ?? {},
      flags: breaches.map((b) => b.metric),
      transport: "bluetooth",
      ble_device_name: snap.device.name,
      ble_device_id: snap.device.id,
    };

    // Update UI immediately over Bluetooth without waiting on network
    queryClient.setQueryData<LatestResponse | undefined>(["latest"], (prev) => ({
      mode: "live",
      device: {
        ...(prev?.device ?? {
          device_key: "",
          ingest_path: "/api/ingest",
          bluetooth_sync_path: "/api/readings/bluetooth",
          online_window_seconds: 30,
          firmware: snap.firmware || "esp32-ble",
          last_battery_voltage: localReading.battery_voltage ?? null,
          last_seen: ts,
          connected: true,
        }),
        connected: true,
        transport: "bluetooth",
        ble_device_name: snap.device!.name,
        ble_device_id: snap.device!.id,
        firmware: snap.firmware || prev?.device?.firmware || "esp32-ble",
        last_seen: ts,
        last_battery_voltage: localReading.battery_voltage ?? prev?.device?.last_battery_voltage ?? null,
      },
      latest_device: localReading,
      latest_demo: prev?.latest_demo ?? null,
    }));
    queryClient.setQueryData<Reading[] | undefined>(["readings", "1h", "device", false], (prev) => {
      const rest = (prev ?? []).filter((r) => r.reading_id !== localReading.reading_id);
      return [localReading, ...rest].slice(0, 300);
    });

    const payload: BluetoothReadingPayload = {
      heart_rate: snap.heart_rate,
      temperature: snap.temperature,
      spo2: snap.spo2,
      battery_voltage: snap.battery_voltage,
      firmware: snap.firmware || "esp32-ble",
      extras: snap.extras,
      ble_device_name: snap.device.name,
      ble_device_id: snap.device.id,
      rssi: snap.device.rssi ?? undefined,
      recorded_at: ts,
    };

    syncPayloadToBackend(u, payload, localReading);
  }, [syncPayloadToBackend]);

  // Initialize singleton BLE transport client
  useEffect(() => {
    const client = new BleTransportClient({
      onStateChange: (state, err) => {
        setBleState(state);
        setBleError(err ?? null);
        if (state === "disconnected" || state === "error") {
          bleSessionMetricsRef.current = {};
          if (bleFlushTimerRef.current) {
            clearTimeout(bleFlushTimerRef.current);
            bleFlushTimerRef.current = null;
          }
        }
      },
      onScanStateChange: (scanning, err) => {
        setBleScanning(scanning);
        if (err) setBleError(err);
      },
      onDevicesChange: (devices) => {
        setBleDevices(devices);
      },
      onConnectedDeviceChange: (device) => {
        setConnectedBleDevice(device);
        if (device && userRef.current) {
          const prevAuto = savedBleRef.current?.autoReconnect ?? true;
          persistSavedBleDevice({ id: device.id, name: device.name, autoReconnect: prevAuto });
        }
      },
      onServicesDiscovered: (services) => {
        setBleServices(services);
      },
      onTelemetry: (telemetry: ParsedBleTelemetry, meta) => {
        const cur = bleSessionMetricsRef.current;
        const mergedExtras =
          telemetry.extras || cur.extras ? { ...(cur.extras ?? {}), ...(telemetry.extras ?? {}) } : undefined;
        bleSessionMetricsRef.current = {
          ...cur,
          ...(telemetry.heart_rate !== undefined ? { heart_rate: telemetry.heart_rate } : {}),
          ...(telemetry.temperature !== undefined ? { temperature: telemetry.temperature } : {}),
          ...(telemetry.spo2 !== undefined ? { spo2: telemetry.spo2 } : {}),
          ...(telemetry.battery_voltage !== undefined ? { battery_voltage: telemetry.battery_voltage } : {}),
          ...(telemetry.firmware ? { firmware: telemetry.firmware } : {}),
          ...(mergedExtras ? { extras: mergedExtras } : {}),
          device: meta.device,
          rawPreview: telemetry.rawPreview,
        };
        setBlePacketsReceived((n) => n + 1);
        setBleLastPacketAt(new Date().toISOString());
        setBleLastRawPreview(telemetry.rawPreview);

        if (!bleFlushTimerRef.current) {
          bleFlushTimerRef.current = setTimeout(flushBlePacketBuffer, 250);
        }
      },
    });
    bleClientRef.current = client;

    return () => {
      if (bleFlushTimerRef.current) {
        clearTimeout(bleFlushTimerRef.current);
        bleFlushTimerRef.current = null;
      }
      client.destroy();
      bleClientRef.current = null;
    };
  }, [flushBlePacketBuffer, persistSavedBleDevice]);

  // BLE user actions
  const requestBlePermissions = useCallback(async () => {
    const ok = await requestAndroidBlePermissions();
    await refreshBleCapabilities();
    return ok;
  }, [refreshBleCapabilities]);

  const startBleScan = useCallback(async () => {
    manualDisconnectRef.current = false;
    setBleError(null);
    await refreshBleCapabilities();
    await bleClientRef.current?.startScan(bleConfigRef.current);
  }, [refreshBleCapabilities]);

  const stopBleScan = useCallback(async () => {
    await bleClientRef.current?.stopScan();
  }, []);

  const connectBleDevice = useCallback(async (device: BleDiscoveredDevice) => {
    manualDisconnectRef.current = false;
    setBleError(null);
    await bleClientRef.current?.connect(device, bleConfigRef.current);
  }, []);

  const reconnectSavedBleDevice = useCallback(async (): Promise<boolean> => {
    const saved = savedBleRef.current;
    if (!saved || !bleClientRef.current) return false;
    manualDisconnectRef.current = false;
    setBleError(null);
    if (Platform.OS === "web") {
      return bleClientRef.current.reconnectSavedWebDevice(saved.id, bleConfigRef.current);
    }
    try {
      await bleClientRef.current.connect({ id: saved.id, name: saved.name }, bleConfigRef.current);
      return true;
    } catch {
      return false;
    }
  }, []);

  const disconnectBleDevice = useCallback(async () => {
    manualDisconnectRef.current = true;
    await bleClientRef.current?.disconnect();
  }, []);

  // Silent auto-reconnect for saved BLE wristband when app opens / becomes active
  useEffect(() => {
    if (!user || !savedBleDevice?.autoReconnect || manualDisconnectRef.current) return;
    if (bleState === "connected" || bleState === "connecting" || bleState === "discovering" || bleState === "scanning") {
      return;
    }
    const nowMs = Date.now();
    if (nowMs - lastAutoReconnectAttemptRef.current < 20000) return;
    lastAutoReconnectAttemptRef.current = nowMs;

    getBleCapabilities().then((caps) => {
      if (!caps.supported || !caps.bluetoothEnabled || !caps.permissionsGranted) return;
      reconnectSavedBleDevice().catch(() => {});
    });
  }, [user, savedBleDevice, bleState, reconnectSavedBleDevice]);

  // Initialize notifications, FCM token registration, and SMS delivery receipt listener
  useEffect(() => {
    if (!user) return;
    let mounted = true;

    (async () => {
      await initializeNotifications(user.user_id);
      if (Platform.OS !== "web") {
        await registerCurrentDevicePushToken({ role: "patient" });
      }
      const contacts = await api<Contact[]>("/contacts").catch(() => null);
      if (contacts && mounted) {
        await storage.setItem(`${CACHED_CONTACTS_PREFIX}${user.user_id}`, JSON.stringify(contacts));
      }
    })();

    const smsSub = subscribeSmsDelivery(async (ev) => {
      const tracked = smsDispatchTrackingRef.current[ev.trackingId];
      if (!tracked || !userRef.current) return;
      const status = ev.status === "delivered" ? "delivered" : "failed";
      const result: DispatchResult = {
        channel: "sms",
        contact_id: tracked.contact.contact_id,
        name: tracked.contact.name,
        to: ev.phoneNumber,
        status,
        ref: ev.trackingId,
        detail: status === "delivered" ? ev.detail : undefined,
        error: status === "failed" ? ev.detail : undefined,
        timestamp: new Date().toISOString(),
      };
      if (tracked.dispatchId) {
        await api(`/emergency/dispatch/${tracked.dispatchId}/client-results`, {
          method: "POST",
          body: { results: [result] },
        }).catch(() => {});
        queryClient.invalidateQueries({ queryKey: ["dispatch-log"] });
      }
    });

    let notifRespSub: { remove: () => void } | null = null;
    let notifRecvSub: { remove: () => void } | null = null;
    if (Platform.OS !== "web") {
      notifRecvSub = Notifications.addNotificationReceivedListener(async (notif) => {
        const u = userRef.current;
        if (!u) return;
        const d: any = notif.request.content.data || {};
        if (d.type === "emergency_alert") {
          await fireLocalAlertNotification({
            userId: u.user_id,
            title: notif.request.content.title || `VitalLink EMERGENCY: ${u.name}`,
            body: notif.request.content.body || d.message || "Emergency alert received",
            severity: "critical",
            metric: d.emergency_type,
            dispatchId: d.dispatch_id,
            patientName: d.patient_name || u.name,
            source: "push",
            timestamp: d.timestamp,
          });
          await refreshHistory();
          queryClient.invalidateQueries({ queryKey: ["dispatch-log"] });
        }
      });

      notifRespSub = Notifications.addNotificationResponseReceivedListener(async (resp) => {
        const u = userRef.current;
        const d: any = resp.notification.request.content.data || {};
        if (resp.actionIdentifier === "ACK_ALERT" && d.alert_id) {
          await api(`/alerts/${d.alert_id}/ack`, { method: "POST" }).catch(() => {});
          if (u) await acknowledgeLocalNotification(u.user_id, String(d.alert_id));
          queryClient.invalidateQueries({ queryKey: ["alerts"] });
          await refreshHistory();
        } else if (resp.actionIdentifier === "CALL_EMERGENCY") {
          const cachedRaw = u ? await storage.getItem<string | null>(`${CACHED_CONTACTS_PREFIX}${u.user_id}`, null) : null;
          const contacts: Contact[] = cachedRaw ? JSON.parse(cachedRaw) : [];
          const primary = contacts.find((c) => c.phone && c.notify_call) || contacts.find((c) => c.phone);
          if (primary) setPendingCallContact(primary);
          router.push("/(tabs)/emergency");
        }
      });
    }

    return () => {
      mounted = false;
      smsSub.remove();
      notifRespSub?.remove();
      notifRecvSub?.remove();
    };
  }, [user, refreshHistory, router]);

  // Network monitoring & automatic offline queue flush on reconnect
  useEffect(() => {
    const unsub = NetInfo.addEventListener((state) => {
      const online = Boolean(state.isConnected && state.isInternetReachable !== false);
      setIsOnline(online);
      if (online && userRef.current) {
        flushOffline();
      }
    });
    return () => unsub();
  }, [flushOffline]);

  // Real-time WebSocket stream with exponential backoff reconnect
  useEffect(() => {
    if (!user) {
      return;
    }
    let stopped = false;

    const connectWs = async () => {
      if (stopped) return;
      const token = await storage.secureGet<string | null>(TOKEN_KEY, null);
      if (!token || stopped) return;

      try {
        const ws = new WebSocket(`${resolveWsBaseUrl()}/api/ws/vitals?token=${encodeURIComponent(token)}`);
        wsRef.current = ws;

        ws.onopen = () => {
          if (stopped) {
            ws.close();
            return;
          }
          backoffRef.current = 1000;
          setWsConnected(true);
          flushOffline();
        };

        ws.onmessage = async (event) => {
          try {
            const payload = JSON.parse(String(event.data || "{}"));
            if (payload.type === "reading" || payload.type === "connected") {
              if (payload.device) {
                queryClient.setQueryData(["device"], payload.device as DeviceStatus);
              }
              if (payload.reading) {
                const reading = payload.reading as Reading;
                queryClient.setQueryData<LatestResponse | undefined>(["latest"], (prev) => ({
                  mode: "live",
                  device: (payload.device as DeviceStatus) || prev?.device,
                  latest_device: reading,
                  latest_demo: prev?.latest_demo ?? null,
                }));
                queryClient.invalidateQueries({ queryKey: ["readings"] });
              }
              if (Array.isArray(payload.alerts) && payload.alerts.length > 0) {
                queryClient.invalidateQueries({ queryKey: ["alerts"] });
                await handleRealDeviceAlerts(payload.alerts as Alert[], payload.reading);
              }
            } else if (payload.type === "dispatch" && payload.dispatch) {
              queryClient.invalidateQueries({ queryKey: ["dispatch-log"] });
              const d = payload.dispatch as Dispatch;
              const u = userRef.current;
              if (d.trigger === "auto" && u?.auto_sms_on_critical) {
                const pendingSms = (d.results || []).filter(
                  (r) => r.channel === "sms" && r.status === "pending_device",
                );
                if (pendingSms.length > 0) {
                  const cachedRaw = await storage.getItem<string | null>(`${CACHED_CONTACTS_PREFIX}${u.user_id}`, null);
                  const cachedContacts: Contact[] = cachedRaw ? JSON.parse(cachedRaw) : [];
                  const targets = cachedContacts.filter((c) =>
                    pendingSms.some((p) => p.contact_id === c.contact_id || p.to === c.phone),
                  );
                  if (targets.length > 0) {
                    await runEmergencySmsForContacts({
                      contacts: targets,
                      message: d.message,
                      reading: d.readings_snapshot,
                      dispatchId: d.dispatch_id,
                      allowComposerFallback: false,
                    });
                  }
                }
              }
            }
          } catch {
            // ignore malformed frame
          }
        };

        ws.onerror = () => {
          setWsConnected(false);
        };

        ws.onclose = () => {
          setWsConnected(false);
          if (!stopped) {
            const delay = backoffRef.current;
            backoffRef.current = Math.min(delay * 2, 30000);
            reconnectTimerRef.current = setTimeout(connectWs, delay);
          }
        };
      } catch {
        setWsConnected(false);
        if (!stopped) {
          const delay = backoffRef.current;
          backoffRef.current = Math.min(delay * 2, 30000);
          reconnectTimerRef.current = setTimeout(connectWs, delay);
        }
      }
    };

    connectWs();

    const appSub = AppState.addEventListener("change", (state) => {
      if (state === "active") {
        refreshBleCapabilities();
        if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) {
          backoffRef.current = 1000;
          connectWs();
        }
      }
    });

    return () => {
      stopped = true;
      appSub.remove();
      if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
    };
  }, [user, flushOffline, handleRealDeviceAlerts, refreshBleCapabilities, runEmergencySmsForContacts]);

  return (
    <VitalsMonitorContext.Provider
      value={{
        isOnline,
        wsConnected: Boolean(user) && wsConnected,
        offlineQueueCount,
        bleCapabilities,
        bleState,
        bleScanning,
        bleError,
        bleDevices,
        connectedBleDevice,
        savedBleDevice,
        bleConfig,
        bleServices,
        blePacketsReceived,
        bleLastPacketAt,
        bleLastRawPreview,
        refreshBleCapabilities,
        requestBlePermissions,
        startBleScan,
        stopBleScan,
        connectBleDevice,
        reconnectSavedBleDevice,
        disconnectBleDevice,
        forgetSavedBleDevice,
        setBleConfig,
        setBleAutoReconnect,
        notificationHistory: user ? notificationHistory : [],
        refreshHistory,
        clearHistory,
        flushOffline,
        pendingCallContact,
        dismissPendingCall: () => setPendingCallContact(null),
        setPendingCallContact,
        runEmergencySmsForContacts,
      }}
    >
      {children}
    </VitalsMonitorContext.Provider>
  );
}

export function useVitalsMonitor() {
  const ctx = useContext(VitalsMonitorContext);
  if (!ctx) {
    throw new Error("useVitalsMonitor must be used inside VitalsMonitorProvider");
  }
  return ctx;
}
