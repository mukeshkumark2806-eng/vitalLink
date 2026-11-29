import CoreBluetooth
import ExpoModulesCore
import Foundation

public class VitalLinkBleModule: Module, CBCentralManagerDelegate, CBPeripheralDelegate {
  private var centralManager: CBCentralManager?
  private var discoveredPeripherals: [String: CBPeripheral] = [:]
  private var connectedPeripheral: CBPeripheral?
  private var currentDeviceId: String?
  private var currentDeviceName: String?
  private var currentState: String = "disconnected"
  private var preferredServiceUuid: String?
  private var preferredCharUuid: String?

  private var isScanning = false
  private var scanTimeoutWorkItem: DispatchWorkItem?
  private var pendingScanPromise: Promise?
  private var pendingConnect: (address: String, prefSvc: String?, prefChar: String?)?
  private var pendingServiceDiscoveries = 0
  private var discoveredServicesSummary: [[String: Any]] = []

  private static let genericAccessUuid = "00001800-0000-1000-8000-00805f9b34fb"
  private static let genericAttrUuid = "00001801-0000-1000-8000-00805f9b34fb"
  private static let knownTelemetryChars: Set<String> = [
    "beb5483e-36e1-4688-b7f5-ea07361b26a8",
    "7b180002-a1c2-4d3e-8f4a-1b2c3d4e5f00",
    "6e400003-b5a3-f393-e0a9-e50e24dcca9e",
    "0000ffe1-0000-1000-8000-00805f9b34fb",
    "00002a37-0000-1000-8000-00805f9b34fb",
    "00002a1c-0000-1000-8000-00805f9b34fb",
    "00002a5e-0000-1000-8000-00805f9b34fb",
    "00002a5f-0000-1000-8000-00805f9b34fb",
    "00002a19-0000-1000-8000-00805f9b34fb",
  ]

  public func definition() -> ModuleDefinition {
    Name("VitalLinkBle")

    Events(
      "onDeviceFound",
      "onScanStateChange",
      "onConnectionStateChange",
      "onServicesDiscovered",
      "onCharacteristicData"
    )

    Function("isBleHardwarePresent") {
      if let mgr = self.centralManager {
        return mgr.state != .unsupported
      }
      return true
    }

    Function("isBluetoothEnabled") {
      guard let mgr = self.centralManager else {
        return true
      }
      return mgr.state == .poweredOn || mgr.state == .unknown || mgr.state == .resetting
    }

    Function("hasBlePermissions") {
      let auth = CBManager.authorization
      return auth != .denied && auth != .restricted
    }

    Function("getConnectionState") {
      return [
        "state": self.currentState,
        "deviceId": self.currentDeviceId as Any,
        "deviceName": self.currentDeviceName as Any,
      ]
    }

    AsyncFunction("startScan") { (_: [String]?, promise: Promise) in
      self.startScanImpl(promise: promise)
    }.runOnQueue(.main)

    AsyncFunction("stopScan") {
      self.stopScanImpl(errorMsg: nil)
      return ["scanning": false]
    }.runOnQueue(.main)

    AsyncFunction("connect") { (address: String, prefSvc: String?, prefChar: String?) in
      try self.connectImpl(address: address, prefSvc: prefSvc, prefChar: prefChar)
      return ["started": true]
    }.runOnQueue(.main)

    AsyncFunction("disconnect") {
      self.closePeripheral(finalState: "disconnected", errorMsg: nil)
      return ["disconnected": true]
    }.runOnQueue(.main)

    AsyncFunction("readCharacteristic") { (serviceUuid: String, charUuid: String) in
      return try self.readCharacteristicImpl(serviceUuid: serviceUuid, charUuid: charUuid)
    }.runOnQueue(.main)

    OnDestroy {
      DispatchQueue.main.async {
        self.stopScanImpl(errorMsg: nil)
        self.closePeripheral(finalState: "disconnected", errorMsg: nil)
      }
    }
  }

  private func ensureCentralManager() -> CBCentralManager {
    if let existing = centralManager {
      return existing
    }
    let mgr = CBCentralManager(
      delegate: self,
      queue: .main,
      options: [CBCentralManagerOptionShowPowerAlertKey: true]
    )
    centralManager = mgr
    return mgr
  }

  private func normalizeUuid(_ raw: String?) -> String? {
    guard let clean = raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !clean.isEmpty else {
      return nil
    }
    if clean.count == 4, clean.allSatisfy({ ("0"..."9").contains($0) || ("a"..."f").contains($0) }) {
      return "0000\(clean)-0000-1000-8000-00805f9b34fb"
    }
    return clean
  }

