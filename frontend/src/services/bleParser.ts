export type BleUuidPresetKey = "esp32_json" | "vitallink" | "nus" | "sig_health" | "custom";

export interface BleUuidPreset {
  key: BleUuidPresetKey;
  label: string;
  description: string;
  serviceUuid: string;
  characteristicUuid: string;
}

export const BLE_UUID_PRESETS: BleUuidPreset[] = [
  {
    key: "esp32_json",
    label: "ESP32 BLE JSON",
    description: "Standard ESP32 BLE notify service sending VitalLink JSON",
    serviceUuid: "4fafc201-1fb5-459e-8fcc-c5c9c331914b",
    characteristicUuid: "beb5483e-36e1-4688-b7f5-ea07361b26a8",
  },
  {
    key: "vitallink",
    label: "VitalLink GATT",
    description: "Dedicated VitalLink wristband UUID pair",
    serviceUuid: "7b180001-a1c2-4d3e-8f4a-1b2c3d4e5f00",
    characteristicUuid: "7b180002-a1c2-4d3e-8f4a-1b2c3d4e5f00",
  },
  {
    key: "nus",
    label: "Nordic UART (NUS)",
    description: "Common BLE serial stream service (TX notify)",
    serviceUuid: "6e400001-b5a3-f393-e0a9-e50e24dcca9e",
    characteristicUuid: "6e400003-b5a3-f393-e0a9-e50e24dcca9e",
  },
  {
    key: "sig_health",
    label: "Standard BLE Health",
    description: "Bluetooth SIG Heart Rate (0x180D), Temp (0x1809), SpO2 (0x1822), Battery (0x180F)",
    serviceUuid: "0000180d-0000-1000-8000-00805f9b34fb",
    characteristicUuid: "00002a37-0000-1000-8000-00805f9b34fb",
  },
  {
    key: "custom",
    label: "Custom UUIDs",
    description: "Enter your firmware's custom GATT Service and Characteristic UUIDs",
    serviceUuid: "",
    characteristicUuid: "",
  },
];

export const SIG_SERVICE_HEART_RATE = "0000180d-0000-1000-8000-00805f9b34fb";
export const SIG_SERVICE_THERMOMETER = "00001809-0000-1000-8000-00805f9b34fb";
export const SIG_SERVICE_PULSE_OX = "00001822-0000-1000-8000-00805f9b34fb";
export const SIG_SERVICE_BATTERY = "0000180f-0000-1000-8000-00805f9b34fb";
export const SIG_SERVICE_DEVICE_INFO = "0000180a-0000-1000-8000-00805f9b34fb";
export const HM10_SERVICE_UUID = "0000ffe0-0000-1000-8000-00805f9b34fb";

export const SIG_CHAR_HEART_RATE = "00002a37-0000-1000-8000-00805f9b34fb";
export const SIG_CHAR_TEMPERATURE = "00002a1c-0000-1000-8000-00805f9b34fb";
export const SIG_CHAR_PLX_SPOT = "00002a5e-0000-1000-8000-00805f9b34fb";
export const SIG_CHAR_PLX_CONT = "00002a5f-0000-1000-8000-00805f9b34fb";
export const SIG_CHAR_BATTERY_LEVEL = "00002a19-0000-1000-8000-00805f9b34fb";
export const HM10_CHAR_UUID = "0000ffe1-0000-1000-8000-00805f9b34fb";

export const KNOWN_TELEMETRY_CHAR_UUIDS = new Set<string>([
  "beb5483e-36e1-4688-b7f5-ea07361b26a8",
  "7b180002-a1c2-4d3e-8f4a-1b2c3d4e5f00",
  "6e400003-b5a3-f393-e0a9-e50e24dcca9e",
  HM10_CHAR_UUID,
  SIG_CHAR_HEART_RATE,
  SIG_CHAR_TEMPERATURE,
  SIG_CHAR_PLX_SPOT,
  SIG_CHAR_PLX_CONT,
  SIG_CHAR_BATTERY_LEVEL,
]);

export const KNOWN_OPTIONAL_SERVICE_UUIDS = [
  "4fafc201-1fb5-459e-8fcc-c5c9c331914b",
  "7b180001-a1c2-4d3e-8f4a-1b2c3d4e5f00",
  "6e400001-b5a3-f393-e0a9-e50e24dcca9e",
  HM10_SERVICE_UUID,
  SIG_SERVICE_HEART_RATE,
  SIG_SERVICE_THERMOMETER,
  SIG_SERVICE_PULSE_OX,
  SIG_SERVICE_BATTERY,
  SIG_SERVICE_DEVICE_INFO,
];

