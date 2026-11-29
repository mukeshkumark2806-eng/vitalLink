import { storage } from "@/src/utils/storage";

export const TOKEN_KEY = "vitallink_auth_token";
export const SERVER_URL_KEY = "vitallink_server_url_override";
let runtimeServerUrlOverride: string | null = null;

export async function initServerUrlOverride(): Promise<string | null> {
  const saved = await storage.getItem<string | null>(SERVER_URL_KEY, null);
  runtimeServerUrlOverride = saved && saved.trim() ? saved.trim().replace(/\/+$/, "") : null;
  return runtimeServerUrlOverride;
}

export function getServerUrlOverride(): string {
  return runtimeServerUrlOverride ?? "";
}

export async function setServerUrlOverride(url: string): Promise<string> {
  const clean = url.trim().replace(/\/+$/, "");
  runtimeServerUrlOverride = clean || null;
  if (clean) {
    await storage.setItem(SERVER_URL_KEY, clean);
  } else {
    await storage.removeItem(SERVER_URL_KEY);
  }
  return resolveBaseUrl();
}

export function resolveBaseUrl(): string {
  if (typeof window !== "undefined" && (window as any).__VITALLINK_BACKEND_URL__) {
    return String((window as any).__VITALLINK_BACKEND_URL__).replace(/\/+$/, "");
  }
  if (runtimeServerUrlOverride) {
    return runtimeServerUrlOverride;
  }
  const envUrl = process.env.EXPO_PUBLIC_BACKEND_URL;
  if (envUrl && envUrl.trim()) {
    return envUrl.trim().replace(/\/+$/, "");
  }
  return "http://127.0.0.1:8001";
}

export const API_BASE = `${resolveBaseUrl()}/api`;

export function resolveWsBaseUrl(): string {
  const base = resolveBaseUrl();
  if (base.startsWith("https://")) return "wss://" + base.slice(8);
  if (base.startsWith("http://")) return "ws://" + base.slice(7);
  return base;
}

export interface Thresholds {
  hr_min: number;
  hr_max: number;
  temp_min: number;
  temp_max: number;
  spo2_min: number;
  battery_min_v: number;
}

export const DEFAULT_THRESHOLDS: Thresholds = {
  hr_min: 50,
  hr_max: 120,
  temp_min: 35.5,
  temp_max: 38.0,
  spo2_min: 92,
  battery_min_v: 3.4,
};

export interface User {
  user_id: string;
  email: string;
  name: string;
  picture?: string | null;
  patient_id: string;
  date_of_birth?: string | null;
  blood_type?: string | null;
  conditions?: string | null;
  medications?: string | null;
  allergies?: string | null;
  phone?: string | null;
  thresholds: Thresholds;
  demo_mode: boolean;
  auto_notify: boolean;
  auto_notify_warnings?: boolean;
  auto_sms_on_critical?: boolean;
  alert_cooldown_seconds?: number;
  dispatch_cooldown_seconds?: number;
}

export interface DeviceStatus {
  connected: boolean;
  last_seen: string | null;
  firmware: string | null;
  last_battery_voltage: number | null;
  device_key: string;
  ingest_path: string;
  bluetooth_sync_path?: string;
  transport?: "bluetooth" | "api" | string;
  ble_device_name?: string | null;
  ble_device_id?: string | null;
  online_window_seconds: number;
}

export interface Reading {
  reading_id: string;
  user_id: string;
  source: "device" | "demo";
  timestamp: string;
  heart_rate?: number | null;
  temperature?: number | null;
  battery_voltage?: number | null;
  spo2?: number | null;
  extras?: Record<string, any>;
  flags: string[];
  transport?: string;
  ble_device_name?: string | null;
  ble_device_id?: string | null;
}

export interface BluetoothReadingPayload {
  heart_rate?: number | null;
  temperature?: number | null;
  battery_voltage?: number | null;
  spo2?: number | null;
  extras?: Record<string, any>;
  firmware?: string | null;
  ble_device_name?: string | null;
  ble_device_id?: string | null;
  rssi?: number | null;
  recorded_at?: string | null;
}

export interface BluetoothSyncResponse {
  ok: boolean;
  reading: Reading;
  reading_id: string;
  flags: string[];
  timestamp: string;
  device: DeviceStatus;
}

export interface Alert {
  alert_id: string;
  user_id: string;
  source: "device" | "demo";
  timestamp: string;
  reading_id: string;
  acknowledged: boolean;
  metric: string;
  severity: "critical" | "warning" | "info";
  message: string;
}

