import { PermissionsAndroid, Platform } from "react-native";

import {
  addBleListener,
  connectBleNative,
  disconnectBleNative,
  hasBlePermissionsNative,
  isBleHardwarePresent,
  isBluetoothEnabledNative,
  isNativeBleAvailable,
  readBleCharacteristicNative,
  startBleScanNative,
  stopBleScanNative,
  type NativeBleConnectionEvent,
  type NativeBleDataEvent,
  type NativeBleDevice,
  type NativeBleScanStateEvent,
  type NativeBleServicesEvent,
} from "@/modules/vitallink-ble";
import {
  BleTelemetryParser,
  buildOptionalServicesList,
  KNOWN_TELEMETRY_CHAR_UUIDS,
  normalizeBleUuid,
  SIG_CHAR_BATTERY_LEVEL,
  type BleUuidPresetKey,
  type ParsedBleTelemetry,
} from "@/src/services/bleParser";

export type BleConnectionState =
  | "idle"
  | "scanning"
  | "connecting"
  | "discovering"
  | "connected"
  | "disconnected"
  | "error";

export interface BleDiscoveredDevice {
  id: string;
  name: string;
  rssi?: number | null;
  serviceUuids?: string[];
}

export interface BleCharacteristicSummary {
  uuid: string;
  canRead: boolean;
  canNotify: boolean;
  canIndicate: boolean;
  canWrite: boolean;
}

export interface BleServiceSummary {
  uuid: string;
  characteristics: BleCharacteristicSummary[];
}

export interface BleConfig {
  preset: BleUuidPresetKey;
  serviceUuid: string;
  characteristicUuid: string;
}

export interface BleCapabilityInfo {
  supported: boolean;
  mode: "android_native" | "ios_native" | "electron_web_bluetooth" | "web_bluetooth" | "unsupported";
  reason?: string;
  hardwarePresent: boolean;
  bluetoothEnabled: boolean;
  permissionsGranted: boolean;
}

export interface BleTransportCallbacks {
  onStateChange: (state: BleConnectionState, error?: string | null) => void;
  onScanStateChange: (scanning: boolean, error?: string | null) => void;
  onDevicesChange: (devices: BleDiscoveredDevice[]) => void;
  onConnectedDeviceChange: (device: BleDiscoveredDevice | null) => void;
  onServicesDiscovered: (services: BleServiceSummary[]) => void;
  onTelemetry: (telemetry: ParsedBleTelemetry, meta: { device: BleDiscoveredDevice; serviceUuid: string; characteristicUuid: string }) => void;
}

interface ElectronBleBridge {
  isElectron?: boolean;
  selectDevice: (deviceId: string) => Promise<{ ok: boolean }>;
  cancelScan: () => Promise<{ ok: boolean }>;
  onDevicesUpdated: (handler: (devices: { id: string; name: string }[]) => void) => () => void;
}

const GENERIC_SERVICE_UUIDS = new Set([
  "00001800-0000-1000-8000-00805f9b34fb",
  "00001801-0000-1000-8000-00805f9b34fb",
]);

function getElectronBleBridge(): ElectronBleBridge | null {
  if (typeof window === "undefined") return null;
  const b = (window as any).vitallinkDesktopBle as ElectronBleBridge | undefined;
  return b && b.isElectron ? b : null;
}

function getWebBluetooth(): any | null {
  if (typeof navigator === "undefined") return null;
  return (navigator as any).bluetooth ?? null;
}