  private func stateErrorMessage(for state: CBManagerState) -> String? {
    switch state {
    case .poweredOff:
      return "Bluetooth is turned off. Enable Bluetooth in iPhone Settings or Control Center."
    case .unauthorized:
      return "Bluetooth permission denied. Allow VitalLink in iPhone Settings → Privacy & Security → Bluetooth."
    case .unsupported:
      return "Bluetooth Low Energy is unsupported on this device."
    default:
      return nil
    }
  }

  private func startScanImpl(promise: Promise) {
    let mgr = ensureCentralManager()
    if let err = stateErrorMessage(for: mgr.state) {
      promise.reject("BLE_UNAVAILABLE", err)
      return
    }
    if mgr.state == .unknown || mgr.state == .resetting {
      pendingScanPromise?.reject("BLE_SCAN_REPLACED", "Superseded by a new scan request")
      pendingScanPromise = promise
      return
    }
    beginScanning(with: mgr, promise: promise)
  }

  private func beginScanning(with mgr: CBCentralManager, promise: Promise) {
    stopScanImpl(errorMsg: nil)
    discoveredPeripherals.removeAll()
    isScanning = true
    mgr.scanForPeripherals(withServices: nil, options: [CBCentralManagerScanOptionAllowDuplicatesKey: false])
    sendEvent("onScanStateChange", ["scanning": true])

    let work = DispatchWorkItem { [weak self] in
      self?.stopScanImpl(errorMsg: nil)
    }
    scanTimeoutWorkItem = work
    DispatchQueue.main.asyncAfter(deadline: .now() + 15.0, execute: work)
    promise.resolve(["scanning": true])
  }

  private func stopScanImpl(errorMsg: String?) {
    scanTimeoutWorkItem?.cancel()
    scanTimeoutWorkItem = nil

    if let mgr = centralManager, mgr.state == .poweredOn, mgr.isScanning {
      mgr.stopScan()
    }

    if isScanning || errorMsg != nil {
      isScanning = false
      var payload: [String: Any] = ["scanning": false]
      if let errorMsg {
        payload["error"] = errorMsg
      }
      sendEvent("onScanStateChange", payload)
    }
  }

  private func connectImpl(address: String, prefSvc: String?, prefChar: String?) throws {
    let mgr = ensureCentralManager()
    if let err = stateErrorMessage(for: mgr.state) {
      throw NSError(domain: "VitalLinkBle", code: 1, userInfo: [NSLocalizedDescriptionKey: err])
    }

    stopScanImpl(errorMsg: nil)
    closePeripheral(finalState: "disconnected", errorMsg: nil)

    let cleanAddr = address.trimmingCharacters(in: .whitespacesAndNewlines)
    preferredServiceUuid = normalizeUuid(prefSvc)
    preferredCharUuid = normalizeUuid(prefChar)

    if mgr.state == .unknown || mgr.state == .resetting {
      pendingConnect = (cleanAddr, prefSvc, prefChar)
      currentDeviceId = cleanAddr
      currentDeviceName = cleanAddr
      emitConnectionState("connecting", errorMsg: nil)
      return
    }

    let peripheral: CBPeripheral?
    if let cached = discoveredPeripherals[cleanAddr] {
      peripheral = cached
    } else if let uuid = UUID(uuidString: cleanAddr) {
      peripheral = mgr.retrievePeripherals(withIdentifiers: [uuid]).first
    } else {
      peripheral = nil
    }

    guard let target = peripheral else {
      throw NSError(
        domain: "VitalLinkBle",
        code: 2,
        userInfo: [NSLocalizedDescriptionKey: "BLE wristband not found yet. Tap Scan for BLE wristbands first."]
      )
    }

    discoveredPeripherals[target.identifier.uuidString] = target
    connectedPeripheral = target
    target.delegate = self
    currentDeviceId = target.identifier.uuidString
    currentDeviceName = target.name ?? cleanAddr
    emitConnectionState("connecting", errorMsg: nil)
    mgr.connect(target, options: nil)
  }

  private func closePeripheral(finalState: String, errorMsg: String?) {
    pendingConnect = nil
    pendingServiceDiscoveries = 0
    discoveredServicesSummary.removeAll()

    if let peripheral = connectedPeripheral, let mgr = centralManager {
      peripheral.delegate = nil
      if peripheral.state == .connected || peripheral.state == .connecting {
        mgr.cancelPeripheralConnection(peripheral)
      }
    }
    connectedPeripheral = nil

    if currentState != finalState || errorMsg != nil {
      emitConnectionState(finalState, errorMsg: errorMsg)
    }
    currentDeviceId = nil
    currentDeviceName = nil
  }

