import { useQuery, useQueryClient } from "@tanstack/react-query";
import React, { useState } from "react";
import { ActivityIndicator, Linking, Platform, Pressable, ScrollView, Switch, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { api, type DeviceStatus, type User } from "@/src/api";
import { useAuth } from "@/src/auth";
import { Button, Card, Disclaimer, Field, Icon, Pill, SectionTitle, StackHeader, useToast } from "@/src/components/ui";
import { BLE_UUID_PRESETS, isValidBleUuid, normalizeBleUuid, type BleUuidPresetKey } from "@/src/services/bleParser";
import { useVitalsMonitor } from "@/src/services/vitalsMonitor";
import { makeStyles, radius, spacing, useTheme } from "@/src/theme";
import { ago, batteryPct, fmt, fmtDateTime } from "@/src/vitals";

export default function Device() {
  const s = useStyles();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const toast = useToast();
  const qc = useQueryClient();
  const { user, setUser } = useAuth();
  const {
    isOnline,
    wsConnected,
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
    requestBlePermissions,
    startBleScan,
    stopBleScan,
    connectBleDevice,
    reconnectSavedBleDevice,
    disconnectBleDevice,
    forgetSavedBleDevice,
    setBleConfig,
    setBleAutoReconnect,
  } = useVitalsMonitor();

  const q = useQuery({ queryKey: ["device"], queryFn: () => api<DeviceStatus>("/device"), refetchInterval: 3000 });
  const [customServiceDraft, setCustomServiceDraft] = useState<string | null>(null);
  const [customCharDraft, setCustomCharDraft] = useState<string | null>(null);
  const [showFirmwareSketch, setShowFirmwareSketch] = useState(false);

  const d = q.data;
  const pct = batteryPct(d?.last_battery_voltage);
  const isBleConnected = bleState === "connected" && Boolean(connectedBleDevice);
  const isBleBusy = bleState === "connecting" || bleState === "discovering";
  const effectiveConnected = isBleConnected || Boolean(d?.connected);
  const serviceInput = customServiceDraft ?? bleConfig.serviceUuid;
  const charInput = customCharDraft ?? bleConfig.characteristicUuid;

  const toggleDemo = async (v: boolean) => {
    try {
      setUser(await api<User>("/settings", { method: "PUT", body: { demo_mode: v } }));
      qc.invalidateQueries({ queryKey: ["latest"] });
    } catch (e: any) {
      toast(e.message, "error");
    }
  };

  const handleScanToggle = async () => {
    if (bleScanning) {
      await stopBleScan();
      return;
    }
    try {
      await startBleScan();
    } catch (e: any) {
      toast(e?.message || "Could not start Bluetooth scan", "error");
    }
  };

  const handleConnect = async (dev: { id: string; name: string; rssi?: number | null }) => {
    try {
      await connectBleDevice(dev);
      if (Platform.OS === "android") {
        toast(`Connecting to ${dev.name}...`, "info");
      }
    } catch (e: any) {
      toast(e?.message || "Failed to connect over Bluetooth LE", "error");
    }
  };

  const handleReconnect = async () => {
    const ok = await reconnectSavedBleDevice();
    if (!ok) {
      toast("Saved wristband not active yet. Tap Scan for BLE wristbands.", "info");
    }
  };

  const selectPreset = async (key: BleUuidPresetKey) => {
    const preset = BLE_UUID_PRESETS.find((p) => p.key === key);
    if (!preset) return;
    if (key === "custom") {
      setCustomServiceDraft(bleConfig.serviceUuid);
      setCustomCharDraft(bleConfig.characteristicUuid);
      await setBleConfig({
        preset: "custom",
        serviceUuid: bleConfig.serviceUuid,
        characteristicUuid: bleConfig.characteristicUuid,
      });
    } else {
      setCustomServiceDraft(null);
      setCustomCharDraft(null);
      await setBleConfig({
        preset: preset.key,
        serviceUuid: preset.serviceUuid,
        characteristicUuid: preset.characteristicUuid,
      });
      toast(`BLE profile set to ${preset.label}`, "success");
    }
  };

  const saveCustomUuids = async () => {
    const svc = normalizeBleUuid(serviceInput);
    const ch = normalizeBleUuid(charInput);
    if (!isValidBleUuid(serviceInput) || !isValidBleUuid(charInput)) {
      return toast("Enter valid 16-bit (e.g. ffe0) or 128-bit GATT UUIDs", "error");
    }
    setCustomServiceDraft(svc);
    setCustomCharDraft(ch);
    await setBleConfig({ preset: "custom", serviceUuid: svc, characteristicUuid: ch });
    toast("Custom BLE GATT UUIDs saved", "success");
  };

  const activeServiceUuid = bleConfig.serviceUuid || BLE_UUID_PRESETS[0].serviceUuid;
  const activeCharUuid = bleConfig.characteristicUuid || BLE_UUID_PRESETS[0].characteristicUuid;

  const esp32Sketch = `#include <BLEDevice.h>
#include <BLEServer.h>
#include <BLEUtils.h>
#include <BLE2902.h>

#define SERVICE_UUID "${activeServiceUuid}"
#define CHAR_UUID    "${activeCharUuid}"

BLECharacteristic *pChar;
void setup() {
  BLEDevice::init("VitalLink-Band");
  BLEServer *srv = BLEDevice::createServer();
  BLEService *svc = srv->createService(SERVICE_UUID);
  pChar = svc->createCharacteristic(CHAR_UUID, BLECharacteristic::PROPERTY_NOTIFY | BLECharacteristic::PROPERTY_READ);
  pChar->addDescriptor(new BLE2902());
  svc->start();
  BLEDevice::getAdvertising()->addServiceUUID(SERVICE_UUID);
  BLEDevice::getAdvertising()->start();
}
// Notify JSON every ~2s (no Wi-Fi needed):
// {"heart_rate":72,"temperature":36.7,"spo2":98,"battery_voltage":3.92,"firmware":"vl-esp32-ble-0.1"}`;

  const statusHeadline = q.isLoading && !isBleConnected
    ? "Checking"
    : isBleConnected
      ? `Connected: ${connectedBleDevice?.name || "BLE Wristband"}`
      : bleScanning
        ? "Scanning for Bluetooth wristbands..."
        : bleState === "connecting"
          ? "Connecting via Bluetooth LE..."
          : bleState === "discovering"
            ? "Discovering GATT services..."
            : d?.connected
              ? "Wristband synced via BLE"
              : "Wristband not connected";

  return (
    <View style={s.root}>
      <StackHeader title="Wristband (Bluetooth LE)" />
      <ScrollView contentContainerStyle={{ padding: spacing.lg, paddingBottom: insets.bottom + spacing.xl }}>
        <Card testID="device-status-card" style={{ alignItems: "center", gap: spacing.sm, paddingVertical: spacing.xl }}>
          <View style={[s.ring, { borderColor: isBleConnected ? colors.success : bleScanning || isBleBusy ? colors.brandPrimary : colors.border }]}>
            <View style={[s.core, { backgroundColor: isBleConnected ? colors.successSoft : bleScanning || isBleBusy ? colors.brandTertiary : colors.surfaceTertiary }]}>
              {bleScanning || isBleBusy ? (
                <ActivityIndicator size="large" color={colors.brandPrimary} />
              ) : (
                <Icon name="bluetooth" size={36} color={isBleConnected ? colors.success : colors.muted} />
              )}
            </View>
          </View>
          <Text testID="device-connection-status" style={s.status}>{statusHeadline}</Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: spacing.xs, justifyContent: "center" }}>
            <Pill
              tone={isBleConnected ? "success" : "neutral"}
              icon="bluetooth"
              label={isBleConnected ? "Bluetooth LE Live" : "Bluetooth LE"}
            />
            <Pill
              tone={effectiveConnected ? "success" : "neutral"}
              label={
                bleLastPacketAt
                  ? `Packet ${ago(bleLastPacketAt)}`
                  : d?.last_seen
                    ? `Last sync ${ago(d.last_seen)}`
                    : "No BLE data yet"
              }
            />
            {blePacketsReceived > 0 && <Pill tone="brand" label={`${blePacketsReceived} packets`} />}
            <Pill
              tone={wsConnected ? "success" : isOnline ? "neutral" : "warning"}
              label={wsConnected ? "Backend Synced" : isOnline ? "HTTP Sync" : "Offline Local"}
            />
          </View>
          {!effectiveConnected && (
            <Text style={s.meta}>
              Data is received directly from your ESP32 over Bluetooth Low Energy — Wi-Fi is disabled for wristband telemetry.
            </Text>
          )}
        </Card>

        <View style={s.grid}>
          <Card style={s.cell} testID="device-battery">
            <Text style={s.meta}>Battery voltage</Text>
            <Text style={s.val}>{fmt(d?.last_battery_voltage, 2)} V</Text>
            <View style={s.bar}>
              <View style={[s.fill, { width: `${pct ?? 0}%`, backgroundColor: (pct ?? 0) < 20 ? colors.error : colors.success }]} />
            </View>
            <Text style={s.meta}>{pct === null ? "—" : ` ${pct}% (estimate)`}</Text>
          </Card>
          <Card style={s.cell} testID="device-firmware">
            <Text style={s.meta}>BLE Device / FW</Text>
            <Text style={s.val} numberOfLines={1}>
              {connectedBleDevice?.name || d?.ble_device_name || d?.firmware || "—"}
            </Text>
            <Text style={s.meta}>{d?.last_seen ? fmtDateTime(d.last_seen) : "Never synced"}</Text>
          </Card>
        </View>

        <SectionTitle title="Bluetooth LE Pairing & Scan" />
        <Card testID="ble-pairing-card" style={{ gap: spacing.md }}>
          {!bleCapabilities.supported && (
            <View style={s.warnBox}>
              <Icon name="alert-circle-outline" size={18} color={colors.onWarningSoft} />
              <Text style={s.warnText}>{bleCapabilities.reason || "Bluetooth LE is unavailable on this host."}</Text>
            </View>
          )}

          {bleCapabilities.supported && !bleCapabilities.bluetoothEnabled && (
            <View style={s.warnBox}>
              <Icon name="bluetooth-outline" size={18} color={colors.onWarningSoft} />
              <Text style={s.warnText}>{bleCapabilities.reason || "Turn on Bluetooth to scan for your wristband."}</Text>
            </View>
          )}

          {!!bleError && (
            <View style={s.errorBox}>
              <Icon name="warning-outline" size={18} color={colors.error} />
              <Text style={[s.meta, { color: colors.error, flex: 1 }]}>{bleError}</Text>
            </View>
          )}

          {Platform.OS === "android" && bleCapabilities.supported && !bleCapabilities.permissionsGranted && (
            <Button
              testID="ble-permission-button"
              title="Allow Bluetooth permissions"
              icon="shield-checkmark-outline"
              variant="secondary"
              onPress={async () => {
                const ok = await requestBlePermissions();
                toast(ok ? "Bluetooth permissions granted" : "Bluetooth permissions denied", ok ? "success" : "error");
              }}
            />
          )}

          {Platform.OS === "ios" && !bleCapabilities.permissionsGranted && (
            <Button
              testID="ble-ios-settings-button"
              title="Open iPhone Bluetooth Settings"
              icon="settings-outline"
              variant="secondary"
              onPress={() => Linking.openSettings()}
            />
          )}

          <View style={{ flexDirection: "row", gap: spacing.sm }}>
            <Button
              testID="ble-scan-button"
              title={bleScanning ? "Stop BLE scan" : "Scan for BLE wristbands"}
              icon={bleScanning ? "stop-circle-outline" : "bluetooth"}
              variant={bleScanning ? "secondary" : "primary"}
              style={{ flex: 1 }}
              onPress={handleScanToggle}
              disabled={!bleCapabilities.supported && Platform.OS !== "web"}
            />
            {isBleConnected && (
              <Button
                testID="ble-disconnect-button"
                title="Disconnect"
                variant="secondary"
                onPress={disconnectBleDevice}
              />
            )}
          </View>

          {Platform.OS === "web" && bleScanning && bleDevices.length === 0 && (
            <Text style={s.meta}>
              Scanning nearby Bluetooth Low Energy peripherals... Power on your ESP32 wristband so it advertises.
            </Text>
          )}

          {bleDevices.length > 0 && (
            <View style={{ gap: spacing.xs }}>
              <Text style={s.label}>Discovered Bluetooth devices ({bleDevices.length})</Text>
              {bleDevices.map((dev) => {
                const isThisConnected = connectedBleDevice?.id === dev.id;
                return (
                  <View key={dev.id} testID={`ble-device-row-${dev.id}`} style={s.deviceRow}>
                    <View style={{ flex: 1, gap: 2 }}>
                      <Text style={s.deviceRowName}>{dev.name || "Unnamed BLE Device"}</Text>
                      <Text style={s.meta} numberOfLines={1}>
                        {dev.id}
                        {dev.rssi != null ? ` · ${dev.rssi} dBm` : ""}
                      </Text>
                    </View>
                    <Button
                      testID={`ble-connect-${dev.id}`}
                      title={isThisConnected ? "Connected" : "Connect"}
                      variant={isThisConnected ? "secondary" : "primary"}
                      disabled={isThisConnected || isBleBusy}
                      style={s.connectBtn}
                      onPress={() => handleConnect(dev)}
                    />
                  </View>
                );
              })}
            </View>
          )}

          {savedBleDevice && (
            <View style={s.savedBox} testID="ble-saved-device">
              <View style={{ flexDirection: "row", alignItems: "center", gap: spacing.sm }}>
                <Icon name="watch-outline" size={20} color={colors.brandPrimary} />
                <View style={{ flex: 1 }}>
                  <Text style={s.label}>Paired: {savedBleDevice.name}</Text>
                  <Text style={s.meta} numberOfLines={1}>{savedBleDevice.id}</Text>
                </View>
                <Pressable testID="ble-forget-button" onPress={forgetSavedBleDevice} hitSlop={6}>
                  <Icon name="trash-outline" size={20} color={colors.error} />
                </Pressable>
              </View>
              <View style={s.switchRow}>
                <View style={{ flex: 1 }}>
                  <Text style={s.meta}>Auto-reconnect on app launch</Text>
                </View>
                <Switch
                  testID="ble-autoreconnect-switch"
                  value={savedBleDevice.autoReconnect}
                  onValueChange={setBleAutoReconnect}
                  trackColor={{ true: colors.brandPrimary, false: colors.border }}
                />
              </View>
              {!isBleConnected && (
                <Button
                  testID="ble-reconnect-button"
                  title="Reconnect paired wristband"
                  icon="refresh"
                  variant="secondary"
                  onPress={handleReconnect}
                  loading={isBleBusy}
                />
              )}
            </View>
          )}
        </Card>

        <SectionTitle title="BLE GATT Profile & Diagnostics" />
        <Card style={{ gap: spacing.md }}>
          <Text style={s.meta}>
            Select the BLE GATT service profile flashed on your ESP32. VitalLink automatically subscribes to matching Notify/Indicate characteristics and decodes JSON or Bluetooth SIG health packets.
          </Text>
          <View style={s.presetWrap}>
            {BLE_UUID_PRESETS.map((p) => {
              const active = bleConfig.preset === p.key;
              return (
                <Pressable
                  key={p.key}
                  testID={`ble-preset-${p.key}`}
                  onPress={() => selectPreset(p.key)}
                  style={[s.presetChip, active && s.presetChipActive]}
                >
                  <Text style={[s.presetText, active && s.presetTextActive]}>{p.label}</Text>
                </Pressable>
              );
            })}
          </View>

          {bleConfig.preset === "custom" ? (
            <View style={{ gap: spacing.xs }}>
              <Field
                testID="ble-custom-service-input"
                label="GATT Service UUID"
                value={serviceInput}
                onChangeText={setCustomServiceDraft}
                placeholder="4fafc201-1fb5-459e-8fcc-c5c9c331914b"
                autoCapitalize="none"
              />
              <Field
                testID="ble-custom-char-input"
                label="Telemetry Characteristic UUID (Notify/Read)"
                value={charInput}
                onChangeText={setCustomCharDraft}
                placeholder="beb5483e-36e1-4688-b7f5-ea07361b26a8"
                autoCapitalize="none"
              />
              <Button testID="ble-save-uuids-button" title="Save custom UUIDs" variant="secondary" onPress={saveCustomUuids} />
            </View>
          ) : (
            <View style={s.uuidBox}>
              <Text style={s.meta}>Service UUID: {activeServiceUuid}</Text>
              <Text style={s.meta}>Char UUID: {activeCharUuid}</Text>
            </View>
          )}

          {bleLastRawPreview && (
            <View style={{ gap: 4 }}>
              <Text style={s.label}>Last BLE packet decoded</Text>
              <Text testID="ble-last-packet" selectable style={s.code}>{bleLastRawPreview}</Text>
            </View>
          )}

          {bleServices.length > 0 && (
            <View style={{ gap: 4 }}>
              <Text style={s.label}>Discovered GATT Services ({bleServices.length})</Text>
              {bleServices.slice(0, 6).map((svc) => (
                <Text key={svc.uuid} style={s.meta} numberOfLines={2}>
                  • {svc.uuid} ({svc.characteristics.map((c) => `${c.uuid.slice(0, 8)}[${c.canNotify ? "N" : ""}${c.canIndicate ? "I" : ""}${c.canRead ? "R" : ""}]`).join(", ")})
                </Text>
              ))}
            </View>
          )}
        </Card>

        <SectionTitle title="Demo mode (strictly separate)" />
        <Card style={s.switchRow}>
          <View style={{ flex: 1 }}>
            <Text style={s.label}>Show simulated preview readings</Text>
            <Text style={s.meta}>Preview-only chart data when no BLE wristband is connected. Demo readings NEVER trigger real alerts, push, SMS, calls, or hospital emails.</Text>
          </View>
          <Switch testID="device-demo-switch" value={user?.demo_mode ?? true} onValueChange={toggleDemo} trackColor={{ true: colors.brandPrimary, false: colors.border }} />
        </Card>

        <SectionTitle title="ESP32 BLE Firmware Setup" />
        <Card style={{ gap: spacing.md }}>
          <Text style={s.meta}>
            Flash your ESP32 to advertise over Bluetooth Low Energy (BLE GATT) and notify JSON packets every 1–3 seconds. Wi-Fi is not used on the wristband.
          </Text>
          <Text style={s.label}>BLE Notification Payload (UTF-8 JSON)</Text>
          <Text testID="ble-payload-format" selectable style={s.code}>
            {'{"heart_rate": 72, "temperature": 36.7,\n "spo2": 98, "battery_voltage": 3.92,\n "firmware": "vl-esp32-ble-0.1"}'}
          </Text>
          <Button
            testID="ble-toggle-sketch-button"
            title={showFirmwareSketch ? "Hide ESP32 BLE Arduino sketch" : "Show ESP32 BLE Arduino sketch"}
            icon="code-slash-outline"
            variant="secondary"
            onPress={() => setShowFirmwareSketch((v) => !v)}
          />
          {showFirmwareSketch && (
            <Text testID="ble-esp32-sketch" selectable style={s.code}>{esp32Sketch}</Text>
          )}
        </Card>
        <Disclaimer />
      </ScrollView>
    </View>
  );
}