export async function getBleCapabilities(): Promise<BleCapabilityInfo> {
  if (Platform.OS === "android" || Platform.OS === "ios") {
    const isIos = Platform.OS === "ios";
    if (!isNativeBleAvailable) {
      return {
        supported: false,
        mode: "unsupported",
        reason: isIos
          ? "Native CoreBluetooth module requires a custom iOS build (Expo Go does not include VitalLinkBle)."
          : "Native BLE module requires the VitalLink Android build (APK/dev client).",
        hardwarePresent: false,
        bluetoothEnabled: false,
        permissionsGranted: false,
      };
    }
    const hardwarePresent = isBleHardwarePresent();
    const bluetoothEnabled = isBluetoothEnabledNative();
    const permissionsGranted = hasBlePermissionsNative();
    return {
      supported: hardwarePresent,
      mode: isIos ? "ios_native" : "android_native",
      reason: !hardwarePresent
        ? `This ${isIos ? "iPhone" : "Android device"} does not report Bluetooth Low Energy hardware.`
        : !bluetoothEnabled
          ? "Bluetooth is turned off. Turn on Bluetooth to connect your wristband."
          : !permissionsGranted && isIos
            ? "Bluetooth access denied. Enable VitalLink in iPhone Settings → Privacy & Security → Bluetooth."
            : undefined,
      hardwarePresent,
      bluetoothEnabled,
      permissionsGranted,
    };
  }

  if (Platform.OS === "web") {
    const bt = getWebBluetooth();
    const electronBridge = getElectronBleBridge();
    if (!bt) {
      return {
        supported: false,
        mode: "unsupported",
        reason:
          "Web Bluetooth is unavailable in this browser. Use the VitalLink Desktop app or Chrome/Edge on HTTPS/localhost.",
        hardwarePresent: false,
        bluetoothEnabled: false,
        permissionsGranted: false,
      };
    }
    let available = true;
    if (typeof bt.getAvailability === "function") {
      try {
        available = await bt.getAvailability();
      } catch {
        available = true;
      }
    }
    return {
      supported: true,
      mode: electronBridge ? "electron_web_bluetooth" : "web_bluetooth",
      reason: available ? undefined : "No Bluetooth Low Energy adapter detected on this computer.",
      hardwarePresent: available,
      bluetoothEnabled: available,
      permissionsGranted: true,
    };
  }

  return {
    supported: false,
    mode: "unsupported",
    reason: `Bluetooth LE scanning is not configured for ${Platform.OS}.`,
    hardwarePresent: false,
    bluetoothEnabled: false,
    permissionsGranted: false,
  };
}

export async function requestAndroidBlePermissions(): Promise<boolean> {
  if (Platform.OS !== "android") return true;
  try {
    const apiLevel = typeof Platform.Version === "number" ? Platform.Version : parseInt(String(Platform.Version), 10);
    if (apiLevel >= 31) {
      const res = await PermissionsAndroid.requestMultiple([
        PermissionsAndroid.PERMISSIONS.BLUETOOTH_SCAN,
        PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT,
      ]);
      return (
        res[PermissionsAndroid.PERMISSIONS.BLUETOOTH_SCAN] === PermissionsAndroid.RESULTS.GRANTED &&
        res[PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT] === PermissionsAndroid.RESULTS.GRANTED
      );
    }
    const fine = await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION, {
      title: "Allow VitalLink to scan for Bluetooth wristbands",
      message:
        "Android requires location access on this OS version to discover nearby Bluetooth Low Energy medical sensors.",
      buttonPositive: "Allow",
      buttonNegative: "Deny",
    });
    return fine === PermissionsAndroid.RESULTS.GRANTED;
  } catch {
    return false;
  }
}

export class BleTransportClient {
  private callbacks: BleTransportCallbacks;
  private parser = new BleTelemetryParser();
  private devicesMap = new Map<string, BleDiscoveredDevice>();
  private connectedDevice: BleDiscoveredDevice | null = null;
  private nativeSubs: { remove: () => void }[] = [];

  // Web / Electron GATT session handles
  private webDevice: any = null;
  private webServer: any = null;
  private webNotifyCleanup: (() => void)[] = [];
  private webPollTimer: ReturnType<typeof setInterval> | null = null;
  private nativeReadTimer: ReturnType<typeof setInterval> | null = null;
  private electronDevicesUnsub: (() => void) | null = null;
  private webScanActive = false;

  constructor(callbacks: BleTransportCallbacks) {
    this.callbacks = callbacks;
    if ((Platform.OS === "android" || Platform.OS === "ios") && isNativeBleAvailable) {
      this.attachNativeListeners();
    }
  }