export interface ParsedBleTelemetry {
  heart_rate?: number;
  temperature?: number;
  spo2?: number;
  battery_voltage?: number;
  firmware?: string;
  extras?: Record<string, any>;
  rawPreview: string;
}

export function normalizeBleUuid(raw: string | null | undefined): string {
  const clean = (raw ?? "").trim().toLowerCase();
  if (!clean) return "";
  if (/^0x[0-9a-f]{4}$/.test(clean)) {
    return `0000${clean.slice(2)}-0000-1000-8000-00805f9b34fb`;
  }
  if (/^[0-9a-f]{4}$/.test(clean)) {
    return `0000${clean}-0000-1000-8000-00805f9b34fb`;
  }
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(clean)) {
    return clean;
  }
  return "";
}

export function isValidBleUuid(raw: string | null | undefined): boolean {
  return normalizeBleUuid(raw) !== "";
}

export function buildOptionalServicesList(extraServiceUuid?: string | null): string[] {
  const seen = new Set<string>();
  const add = (u: string | null | undefined) => {
    const norm = normalizeBleUuid(u);
    if (norm && !seen.has(norm)) seen.add(norm);
  };
  add(extraServiceUuid);
  for (const svc of KNOWN_OPTIONAL_SERVICE_UUIDS) add(svc);
  return Array.from(seen);
}

export function decodeUtf8Bytes(bytes: number[] | Uint8Array): string {
  if (!bytes || bytes.length === 0) return "";
  const arr = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes);
  if (typeof TextDecoder !== "undefined") {
    try {
      return new TextDecoder("utf-8", { fatal: false }).decode(arr);
    } catch {
      // fall through to manual decode
    }
  }
  let out = "";
  for (let i = 0; i < arr.length; i++) {
    out += String.fromCharCode(arr[i]);
  }
  return out;
}

function toFiniteInRange(val: unknown, min: number, max: number): number | undefined {
  if (val === null || val === undefined || val === "") return undefined;
  const n = typeof val === "number" ? val : Number(String(val).trim());
  if (!Number.isFinite(n) || n < min || n > max) return undefined;
  return n;
}

function decodeIeee11073Float(b0: number, b1: number, b2: number, b3: number): number | null {
  let mantissa = b0 | (b1 << 8) | (b2 << 16);
  if (mantissa === 0x007fffff || mantissa === 0x00800000 || mantissa === 0x007ffffe || mantissa === 0x00800002) {
    return null;
  }
  if (mantissa & 0x800000) {
    mantissa -= 0x1000000;
  }
  const exponent = b3 >= 128 ? b3 - 256 : b3;
  return mantissa * Math.pow(10, exponent);
}

function decodeIeee11073Sfloat(lo: number, hi: number): number | null {
  const raw = lo | (hi << 8);
  let mantissa = raw & 0x0fff;
  if (mantissa === 0x07ff || mantissa === 0x0800 || mantissa === 0x07fe || mantissa === 0x0802) {
    return null;
  }
  if (mantissa & 0x0800) {
    mantissa -= 0x1000;
  }
  let exponent = (raw >> 12) & 0x0f;
  if (exponent & 0x08) {
    exponent -= 0x10;
  }
  return mantissa * Math.pow(10, exponent);
}

export function decodeSigCharacteristic(characteristicUuid: string, bytes: number[]): ParsedBleTelemetry | null {
  const uuid = normalizeBleUuid(characteristicUuid);
  if (!uuid || bytes.length === 0) return null;

  if (uuid === SIG_CHAR_HEART_RATE && bytes.length >= 2) {
    const flags = bytes[0];
    const isUint16 = (flags & 0x01) !== 0;
    const hr = isUint16 && bytes.length >= 3 ? bytes[1] | (bytes[2] << 8) : bytes[1];
    const validHr = toFiniteInRange(hr, 0, 300);
    if (validHr === undefined) return null;
    return { heart_rate: validHr, rawPreview: `SIG HR ${validHr} bpm` };
  }

  if (uuid === SIG_CHAR_TEMPERATURE && bytes.length >= 5) {
    const flags = bytes[0];
    const isFahrenheit = (flags & 0x01) !== 0;
    const rawTemp = decodeIeee11073Float(bytes[1], bytes[2], bytes[3], bytes[4]);
    if (rawTemp === null) return null;
    const celsius = isFahrenheit ? ((rawTemp - 32) * 5) / 9 : rawTemp;
    const validTemp = toFiniteInRange(Number(celsius.toFixed(2)), 20, 50);
    if (validTemp === undefined) return null;
    return { temperature: validTemp, rawPreview: `SIG Temp ${validTemp} C` };
  }

  if ((uuid === SIG_CHAR_PLX_CONT || uuid === SIG_CHAR_PLX_SPOT) && bytes.length >= 5) {
    const spo2 = decodeIeee11073Sfloat(bytes[1], bytes[2]);
    const pr = decodeIeee11073Sfloat(bytes[3], bytes[4]);
    const out: ParsedBleTelemetry = { rawPreview: "SIG PulseOx" };
    const validSpo2 = spo2 !== null ? toFiniteInRange(spo2, 0, 100) : undefined;
    const validHr = pr !== null ? toFiniteInRange(pr, 0, 300) : undefined;
    if (validSpo2 !== undefined) out.spo2 = validSpo2;
    if (validHr !== undefined) out.heart_rate = validHr;
    if (out.spo2 === undefined && out.heart_rate === undefined) return null;
    out.rawPreview = `SIG SpO2 ${out.spo2 ?? "-"}% HR ${out.heart_rate ?? "-"}`;
    return out;
  }

  if (uuid === SIG_CHAR_BATTERY_LEVEL && bytes.length >= 1) {
    const pct = toFiniteInRange(bytes[0], 0, 100);
    if (pct === undefined) return null;
    const voltage = Number((3.2 + (pct / 100) * 1.0).toFixed(2));
    return {
      battery_voltage: voltage,
      extras: { battery_percent: pct },
      rawPreview: `SIG Battery ${pct}% (~${voltage}V)`,
    };
  }

  return null;
}

