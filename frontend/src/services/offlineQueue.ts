import { api, type BluetoothReadingPayload, type DispatchResult, type Reading } from "@/src/api";
import { storage } from "@/src/utils/storage";

const QUEUE_KEY_PREFIX = "vitallink_offline_queue_";
const MAX_QUEUE_ITEMS = 200;

export type OfflineQueueItem =
  | {
      kind: "offline_incident";
      id: string;
      timestamp: string;
      trigger: "manual" | "auto";
      message: string;
      reading?: Partial<Reading> | null;
      results: DispatchResult[];
      redispatch_online_channels: boolean;
    }
  | {
      kind: "client_results";
      id: string;
      timestamp: string;
      dispatch_id: string;
      results: DispatchResult[];
    }
  | {
      kind: "ble_reading";
      id: string;
      timestamp: string;
      payload: BluetoothReadingPayload;
    };

function queueKey(userId: string): string {
  return `${QUEUE_KEY_PREFIX}${userId}`;
}

export async function getOfflineQueue(userId: string): Promise<OfflineQueueItem[]> {
  const raw = await storage.getItem<string | null>(queueKey(userId), null);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function saveOfflineQueue(userId: string, items: OfflineQueueItem[]): Promise<void> {
  if (items.length === 0) {
    await storage.removeItem(queueKey(userId));
  } else {
    await storage.setItem(queueKey(userId), JSON.stringify(items));
  }
}

export async function enqueueOfflineItem(userId: string, item: OfflineQueueItem): Promise<OfflineQueueItem[]> {
  const cur = await getOfflineQueue(userId);
  const combined = [...cur, item];
  if (combined.length > MAX_QUEUE_ITEMS) {
    const critical = combined.filter((x) => x.kind !== "ble_reading");
    const readings = combined.filter((x) => x.kind === "ble_reading");
    const keepReadings = readings.slice(-Math.max(0, MAX_QUEUE_ITEMS - critical.length));
    const trimmed = [...critical.slice(-50), ...keepReadings];
    await saveOfflineQueue(userId, trimmed);
    return trimmed;
  }
  await saveOfflineQueue(userId, combined);
  return combined;
}

export async function flushOfflineQueue(userId: string): Promise<{
  flushed: number;
  remaining: number;
}> {
  const items = await getOfflineQueue(userId);
  if (items.length === 0) return { flushed: 0, remaining: 0 };

  const bleItems = items.filter((x): x is Extract<OfflineQueueItem, { kind: "ble_reading" }> => x.kind === "ble_reading");
  const otherItems = items.filter((x) => x.kind !== "ble_reading");

  const remaining: OfflineQueueItem[] = [];
  let flushed = 0;

  if (bleItems.length > 0) {
    try {
      await api("/readings/bluetooth/batch", {
        method: "POST",
        body: {
          readings: bleItems.map((b) => ({
            ...b.payload,
            recorded_at: b.payload.recorded_at || b.timestamp,
          })),
        },
        timeoutMs: 15000,
      });
      flushed += bleItems.length;
    } catch (e: any) {
      const msg = String(e?.message || "");
      if (!msg.includes("422")) {
        remaining.push(...bleItems);
      }
    }
  }

  for (let i = 0; i < otherItems.length; i++) {
    const item = otherItems[i];
    try {
      if (item.kind === "offline_incident") {
        await api("/emergency/sync-offline", {
          method: "POST",
          body: {
            timestamp: item.timestamp,
            trigger: item.trigger,
            message: item.message,
            reading: item.reading ?? null,
            results: item.results.map((r) => ({
              channel:
                r.channel === "sms" || r.channel === "call" || r.channel === "email"
                  ? r.channel
                  : "local_notification",
              contact_id: r.contact_id ?? null,
              name: r.name,
              to: r.to || "",
              status:
                r.status === "sent" ||
                r.status === "delivered" ||
                r.status === "call_initiated" ||
                r.status === "composer_opened" ||
                r.status === "dialer_opened" ||
                r.status === "failed"
                  ? r.status
                  : "failed",
              ref: r.ref,
              detail: r.detail,
              error: r.error,
              timestamp: r.timestamp,
            })),
            redispatch_online_channels: item.redispatch_online_channels,
          },
          timeoutMs: 12000,
        });
      } else if (item.kind === "client_results") {
        await api(`/emergency/dispatch/${item.dispatch_id}/client-results`, {
          method: "POST",
          body: { results: item.results },
          timeoutMs: 12000,
        });
      }
      flushed += 1;
    } catch (e: any) {
      const msg = String(e?.message || "");
      // Drop permanently invalid 404 items so queue doesn't wedge; keep network/5xx errors for retry
      if (msg.includes("404") || msg.includes("not found")) {
        continue;
      }
      remaining.push(item, ...otherItems.slice(i + 1));
      break;
    }
  }

  await saveOfflineQueue(userId, remaining);
  return { flushed, remaining: remaining.length };
}