  private attachNativeListeners(): void {
    this.nativeSubs.push(
      addBleListener<NativeBleDevice>("onDeviceFound", (dev) => {
        if (!dev?.id) return;
        this.devicesMap.set(dev.id, {
          id: dev.id,
          name: dev.name || "Unnamed BLE Device",
          rssi: dev.rssi,
          serviceUuids: dev.serviceUuids || [],
        });
        this.emitSortedDevices();
      }),
    );

    this.nativeSubs.push(
      addBleListener<NativeBleScanStateEvent>("onScanStateChange", (ev) => {
        this.callbacks.onScanStateChange(Boolean(ev?.scanning), ev?.error ?? null);
        if (!ev?.scanning && !this.connectedDevice) {
          this.callbacks.onStateChange(ev?.error ? "error" : "idle", ev?.error ?? null);
        }
      }),
    );

    this.nativeSubs.push(
      addBleListener<NativeBleConnectionEvent>("onConnectionStateChange", (ev) => {
        const st = (ev?.state || "disconnected") as BleConnectionState;
        if (st === "connected" && ev.deviceId) {
          const existing = this.devicesMap.get(ev.deviceId);
          this.connectedDevice = {
            id: ev.deviceId,
            name: ev.deviceName || existing?.name || ev.deviceId,
            rssi: existing?.rssi ?? null,
            serviceUuids: existing?.serviceUuids ?? [],
          };
          this.callbacks.onConnectedDeviceChange(this.connectedDevice);
        } else if (st === "disconnected" || st === "error") {
          this.clearTimers();
          this.parser.clear();
          this.connectedDevice = null;
          this.callbacks.onConnectedDeviceChange(null);
          this.callbacks.onServicesDiscovered([]);
        }
        this.callbacks.onStateChange(st, ev?.error ?? null);
      }),
    );

    this.nativeSubs.push(
      addBleListener<NativeBleServicesEvent>("onServicesDiscovered", (ev) => {
        const services: BleServiceSummary[] = (ev?.services || []).map((svc) => ({
          uuid: normalizeBleUuid(svc.uuid) || svc.uuid,
          characteristics: (svc.characteristics || []).map((c) => ({
            uuid: normalizeBleUuid(c.uuid) || c.uuid,
            canRead: Boolean(c.canRead),
            canNotify: Boolean(c.canNotify),
            canIndicate: Boolean(c.canIndicate),
            canWrite: Boolean(c.canWrite),
          })),
        }));
        this.callbacks.onServicesDiscovered(services);
        this.setupNativeReadableFallback(services);
      }),
    );

    this.nativeSubs.push(
      addBleListener<NativeBleDataEvent>("onCharacteristicData", (ev) => {
        const device = this.connectedDevice ?? {
          id: ev.deviceId,
          name: ev.deviceId,
        };
        const readings = this.parser.feedPacket({
          characteristicUuid: ev.characteristicUuid,
          bytes: ev.bytes || [],
          utf8: ev.utf8,
        });
        for (const r of readings) {
          this.callbacks.onTelemetry(r, {
            device,
            serviceUuid: ev.serviceUuid,
            characteristicUuid: ev.characteristicUuid,
          });
        }
      }),
    );
  }

  private setupNativeReadableFallback(services: BleServiceSummary[]): void {
    if (this.nativeReadTimer) {
      clearInterval(this.nativeReadTimer);
      this.nativeReadTimer = null;
    }

    const readTargets: { serviceUuid: string; charUuid: string }[] = [];
    const hasNotify = services.some(
      (svc) =>
        !GENERIC_SERVICE_UUIDS.has(svc.uuid) &&
        svc.characteristics.some((ch) => ch.canNotify || ch.canIndicate),
    );
    for (const svc of services) {
      if (GENERIC_SERVICE_UUIDS.has(svc.uuid)) continue;
      for (const ch of svc.characteristics) {
        if (ch.canRead && (!ch.canNotify || ch.uuid === SIG_CHAR_BATTERY_LEVEL)) {
          if (KNOWN_TELEMETRY_CHAR_UUIDS.has(ch.uuid) || !hasNotify) {
            readTargets.push({ serviceUuid: svc.uuid, charUuid: ch.uuid });
          }
        }
      }
    }

    if (readTargets.length === 0) return;
    // Initial read (e.g. Battery Level 0x2A19)
    for (const t of readTargets) {
      readBleCharacteristicNative(t.serviceUuid, t.charUuid).catch(() => {});
    }
    if (!hasNotify) {
      this.nativeReadTimer = setInterval(() => {
        for (const t of readTargets) {
          readBleCharacteristicNative(t.serviceUuid, t.charUuid).catch(() => {});
        }
      }, 2500);
    }
  }

  private emitSortedDevices(): void {
    const list = Array.from(this.devicesMap.values()).sort((a, b) => {
      const aNamed = a.name && a.name !== "Unnamed BLE Device" ? 1 : 0;
      const bNamed = b.name && b.name !== "Unnamed BLE Device" ? 1 : 0;
      if (aNamed !== bNamed) return bNamed - aNamed;
      return (b.rssi ?? -999) - (a.rssi ?? -999);
    });
    this.callbacks.onDevicesChange(list);
  }