const useStyles = makeStyles((c) => ({
  root: { flex: 1, backgroundColor: c.surface },
  ring: { width: 112, height: 112, borderRadius: 56, borderWidth: 3, alignItems: "center", justifyContent: "center" },
  core: { width: 88, height: 88, borderRadius: 44, alignItems: "center", justifyContent: "center" },
  status: { fontSize: 20, fontWeight: "800", color: c.onSurface, marginTop: spacing.sm, textAlign: "center" },
  meta: { fontSize: 13, color: c.muted, lineHeight: 18 },
  grid: { flexDirection: "row", gap: spacing.md, marginTop: spacing.md },
  cell: { flex: 1, gap: 6 },
  val: { fontSize: 22, fontWeight: "800", color: c.onSurface },
  bar: { height: 6, borderRadius: 3, backgroundColor: c.surfaceTertiary, overflow: "hidden" },
  fill: { height: 6, borderRadius: 3 },
  switchRow: { flexDirection: "row", alignItems: "center", gap: spacing.md },
  label: { fontSize: 15, fontWeight: "700", color: c.onSurface },
  code: { fontFamily: "monospace", fontSize: 12, color: c.onSurfaceInverse, backgroundColor: c.surfaceInverse, padding: spacing.md, borderRadius: radius.md, lineHeight: 18 },
  warnBox: { flexDirection: "row", alignItems: "center", gap: spacing.sm, padding: spacing.md, borderRadius: radius.md, backgroundColor: c.warningSoft },
  warnText: { flex: 1, fontSize: 12, lineHeight: 17, fontWeight: "600", color: c.onWarningSoft },
  errorBox: { flexDirection: "row", alignItems: "center", gap: spacing.sm, padding: spacing.md, borderRadius: radius.md, backgroundColor: c.errorSoft },
  deviceRow: { flexDirection: "row", alignItems: "center", gap: spacing.sm, padding: spacing.sm, borderRadius: radius.md, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface },
  deviceRowName: { fontSize: 14, fontWeight: "700", color: c.onSurface },
  connectBtn: { minHeight: 36, paddingHorizontal: spacing.md },
  savedBox: { gap: spacing.sm, padding: spacing.md, borderRadius: radius.md, backgroundColor: c.surfaceTertiary },
  presetWrap: { flexDirection: "row", flexWrap: "wrap", gap: spacing.xs },
  presetChip: { paddingHorizontal: 12, paddingVertical: 8, borderRadius: radius.pill, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface },
  presetChipActive: { backgroundColor: c.brandPrimary, borderColor: c.brandPrimary },
  presetText: { fontSize: 12, fontWeight: "700", color: c.onSurfaceTertiary },
  presetTextActive: { color: c.onBrandPrimary },
  uuidBox: { padding: spacing.sm, borderRadius: radius.md, backgroundColor: c.surfaceTertiary, gap: 2 },
}));
