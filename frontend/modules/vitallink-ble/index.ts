import { requireOptionalNativeModule } from "expo-modules-core";

export interface NativeBleDevice {
  id: string;
  name: string;
  rssi: number;
  serviceUuids: string[];
}

export interface NativeBleCharacteristicInfo {
  uuid: string;
  canRead: boolean;
  canNotify: boolean;
  canIndicate: boolean;
  canWrite: boolean;
}

export interface NativeBleServiceInfo {
  uuid: string;
  characteristics: NativeBleCharacteristicInfo[];
}

export interface NativeBleConnectionEvent {
  state: "connecting" | "discovering" | "connected" | "disconnected" | "error";
  deviceId: string;
  deviceName?: string;
  error?: string;
}

export interface NativeBleServicesEvent {
  deviceId: string;
  services: NativeBleServiceInfo[];
}

export interface NativeBleDataEvent {
  deviceId: string;
  serviceUuid: string;
  characteristicUuid: string;
  base64: string;
  utf8: string;
  bytes: number[];
}

export interface NativeBleScanStateEvent {
  scanning: boolean;
  error?: string;
}

interface NativeVitalLinkBle {
  isBleHardwarePresent(): boolean;
  isBluetoothEnabled(): boolean;
  hasBlePermissions(): boolean;
  getConnectionState(): { state: string; deviceId: string | null; deviceName: string | null };
  startScan(serviceUuids?: string[] | null): Promise<{ scanning: boolean }>;
  stopScan(): Promise<{ scanning: boolean }>;
  connect(
    address: string,
    preferredServiceUuid?: string | null,
    preferredCharUuid?: string | null,
  ): Promise<{ started: boolean }>;
  disconnect(): Promise<{ disconnected: boolean }>;
  readCharacteristic(serviceUuid: string, charUuid: string): Promise<{ requested: boolean }>;
  addListener?(
    eventName:
      | "onDeviceFound"
      | "onScanStateChange"
      | "onConnectionStateChange"
      | "onServicesDiscovered"
      | "onCharacteristicData",
    listener: (event: any) => void,
  ): { remove: () => void };
}

const nativeModule = requireOptionalNativeModule<NativeVitalLinkBle>("VitalLinkBle");

export const isNativeBleAvailable = Boolean(nativeModule);

export function isBleHardwarePresent(): boolean {
  if (!nativeModule) return false;
  try {
    return nativeModule.isBleHardwarePresent();
  } catch {
    return false;
  }
}

export function isBluetoothEnabledNative(): boolean {
  if (!nativeModule) return false;
  try {
    return nativeModule.isBluetoothEnabled();
  } catch {
    return false;
  }
}

export function hasBlePermissionsNative(): boolean {
  if (!nativeModule) return false;
  try {
    return nativeModule.hasBlePermissions();
  } catch {
    return false;
  }
}

export function getNativeBleConnectionState(): {
  state: string;
  deviceId: string | null;
  deviceName: string | null;
} {
  if (!nativeModule) return { state: "disconnected", deviceId: null, deviceName: null };
  try {
    return nativeModule.getConnectionState();
  } catch {
    return { state: "disconnected", deviceId: null, deviceName: null };
  }
}

export async function startBleScanNative(serviceUuids?: string[] | null): Promise<boolean> {
  if (!nativeModule) return false;
  const res = await nativeModule.startScan(serviceUuids ?? null);
  return Boolean(res?.scanning);
}

export async function stopBleScanNative(): Promise<void> {
  if (!nativeModule) return;
  await nativeModule.stopScan().catch(() => {});
}

export async function connectBleNative(
  address: string,
  preferredServiceUuid?: string | null,
  preferredCharUuid?: string | null,
): Promise<boolean> {
  if (!nativeModule) return false;
  const res = await nativeModule.connect(address, preferredServiceUuid ?? null, preferredCharUuid ?? null);
  return Boolean(res?.started);
}

export async function disconnectBleNative(): Promise<void> {
  if (!nativeModule) return;
  await nativeModule.disconnect().catch(() => {});
}

export async function readBleCharacteristicNative(
  serviceUuid: string,
  charUuid: string,
): Promise<boolean> {
  if (!nativeModule) return false;
  const res = await nativeModule.readCharacteristic(serviceUuid, charUuid);
  return Boolean(res?.requested);
}

export function addBleListener<T = any>(
  eventName:
    | "onDeviceFound"
    | "onScanStateChange"
    | "onConnectionStateChange"
    | "onServicesDiscovered"
    | "onCharacteristicData",
  listener: (event: T) => void,
): { remove: () => void } {
  if (!nativeModule?.addListener) {
    return { remove: () => {} };
  }
  return nativeModule.addListener(eventName, listener);
}