  private clearTimers(): void {
    if (this.nativeReadTimer) {
      clearInterval(this.nativeReadTimer);
      this.nativeReadTimer = null;
    }
    if (this.webPollTimer) {
      clearInterval(this.webPollTimer);
      this.webPollTimer = null;
    }
  }

  private cleanupWebSession(): void {
    this.clearTimers();
    for (const unsub of this.webNotifyCleanup) {
      try {
        unsub();
      } catch {}
    }
    this.webNotifyCleanup = [];
    if (this.webDevice?.gatt?.connected) {
      try {
        this.webDevice.gatt.disconnect();
      } catch {}
    }
    this.webServer = null;
    this.webDevice = null;
    this.parser.clear();
  }

  async startScan(config: BleConfig): Promise<void> {
    this.devicesMap.clear();
    this.callbacks.onDevicesChange([]);

    if (Platform.OS === "android" || Platform.OS === "ios") {
      if (!isNativeBleAvailable) {
        throw new Error(
          Platform.OS === "ios"
            ? "Native BLE requires a custom iOS build (not Expo Go)."
            : "Native BLE requires the VitalLink Android app build.",
        );
      }
      if (Platform.OS === "android") {
        const granted = await requestAndroidBlePermissions();
        if (!granted) {
          throw new Error("Bluetooth permission denied. Allow Nearby Devices / Bluetooth in Android settings.");
        }
      }
      this.callbacks.onStateChange("scanning", null);
      await startBleScanNative(config.serviceUuid ? [config.serviceUuid] : null);
      return;
    }

    if (Platform.OS === "web") {
      await this.startWebBluetoothScan(config);
      return;
    }

    throw new Error(`Bluetooth LE scanning is unsupported on ${Platform.OS}`);
  }

  private async startWebBluetoothScan(config: BleConfig): Promise<void> {
    const bt = getWebBluetooth();
    if (!bt) {
      throw new Error("Web Bluetooth is unavailable here. Use the VitalLink Desktop app or Chrome/Edge.");
    }

    const electronBridge = getElectronBleBridge();
    if (this.electronDevicesUnsub) {
      this.electronDevicesUnsub();
      this.electronDevicesUnsub = null;
    }

    if (electronBridge) {
      await electronBridge.cancelScan().catch(() => {});
      this.electronDevicesUnsub = electronBridge.onDevicesUpdated((devs) => {
        this.devicesMap.clear();
        for (const d of devs) {
          this.devicesMap.set(d.id, { id: d.id, name: d.name || "Unnamed BLE Device" });
        }
        this.emitSortedDevices();
      });
    }

    this.webScanActive = true;
    this.callbacks.onScanStateChange(true, null);
    this.callbacks.onStateChange("scanning", null);

    try {
      const optionalServices = buildOptionalServicesList(config.serviceUuid);
      const selectedDevice = await bt.requestDevice({
        acceptAllDevices: true,
        optionalServices,
      });
      this.webScanActive = false;
      this.callbacks.onScanStateChange(false, null);
      if (this.electronDevicesUnsub) {
        this.electronDevicesUnsub();
        this.electronDevicesUnsub = null;
      }
      await this.connectWebDevice(selectedDevice, config);
    } catch (err: any) {
      this.webScanActive = false;
      this.callbacks.onScanStateChange(false, null);
      if (this.electronDevicesUnsub) {
        this.electronDevicesUnsub();
        this.electronDevicesUnsub = null;
      }
      const msg = String(err?.message || err || "");
      const cancelled = err?.name === "NotFoundError" || msg.toLowerCase().includes("cancel");
      this.callbacks.onStateChange(cancelled ? "idle" : "error", cancelled ? null : msg);
      if (!cancelled) {
        throw err;
      }
    }
  }

  async stopScan(): Promise<void> {
    if (Platform.OS === "android" || Platform.OS === "ios") {
      await stopBleScanNative();
      return;
    }
    if (Platform.OS === "web") {
      const electronBridge = getElectronBleBridge();
      if (electronBridge && this.webScanActive) {
        await electronBridge.cancelScan().catch(() => {});
      }
      this.webScanActive = false;
      if (this.electronDevicesUnsub) {
        this.electronDevicesUnsub();
        this.electronDevicesUnsub = null;
      }
      this.callbacks.onScanStateChange(false, null);
      if (!this.connectedDevice) {
        this.callbacks.onStateChange("idle", null);
      }
    }
  }

