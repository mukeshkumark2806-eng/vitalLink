import type { Reading, Thresholds } from "./api";

export type Level = "normal" | "high" | "low" | "none";

export interface EvaluatedThresholdBreach {
  metric: "heart_rate" | "temperature" | "spo2" | "battery";
  severity: "critical" | "warning" | "info";
  message: string;
}

export function fmt(val: number | null | undefined, decimals = 0): string {
  if (val == null || !Number.isFinite(val)) return "—";
  return val.toFixed(decimals);
}

export function fmtTime(isoStr: string): string {
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

export function fmtDateTime(isoStr: string): string {
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function ago(isoStr: string | null | undefined): string {
  if (!isoStr) return "Never";
  const ts = new Date(isoStr).getTime();
  if (Number.isNaN(ts)) return "—";
  const secs = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (secs < 5) return "Just now";
  if (secs < 60) return `${secs}s ago`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  return `${days}d ago`;
}

export function batteryPct(voltage: number | null | undefined): number | null {
  if (voltage == null || !Number.isFinite(voltage)) return null;
  const pct = ((voltage - 3.2) / (4.2 - 3.2)) * 100;
  return Math.max(0, Math.min(100, Math.round(pct)));
}

export function hrLevel(hr: number | null | undefined, t: Thresholds): Level {
  if (hr == null || !Number.isFinite(hr)) return "none";
  if (hr > t.hr_max) return "high";
  if (hr > 0 && hr < t.hr_min) return "low";
  return "normal";
}

export function tempLevel(tp: number | null | undefined, t: Thresholds): Level {
  if (tp == null || !Number.isFinite(tp)) return "none";
  if (tp > t.temp_max) return "high";
  if (tp < t.temp_min) return "low";
  return "normal";
}

export function spo2Level(sp: number | null | undefined, t: Thresholds): Level {
  if (sp == null || !Number.isFinite(sp)) return "none";
  if (sp < (t.spo2_min ?? 92)) return "low";
  return "normal";
}

export function evaluateReadingLocally(
  r: Partial<Pick<Reading, "heart_rate" | "temperature" | "spo2" | "battery_voltage">>,
  t: Thresholds,
): EvaluatedThresholdBreach[] {
  const out: EvaluatedThresholdBreach[] = [];
  const hr = r.heart_rate;
  const tp = r.temperature;
  const sp = r.spo2;
  const bv = r.battery_voltage;

  if (hr != null && Number.isFinite(hr)) {
    if (hr > t.hr_max) {
      out.push({ metric: "heart_rate", severity: "critical", message: `Heart rate ${hr.toFixed(0)} bpm above ${t.hr_max.toFixed(0)} bpm` });
    } else if (hr > 0 && hr < t.hr_min) {
      out.push({ metric: "heart_rate", severity: "critical", message: `Heart rate ${hr.toFixed(0)} bpm below ${t.hr_min.toFixed(0)} bpm` });
    }
  }
  if (tp != null && Number.isFinite(tp)) {
    if (tp > t.temp_max) {
      out.push({
        metric: "temperature",
        severity: tp >= t.temp_max + 1.5 ? "critical" : "warning",
        message: `Body temperature ${tp.toFixed(1)}C above ${t.temp_max.toFixed(1)}C`,
      });
    } else if (tp < t.temp_min) {
      out.push({
        metric: "temperature",
        severity: tp <= t.temp_min - 1.0 ? "critical" : "warning",
        message: `Body temperature ${tp.toFixed(1)}C below ${t.temp_min.toFixed(1)}C`,
      });
    }
  }
  if (sp != null && Number.isFinite(sp) && sp < (t.spo2_min ?? 92)) {
    out.push({ metric: "spo2", severity: "critical", message: `SpO2 ${sp.toFixed(0)}% below ${(t.spo2_min ?? 92).toFixed(0)}%` });
  }
  if (bv != null && Number.isFinite(bv) && bv < t.battery_min_v) {
    out.push({ metric: "battery", severity: "info", message: `Wristband battery low (${bv.toFixed(2)} V)` });
  }
  return out;
}

export function formatReadingsSummary(
  r?: Partial<Pick<Reading, "heart_rate" | "temperature" | "spo2" | "battery_voltage">> | null,
): string {
  if (!r) return "No live wristband readings available";
  const parts: string[] = [];
  if (r.heart_rate != null && Number.isFinite(r.heart_rate)) parts.push(`HR ${r.heart_rate.toFixed(0)} bpm`);
  if (r.temperature != null && Number.isFinite(r.temperature)) parts.push(`Temp ${r.temperature.toFixed(1)}C`);
  if (r.spo2 != null && Number.isFinite(r.spo2)) parts.push(`SpO2 ${r.spo2.toFixed(0)}%`);
  if (r.battery_voltage != null && Number.isFinite(r.battery_voltage)) parts.push(`Bat ${r.battery_voltage.toFixed(2)}V`);
  return parts.length ? parts.join(" | ") : "No live wristband readings available";
}