function mapObjectToTelemetry(obj: Record<string, any>, rawPreview: string): ParsedBleTelemetry | null {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;

  const hr = toFiniteInRange(
    obj.heart_rate ?? obj.heartRate ?? obj.hr ?? obj.bpm ?? obj.pulse,
    0,
    300,
  );
  const tp = toFiniteInRange(
    obj.temperature ?? obj.temp ?? obj.body_temp ?? obj.temp_c ?? obj.bodyTemp,
    20,
    50,
  );
  const sp = toFiniteInRange(
    obj.spo2 ?? obj.spO2 ?? obj.oxygen ?? obj.o2,
    0,
    100,
  );

  let bv = toFiniteInRange(
    obj.battery_voltage ?? obj.batteryVoltage ?? obj.vbat ?? obj.batt_v ?? obj.bat ?? obj.voltage,
    0,
    6,
  );

  const extras: Record<string, any> =
    obj.extras && typeof obj.extras === "object" && !Array.isArray(obj.extras)
      ? { ...obj.extras }
      : {};

  if (bv === undefined && (obj.battery !== undefined || obj.bat !== undefined)) {
    const rawBat = Number(obj.battery ?? obj.bat);
    if (Number.isFinite(rawBat)) {
      if (rawBat >= 0 && rawBat <= 6) {
        bv = rawBat;
      } else if (rawBat > 6 && rawBat <= 100) {
        bv = Number((3.2 + (rawBat / 100) * 1.0).toFixed(2));
        extras.battery_percent = rawBat;
      }
    }
  }

  if (obj.battery_pct !== undefined || obj.battery_percent !== undefined || obj.bat_pct !== undefined) {
    const pct = toFiniteInRange(obj.battery_pct ?? obj.battery_percent ?? obj.bat_pct, 0, 100);
    if (pct !== undefined) {
      extras.battery_percent = pct;
      if (bv === undefined) {
        bv = Number((3.2 + (pct / 100) * 1.0).toFixed(2));
      }
    }
  }

  const knownKeys = new Set([
    "heart_rate",
    "heartRate",
    "hr",
    "bpm",
    "pulse",
    "temperature",
    "temp",
    "body_temp",
    "temp_c",
    "bodyTemp",
    "spo2",
    "spO2",
    "oxygen",
    "o2",
    "battery_voltage",
    "batteryVoltage",
    "vbat",
    "batt_v",
    "bat",
    "voltage",
    "battery",
    "battery_pct",
    "battery_percent",
    "bat_pct",
    "firmware",
    "fw",
    "version",
    "extras",
  ]);
  for (const [k, v] of Object.entries(obj)) {
    if (!knownKeys.has(k) && v !== undefined) {
      extras[k] = v;
    }
  }

  const fwRaw = obj.firmware ?? obj.fw ?? obj.version;
  const firmware = typeof fwRaw === "string" && fwRaw.trim() ? fwRaw.trim() : undefined;

  if (hr === undefined && tp === undefined && sp === undefined && bv === undefined && Object.keys(extras).length === 0) {
    return null;
  }

  return {
    ...(hr !== undefined ? { heart_rate: hr } : {}),
    ...(tp !== undefined ? { temperature: tp } : {}),
    ...(sp !== undefined ? { spo2: sp } : {}),
    ...(bv !== undefined ? { battery_voltage: bv } : {}),
    ...(firmware ? { firmware } : {}),
    ...(Object.keys(extras).length > 0 ? { extras } : {}),
    rawPreview,
  };
}