  async connect(device: BleDiscoveredDevice, config: BleConfig): Promise<void> {
    if (Platform.OS === "android" || Platform.OS === "ios") {
      if (Platform.OS === "android") {
        const granted = await requestAndroidBlePermissions();
        if (!granted) {
          throw new Error("Bluetooth permission denied.");
        }
      }
      await connectBleNative(device.id, config.serviceUuid, config.characteristicUuid);
      return;
    }

    if (Platform.OS === "web") {
      const electronBridge = getElectronBleBridge();
      if (electronBridge && this.webScanActive) {
        this.callbacks.onStateChange("connecting", null);
        const sel = await electronBridge.selectDevice(device.id);
        if (!sel?.ok) {
          this.callbacks.onStateChange("error", "Bluetooth scan session expired. Tap Scan again.");
          throw new Error("Bluetooth scan session expired. Tap Scan again.");
        }
        return;
      }
      if (this.webDevice && this.webDevice.id === device.id) {
        await this.connectWebDevice(this.webDevice, config);
        return;
      }
      await this.reconnectSavedWebDevice(device.id, config);
      return;
    }
  }

  async reconnectSavedWebDevice(deviceId: string, config: BleConfig): Promise<boolean> {
    if (Platform.OS !== "web") return false;
    const bt = getWebBluetooth();
    if (!bt || typeof bt.getDevices !== "function") return false;
    try {
      const known = await bt.getDevices();
      const match = (known || []).find((d: any) => d.id === deviceId);
      if (!match) return false;
      await this.connectWebDevice(match, config);
      return true;
    } catch {
      return false;
    }
  }