  private func emitConnectionState(_ state: String, errorMsg: String?) {
    currentState = state
    var payload: [String: Any] = [
      "state": state,
      "deviceId": currentDeviceId ?? "",
    ]
    if let currentDeviceName {
      payload["deviceName"] = currentDeviceName
    }
    if let errorMsg {
      payload["error"] = errorMsg
    }
    sendEvent("onConnectionStateChange", payload)
  }

  private func readCharacteristicImpl(serviceUuid: String, charUuid: String) throws -> [String: Any] {
    guard let peripheral = connectedPeripheral, peripheral.state == .connected else {
      throw NSError(domain: "VitalLinkBle", code: 3, userInfo: [NSLocalizedDescriptionKey: "No BLE wristband connected"])
    }
    guard let normSvc = normalizeUuid(serviceUuid), let normChar = normalizeUuid(charUuid) else {
      throw NSError(domain: "VitalLinkBle", code: 4, userInfo: [NSLocalizedDescriptionKey: "Invalid GATT UUID"])
    }
    guard let service = peripheral.services?.first(where: { normalizeUuid($0.uuid.uuidString) == normSvc }) else {
      throw NSError(domain: "VitalLinkBle", code: 5, userInfo: [NSLocalizedDescriptionKey: "BLE service not found"])
    }
    guard let ch = service.characteristics?.first(where: { normalizeUuid($0.uuid.uuidString) == normChar }) else {
      throw NSError(domain: "VitalLinkBle", code: 6, userInfo: [NSLocalizedDescriptionKey: "BLE characteristic not found"])
    }
    peripheral.readValue(for: ch)
    return ["requested": true]
  }

  // MARK: - CBCentralManagerDelegate

  public func centralManagerDidUpdateState(_ central: CBCentralManager) {
    if central.state == .poweredOn {
      if let promise = pendingScanPromise {
        pendingScanPromise = nil
        beginScanning(with: central, promise: promise)
      }
      if let req = pendingConnect {
        pendingConnect = nil
        do {
          try connectImpl(address: req.address, prefSvc: req.prefSvc, prefChar: req.prefChar)
        } catch {
          closePeripheral(finalState: "error", errorMsg: error.localizedDescription)
        }
      }
      return
    }

    if let err = stateErrorMessage(for: central.state) {
      if let promise = pendingScanPromise {
        pendingScanPromise = nil
        promise.reject("BLE_UNAVAILABLE", err)
      }
      if isScanning {
        stopScanImpl(errorMsg: err)
      }
      if connectedPeripheral != nil || pendingConnect != nil {
        closePeripheral(finalState: "error", errorMsg: err)
      }
    }
  }

  public func centralManager(
    _ central: CBCentralManager,
    didDiscover peripheral: CBPeripheral,
    advertisementData: [String: Any],
    rssi RSSI: NSNumber
  ) {
    let id = peripheral.identifier.uuidString
    discoveredPeripherals[id] = peripheral
    let advName = advertisementData[CBAdvertisementDataLocalNameKey] as? String
    let name = advName ?? peripheral.name ?? "Unnamed BLE Device"
    let advUuids = (advertisementData[CBAdvertisementDataServiceUUIDsKey] as? [CBUUID])?
      .compactMap { normalizeUuid($0.uuidString) } ?? []

    sendEvent("onDeviceFound", [
      "id": id,
      "name": name,
      "rssi": RSSI.intValue,
      "serviceUuids": advUuids,
    ])
  }

  public func centralManager(_ central: CBCentralManager, didConnect peripheral: CBPeripheral) {
    guard peripheral === connectedPeripheral else { return }
    currentDeviceName = peripheral.name ?? currentDeviceName ?? peripheral.identifier.uuidString
    pendingServiceDiscoveries = 0
    discoveredServicesSummary.removeAll()
    emitConnectionState("discovering", errorMsg: nil)
    peripheral.discoverServices(nil)
  }

  public func centralManager(_ central: CBCentralManager, didFailToConnect peripheral: CBPeripheral, error: Error?) {
    guard peripheral === connectedPeripheral else { return }
    closePeripheral(finalState: "error", errorMsg: error?.localizedDescription ?? "Failed to connect to BLE wristband")
  }