export interface Contact {
  contact_id: string;
  user_id: string;
  created_at: string;
  kind: "person" | "hospital";
  name: string;
  relation?: string | null;
  phone?: string | null;
  email?: string | null;
  notify_sms: boolean;
  notify_call: boolean;
  notify_email: boolean;
  notify_push?: boolean;
  push_devices_count?: number;
}

export type DispatchStatus =
  | "sent"
  | "delivered"
  | "call_initiated"
  | "pending_device"
  | "composer_opened"
  | "dialer_opened"
  | "queued_offline"
  | "failed";

export interface DispatchResult {
  channel: string;
  contact_id?: string | null;
  to: string;
  name: string;
  status: DispatchStatus | string;
  ref?: string;
  detail?: string;
  error?: string;
  timestamp?: string;
}

export interface Dispatch {
  dispatch_id: string;
  user_id: string;
  timestamp: string;
  synced_at?: string;
  trigger: "manual" | "auto";
  emergency_type?: string;
  message: string;
  vitals_source: string;
  device_connected: boolean;
  readings_snapshot?: Reading | null;
  results: DispatchResult[];
  sent: number;
  pending?: number;
  failed: number;
}

export interface NotificationSettings {
  smtp_configured: boolean;
  smtp_host: string;
  smtp_port: number;
  smtp_username: string;
  smtp_from_email: string;
  has_smtp_password: boolean;
  fcm_configured: boolean;
  fcm_project_id: string;
  fcm_client_email: string;
  fcm_error: string;
  has_fcm_service_account: boolean;
  notify_patient_push: boolean;
}

export interface PushDevice {
  token_id: string;
  user_id: string;
  token_preview: string;
  platform: "android" | "ios" | "web";
  device_name: string;
  role: "patient" | "contact";
  contact_id?: string | null;
  active: boolean;
  created_at: string;
  updated_at: string;
}

export interface PairingCode {
  code: string;
  user_id: string;
  contact_id: string;
  contact_name: string;
  patient_name: string;
  patient_id: string;
  expires_at: string;
}

export interface LatestResponse {
  mode: "live" | "demo" | "offline";
  device: DeviceStatus;
  latest_device: Reading | null;
  latest_demo: Reading | null;
}

export interface ApiRequestOptions {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
  token?: string | null;
  timeoutMs?: number;
}

function parseErrorMessage(payload: any, status: number): string {
  if (!payload) return `Request failed (${status})`;
  if (typeof payload === "string") return payload;
  if (typeof payload.detail === "string") return payload.detail;
  if (Array.isArray(payload.detail)) {
    return payload.detail
      .map((d: any) => d?.msg || JSON.stringify(d))
      .join("; ");
  }
  return `Request failed (${status})`;
}

export async function api<T = unknown>(
  path: string,
  options: ApiRequestOptions = {},
): Promise<T> {
  const token =
    options.token !== undefined
      ? options.token
      : await storage.secureGet<string | null>(TOKEN_KEY, null);

  const headers: Record<string, string> = {
    ...(options.headers ?? {}),
  };

  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  let body: BodyInit | undefined;
  if (options.body !== undefined) {
    if (typeof options.body === "string") {
      body = options.body;
    } else {
      headers["Content-Type"] = headers["Content-Type"] || "application/json";
      body = JSON.stringify(options.body);
    }
  }

  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timeoutMs = options.timeoutMs ?? 15000;
  let timedOut = false;
  const timer = controller
    ? setTimeout(() => {
        timedOut = true;
        try {
          controller.abort(new Error(`Request timed out after ${Math.round(timeoutMs / 1000)}s`));
        } catch {
          controller.abort();
        }
      }, timeoutMs)
    : null;

  let res: Response;
  let text = "";
  try {
    res = await fetch(`${resolveBaseUrl()}/api${path}`, {
      method: options.method ?? "GET",
      headers,
      body,
      signal: controller?.signal,
    });
    text = await res.text();
  } catch (err: any) {
    const msg = String(err?.message || err || "");
    if (timedOut || err?.name === "AbortError" || msg.toLowerCase().includes("aborted")) {
      throw new Error(`Request timed out (${path}) — unable to reach VitalLink backend`);
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
  let parsed: any = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }

  if (!res.ok) {
    throw new Error(parseErrorMessage(parsed, res.status));
  }

  return parsed as T;
}