  private async connectWebDevice(device: any, config: BleConfig): Promise<void> {
    this.cleanupWebSession();
    this.webDevice = device;
    const devSummary: BleDiscoveredDevice = {
      id: device.id,
      name: device.name || "VitalLink BLE Wristband",
    };

    const onDisconnected = () => {
      this.cleanupWebSession();
      this.connectedDevice = null;
      this.callbacks.onConnectedDeviceChange(null);
      this.callbacks.onServicesDiscovered([]);
      this.callbacks.onStateChange("disconnected", null);
    };
    device.addEventListener("gattserverdisconnected", onDisconnected);
    this.webNotifyCleanup.push(() => device.removeEventListener("gattserverdisconnected", onDisconnected));

    try {
      this.callbacks.onStateChange("connecting", null);
      const server = await device.gatt.connect();
      this.webServer = server;
      this.callbacks.onStateChange("discovering", null);

      const candidateServices: any[] = [];
      try {
        const allSvcs = await server.getPrimaryServices();
        candidateServices.push(...allSvcs);
      } catch {
        for (const uuid of buildOptionalServicesList(config.serviceUuid)) {
          try {
            const svc = await server.getPrimaryService(uuid);
            if (svc) candidateServices.push(svc);
          } catch {
            // service absent on peripheral
          }
        }
      }

      const prefSvc = normalizeBleUuid(config.serviceUuid);
      const prefChar = normalizeBleUuid(config.characteristicUuid);
      const discovered: BleServiceSummary[] = [];
      const prioritizedChars: { svcUuid: string; char: any }[] = [];
      const fallbackNotifyChars: { svcUuid: string; char: any }[] = [];
      const readableFallbackChars: { svcUuid: string; char: any }[] = [];

      for (const svc of candidateServices) {
        const svcUuid = normalizeBleUuid(svc.uuid) || String(svc.uuid).toLowerCase();
        if (GENERIC_SERVICE_UUIDS.has(svcUuid)) continue;
        let chars: any[] = [];
        try {
          chars = await svc.getCharacteristics();
        } catch {
          chars = [];
        }
        const charSummaries: BleCharacteristicSummary[] = [];
        for (const ch of chars) {
          const charUuid = normalizeBleUuid(ch.uuid) || String(ch.uuid).toLowerCase();
          const props = ch.properties || {};
          const canRead = Boolean(props.read);
          const canNotify = Boolean(props.notify);
          const canIndicate = Boolean(props.indicate);
          const canWrite = Boolean(props.write || props.writeWithoutResponse);
          charSummaries.push({ uuid: charUuid, canRead, canNotify, canIndicate, canWrite });

          if (canNotify || canIndicate) {
            const matchesPref = Boolean(prefChar && charUuid === prefChar && (!prefSvc || svcUuid === prefSvc));
            if (matchesPref || KNOWN_TELEMETRY_CHAR_UUIDS.has(charUuid)) {
              prioritizedChars.push({ svcUuid, char: ch });
            } else {
              fallbackNotifyChars.push({ svcUuid, char: ch });
            }
          }
          if (canRead && (!canNotify || charUuid === SIG_CHAR_BATTERY_LEVEL)) {
            if (KNOWN_TELEMETRY_CHAR_UUIDS.has(charUuid) || (!canNotify && !canIndicate)) {
              readableFallbackChars.push({ svcUuid, char: ch });
            }
          }
        }
        discovered.push({ uuid: svcUuid, characteristics: charSummaries });
      }

      this.callbacks.onServicesDiscovered(discovered);

      const toSubscribe = prioritizedChars.length > 0 ? prioritizedChars : fallbackNotifyChars;
      for (const entry of toSubscribe) {
        const charUuid = normalizeBleUuid(entry.char.uuid) || String(entry.char.uuid).toLowerCase();
        const handler = (event: any) => {
          const dv: DataView | undefined = event?.target?.value;
          if (!dv) return;
          const bytes: number[] = [];
          for (let i = 0; i < dv.byteLength; i++) {
            bytes.push(dv.getUint8(i));
          }
          const readings = this.parser.feedPacket({ characteristicUuid: charUuid, bytes });
          for (const r of readings) {
            this.callbacks.onTelemetry(r, {
              device: devSummary,
              serviceUuid: entry.svcUuid,
              characteristicUuid: charUuid,
            });
          }
        };
        entry.char.addEventListener("characteristicvaluechanged", handler);
        await entry.char.startNotifications();
        this.webNotifyCleanup.push(() => {
          entry.char.removeEventListener("characteristicvaluechanged", handler);
          try {
            entry.char.stopNotifications?.().catch(() => {});
          } catch {}
        });
      }

      const emitRead = async (entry: { svcUuid: string; char: any }) => {
        try {
          const dv: DataView = await entry.char.readValue();
          const bytes: number[] = [];
          for (let i = 0; i < dv.byteLength; i++) {
            bytes.push(dv.getUint8(i));
          }
          const charUuid = normalizeBleUuid(entry.char.uuid) || String(entry.char.uuid).toLowerCase();
          const readings = this.parser.feedPacket({ characteristicUuid: charUuid, bytes });
          for (const r of readings) {
            this.callbacks.onTelemetry(r, {
              device: devSummary,
              serviceUuid: entry.svcUuid,
              characteristicUuid: charUuid,
            });
          }
        } catch {
          // ignore transient read failure
        }
      };

      for (const entry of readableFallbackChars) {
        await emitRead(entry);
      }
      if (toSubscribe.length === 0 && readableFallbackChars.length > 0) {
        this.webPollTimer = setInterval(() => {
          for (const entry of readableFallbackChars) {
            emitRead(entry);
          }
        }, 2500);
      }

      this.connectedDevice = devSummary;
      this.callbacks.onConnectedDeviceChange(devSummary);
      if (toSubscribe.length === 0 && readableFallbackChars.length === 0) {
        this.callbacks.onStateChange(
          "connected",
          "Connected, but no matching telemetry GATT characteristics were found. Check your UUID preset or Custom UUIDs.",
        );
      } else {
        this.callbacks.onStateChange("connected", null);
      }
    } catch (err: any) {
      this.cleanupWebSession();
      this.connectedDevice = null;
      this.callbacks.onConnectedDeviceChange(null);
      const msg = err?.message || "Failed to connect to BLE wristband";
      this.callbacks.onStateChange("error", msg);
      throw err;
    }
  }

  async disconnect(): Promise<void> {
    if (Platform.OS === "android" || Platform.OS === "ios") {
      this.clearTimers();
      this.parser.clear();
      await disconnectBleNative();
      this.connectedDevice = null;
      this.callbacks.onConnectedDeviceChange(null);
      this.callbacks.onServicesDiscovered([]);
      this.callbacks.onStateChange("disconnected", null);
      return;
    }
    this.cleanupWebSession();
    this.connectedDevice = null;
    this.callbacks.onConnectedDeviceChange(null);
    this.callbacks.onServicesDiscovered([]);
    this.callbacks.onStateChange("disconnected", null);
  }

  destroy(): void {
    this.clearTimers();
    for (const sub of this.nativeSubs) {
      sub.remove();
    }
    this.nativeSubs = [];
    this.cleanupWebSession();
    if (this.electronDevicesUnsub) {
      this.electronDevicesUnsub();
      this.electronDevicesUnsub = null;
    }
  }
}