  public func centralManager(_ central: CBCentralManager, didDisconnectPeripheral peripheral: CBPeripheral, error: Error?) {
    guard peripheral === connectedPeripheral else { return }
    closePeripheral(
      finalState: error != nil ? "error" : "disconnected",
      errorMsg: error?.localizedDescription
    )
  }

  // MARK: - CBPeripheralDelegate

  public func peripheral(_ peripheral: CBPeripheral, didDiscoverServices error: Error?) {
    guard peripheral === connectedPeripheral else { return }
    if let error {
      closePeripheral(finalState: "error", errorMsg: "Service discovery failed: \(error.localizedDescription)")
      return
    }
    let services = peripheral.services ?? []
    if services.isEmpty {
      sendEvent("onServicesDiscovered", ["deviceId": peripheral.identifier.uuidString, "services": []])
      emitConnectionState("connected", errorMsg: nil)
      return
    }
    pendingServiceDiscoveries = services.count
    for svc in services {
      peripheral.discoverCharacteristics(nil, for: svc)
    }
  }

  public func peripheral(_ peripheral: CBPeripheral, didDiscoverCharacteristicsFor service: CBService, error: Error?) {
    guard peripheral === connectedPeripheral else { return }
    let svcUuid = normalizeUuid(service.uuid.uuidString) ?? service.uuid.uuidString.lowercased()
    var charInfos: [[String: Any]] = []

    if error == nil {
      for ch in service.characteristics ?? [] {
        let charUuid = normalizeUuid(ch.uuid.uuidString) ?? ch.uuid.uuidString.lowercased()
        let props = ch.properties
        let canRead = props.contains(.read)
        let canNotify = props.contains(.notify)
        let canIndicate = props.contains(.indicate)
        let canWrite = props.contains(.write) || props.contains(.writeWithoutResponse)
        charInfos.append([
          "uuid": charUuid,
          "canRead": canRead,
          "canNotify": canNotify,
          "canIndicate": canIndicate,
          "canWrite": canWrite,
        ])
      }
    }

    discoveredServicesSummary.append([
      "uuid": svcUuid,
      "characteristics": charInfos,
    ])

    pendingServiceDiscoveries -= 1
    if pendingServiceDiscoveries <= 0 {
      finalizeDiscoveryAndSubscribe(for: peripheral)
    }
  }

  private func finalizeDiscoveryAndSubscribe(for peripheral: CBPeripheral) {
    sendEvent("onServicesDiscovered", [
      "deviceId": peripheral.identifier.uuidString,
      "services": discoveredServicesSummary,
    ])

    var prioritized: [CBCharacteristic] = []
    var secondary: [CBCharacteristic] = []

    for svc in peripheral.services ?? [] {
      let svcUuid = normalizeUuid(svc.uuid.uuidString) ?? svc.uuid.uuidString.lowercased()
      let isGeneric = svcUuid == Self.genericAccessUuid || svcUuid == Self.genericAttrUuid
      for ch in svc.characteristics ?? [] {
        let charUuid = normalizeUuid(ch.uuid.uuidString) ?? ch.uuid.uuidString.lowercased()
        let canNotify = ch.properties.contains(.notify) || ch.properties.contains(.indicate)
        guard canNotify else { continue }

        let matchesPref = preferredCharUuid != nil && charUuid == preferredCharUuid &&
          (preferredServiceUuid == nil || svcUuid == preferredServiceUuid)
        if matchesPref || Self.knownTelemetryChars.contains(charUuid) {
          prioritized.append(ch)
        } else if !isGeneric {
          secondary.append(ch)
        }
      }
    }

    let targets = prioritized.isEmpty ? secondary : prioritized
    for ch in targets {
      peripheral.setNotifyValue(true, for: ch)
    }

    emitConnectionState("connected", errorMsg: nil)
  }

  public func peripheral(_ peripheral: CBPeripheral, didUpdateValueFor characteristic: CBCharacteristic, error: Error?) {
    guard peripheral === connectedPeripheral, error == nil, let data = characteristic.value else { return }
    let svcUuid = normalizeUuid(characteristic.service?.uuid.uuidString) ?? ""
    let charUuid = normalizeUuid(characteristic.uuid.uuidString) ?? ""
    let b64 = data.base64EncodedString()
    let utf8 = String(data: data, encoding: .utf8) ?? ""
    let bytes = data.map { Int($0) }

    sendEvent("onCharacteristicData", [
      "deviceId": peripheral.identifier.uuidString,
      "serviceUuid": svcUuid,
      "characteristicUuid": charUuid,
      "base64": b64,
      "utf8": utf8,
      "bytes": bytes,
    ])
  }
}