export function parseTelemetryText(raw: string): ParsedBleTelemetry | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed = JSON.parse(trimmed);
      return mapObjectToTelemetry(parsed, trimmed);
    } catch {
      return null;
    }
  }

  // Key-value format e.g. "HR:72,TEMP:36.7,SPO2:98,BAT:3.92" or "hr=72 temp=36.7"
  if (/[:=]/.test(trimmed)) {
    const kvObj: Record<string, string | number> = {};
    const parts = trimmed.split(/[\s,;]+/).filter(Boolean);
    for (const part of parts) {
      const idx = part.search(/[:=]/);
      if (idx <= 0) continue;
      const key = part.slice(0, idx).trim().toLowerCase();
      const valStr = part.slice(idx + 1).trim();
      const num = Number(valStr);
      kvObj[key] = Number.isFinite(num) && valStr !== "" ? num : valStr;
    }
    if (Object.keys(kvObj).length > 0) {
      return mapObjectToTelemetry(kvObj, trimmed);
    }
  }

  // Pure numeric CSV fallback: "hr,temp,spo2,battery_voltage"
  if (/^-?\d+(\.\d+)?(\s*,\s*-?\d+(\.\d+)?){1,3}$/.test(trimmed)) {
    const nums = trimmed.split(",").map((x) => Number(x.trim()));
    const obj: Record<string, number> = { heart_rate: nums[0] };
    if (nums.length >= 2) obj.temperature = nums[1];
    if (nums.length >= 3) obj.spo2 = nums[2];
    if (nums.length >= 4) obj.battery_voltage = nums[3];
    return mapObjectToTelemetry(obj, trimmed);
  }

  return null;
}

function extractCompleteJsonObjects(buffer: string): { objects: string[]; remainder: string } {
  const objects: string[] = [];
  let start = -1;
  let depth = 0;
  let inString = false;
  let escaped = false;
  let consumedUpTo = 0;

  for (let i = 0; i < buffer.length; i++) {
    const ch = buffer[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      if (depth > 0) inString = true;
      continue;
    }
    if (ch === "{") {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === "}" && depth > 0) {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        objects.push(buffer.slice(start, i + 1));
        consumedUpTo = i + 1;
        start = -1;
      }
    }
  }

  const remainder = depth > 0 && start >= 0 ? buffer.slice(start) : buffer.slice(consumedUpTo);
  return { objects, remainder };
}

export class BleTelemetryParser {
  private buffers = new Map<string, string>();

  clear(characteristicUuid?: string): void {
    if (characteristicUuid) {
      this.buffers.delete(normalizeBleUuid(characteristicUuid) || characteristicUuid);
    } else {
      this.buffers.clear();
    }
  }

  feedPacket(opts: {
    characteristicUuid: string;
    bytes: number[];
    utf8?: string;
  }): ParsedBleTelemetry[] {
    const normChar = normalizeBleUuid(opts.characteristicUuid) || opts.characteristicUuid;
    const text = (opts.utf8 ?? decodeUtf8Bytes(opts.bytes)).replace(/\0/g, "");
    const trimmed = text.trim();

    // Try standard Bluetooth SIG binary format first unless packet clearly carries JSON text
    if (!trimmed.startsWith("{") && !trimmed.startsWith('"')) {
      const sig = decodeSigCharacteristic(normChar, opts.bytes);
      if (sig) return [sig];
    }

    if (!text) return [];

    let buf = (this.buffers.get(normChar) ?? "") + text;
    if (buf.length > 2048) {
      buf = buf.slice(-1024);
    }

    const results: ParsedBleTelemetry[] = [];

    if (buf.includes("{")) {
      const { objects, remainder } = extractCompleteJsonObjects(buf);
      for (const objStr of objects) {
        const parsed = parseTelemetryText(objStr);
        if (parsed) results.push(parsed);
      }
      this.buffers.set(normChar, remainder);
      return results;
    }

    if (buf.includes("\n") || buf.includes("\r")) {
      const lines = buf.split(/[\r\n]+/);
      const tail = lines.pop() ?? "";
      for (const line of lines) {
        const parsed = parseTelemetryText(line);
        if (parsed) results.push(parsed);
      }
      this.buffers.set(normChar, tail);
      return results;
    }

    // Complete single-packet non-JSON telemetry (key:val or CSV without trailing newline)
    const direct = parseTelemetryText(buf);
    if (direct) {
      this.buffers.set(normChar, "");
      return [direct];
    }

    this.buffers.set(normChar, buf);
    return [];
  }
}
