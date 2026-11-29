package expo.modules.vitallinkble

import android.Manifest
import android.annotation.SuppressLint
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothGatt
import android.bluetooth.BluetoothGattCallback
import android.bluetooth.BluetoothGattCharacteristic
import android.bluetooth.BluetoothGattDescriptor
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothProfile
import android.bluetooth.le.BluetoothLeScanner
import android.bluetooth.le.ScanCallback
import android.bluetooth.le.ScanResult
import android.bluetooth.le.ScanSettings
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Base64
import androidx.core.content.ContextCompat
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.util.ArrayDeque
import java.util.Locale
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean

class VitalLinkBleModule : Module() {
  private val context: Context
    get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()

  private val mainHandler = Handler(Looper.getMainLooper())
  private var activeScanner: BluetoothLeScanner? = null
  private var activeScanCallback: ScanCallback? = null
  private var isScanning = false
  private var scanTimeoutRunnable: Runnable? = null

  private var activeGatt: BluetoothGatt? = null
  private var currentDeviceId: String? = null
  private var currentDeviceName: String? = null
  private var currentState: String = "disconnected"
  private var preferredServiceUuid: String? = null
  private var preferredCharUuid: String? = null
  private val servicesDiscoveryStarted = AtomicBoolean(false)
  private var mtuFallbackRunnable: Runnable? = null

  private val notifyQueue = ArrayDeque<BluetoothGattCharacteristic>()
  private var writingDescriptor = false

  companion object {
    private val CCCD_UUID: UUID = UUID.fromString("00002902-0000-1000-8000-00805f9b34fb")
    private const val GENERIC_ACCESS_UUID = "00001800-0000-1000-8000-00805f9b34fb"
    private const val GENERIC_ATTR_UUID = "00001801-0000-1000-8000-00805f9b34fb"
    private val KNOWN_TELEMETRY_CHARS = setOf(
      "beb5483e-36e1-4688-b7f5-ea07361b26a8",
      "7b180002-a1c2-4d3e-8f4a-1b2c3d4e5f00",
      "6e400003-b5a3-f393-e0a9-e50e24dcca9e",
      "0000ffe1-0000-1000-8000-00805f9b34fb",
      "00002a37-0000-1000-8000-00805f9b34fb",
      "00002a1c-0000-1000-8000-00805f9b34fb",
      "00002a5e-0000-1000-8000-00805f9b34fb",
      "00002a5f-0000-1000-8000-00805f9b34fb",
      "00002a19-0000-1000-8000-00805f9b34fb",
    )
    private const val SCAN_TIMEOUT_MS = 15000L
  }

  override fun definition() = ModuleDefinition {
    Name("VitalLinkBle")

    Events(
      "onDeviceFound",
      "onScanStateChange",
      "onConnectionStateChange",
      "onServicesDiscovered",
      "onCharacteristicData",
    )

    Function("isBleHardwarePresent") {
      context.packageManager.hasSystemFeature(PackageManager.FEATURE_BLUETOOTH_LE)
    }

    Function("isBluetoothEnabled") {
      getBluetoothAdapter()?.isEnabled == true
    }

    Function("hasBlePermissions") {
      checkBlePermissions()
    }

    Function("getConnectionState") {
      mapOf(
        "state" to currentState,
        "deviceId" to currentDeviceId,
        "deviceName" to currentDeviceName,
      )
    }

    AsyncFunction("startScan") { _: List<String>? ->
      startScanImpl()
    }

    AsyncFunction("stopScan") {
      stopScanImpl(null)
      mapOf("scanning" to false)
    }

    AsyncFunction("connect") { address: String, prefSvc: String?, prefChar: String? ->
      connectImpl(address, prefSvc, prefChar)
    }

    AsyncFunction("disconnect") {
      disconnectImpl()
      mapOf("disconnected" to true)
    }

    AsyncFunction("readCharacteristic") { serviceUuid: String, charUuid: String ->
      readCharacteristicImpl(serviceUuid, charUuid)
    }

    OnDestroy {
      mainHandler.post {
        stopScanImpl(null)
        closeGattInternal("disconnected", null)
      }
    }
  }

  private fun getBluetoothAdapter(): BluetoothAdapter? {
    val manager = context.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager
    return manager?.adapter
  }

  private fun checkBlePermissions(): Boolean {
    return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      ContextCompat.checkSelfPermission(context, Manifest.permission.BLUETOOTH_SCAN) == PackageManager.PERMISSION_GRANTED &&
        ContextCompat.checkSelfPermission(context, Manifest.permission.BLUETOOTH_CONNECT) == PackageManager.PERMISSION_GRANTED
    } else {
      ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
    }
  }

  private fun normalizeUuid(raw: String?): String? {
    val clean = raw?.trim()?.lowercase(Locale.ROOT) ?: return null
    if (clean.isEmpty()) return null
    return if (clean.length == 4 && clean.all { it in '0'..'9' || it in 'a'..'f' }) {
      "0000$clean-0000-1000-8000-00805f9b34fb"
    } else {
      clean
    }
  }

  @SuppressLint("MissingPermission")
  private fun startScanImpl(): Map<String, Any> {
    if (!context.packageManager.hasSystemFeature(PackageManager.FEATURE_BLUETOOTH_LE)) {
      throw IllegalStateException("Bluetooth Low Energy hardware is unavailable on this device")
    }
    if (!checkBlePermissions()) {
      throw SecurityException("Bluetooth permissions are not granted")
    }
    val adapter = getBluetoothAdapter() ?: throw IllegalStateException("Bluetooth adapter unavailable")
    if (!adapter.isEnabled) {
      throw IllegalStateException("Bluetooth is turned off. Enable Bluetooth on your phone and try again.")
    }
    val scanner = adapter.bluetoothLeScanner ?: throw IllegalStateException("BLE scanner unavailable")

    stopScanImpl(null)

    val callback = object : ScanCallback() {
      override fun onScanResult(callbackType: Int, result: ScanResult) {
        emitScanResult(result)
      }

      override fun onBatchScanResults(results: MutableList<ScanResult>) {
        for (r in results) {
          emitScanResult(r)
        }
      }

      override fun onScanFailed(errorCode: Int) {
        stopScanImpl("BLE scan failed (code $errorCode)")
      }
    }

    val settings = ScanSettings.Builder()
      .setScanMode(ScanSettings.SCAN_MODE_LOW_LATENCY)
      .build()

    activeScanner = scanner
    activeScanCallback = callback
    isScanning = true
    scanner.startScan(null, settings, callback)

    sendEvent("onScanStateChange", mapOf("scanning" to true))

    val timeout = Runnable { stopScanImpl(null) }
    scanTimeoutRunnable = timeout
    mainHandler.postDelayed(timeout, SCAN_TIMEOUT_MS)

    return mapOf("scanning" to true)
  }

  @SuppressLint("MissingPermission")
  private fun emitScanResult(result: ScanResult) {
    val device = result.device ?: return
    val name = try {
      result.scanRecord?.deviceName ?: device.name ?: "Unnamed BLE Device"
    } catch (_: SecurityException) {
      result.scanRecord?.deviceName ?: "Unnamed BLE Device"
    }
    val svcUuids = result.scanRecord?.serviceUuids?.map { it.uuid.toString().lowercase(Locale.ROOT) } ?: emptyList()
    sendEvent(
      "onDeviceFound",
      mapOf(
        "id" to device.address,
        "name" to name,
        "rssi" to result.rssi,
        "serviceUuids" to svcUuids,
      )
    )
  }

  @SuppressLint("MissingPermission")
  private fun stopScanImpl(errorMsg: String?) {
    scanTimeoutRunnable?.let { mainHandler.removeCallbacks(it) }
    scanTimeoutRunnable = null

    val scanner = activeScanner
    val cb = activeScanCallback
    activeScanner = null
    activeScanCallback = null

    if (scanner != null && cb != null && checkBlePermissions()) {
      try {
        scanner.stopScan(cb)
      } catch (_: Exception) {
      }
    }

    if (isScanning || errorMsg != null) {
      isScanning = false
      val payload = mutableMapOf<String, Any>("scanning" to false)
      if (errorMsg != null) {
        payload["error"] = errorMsg
      }
      sendEvent("onScanStateChange", payload)
    }
  }

  @SuppressLint("MissingPermission")
  private fun connectImpl(address: String, prefSvc: String?, prefChar: String?): Map<String, Any> {
    if (!checkBlePermissions()) {
      throw SecurityException("Bluetooth permissions are not granted")
    }
    val adapter = getBluetoothAdapter() ?: throw IllegalStateException("Bluetooth adapter unavailable")
    if (!adapter.isEnabled) {
      throw IllegalStateException("Bluetooth is turned off")
    }

    stopScanImpl(null)
    closeGattInternal("disconnected", null)

    val cleanAddr = address.trim()
    val device: BluetoothDevice = adapter.getRemoteDevice(cleanAddr)
    preferredServiceUuid = normalizeUuid(prefSvc)
    preferredCharUuid = normalizeUuid(prefChar)
    currentDeviceId = device.address
    currentDeviceName = try {
      device.name ?: cleanAddr
    } catch (_: SecurityException) {
      cleanAddr
    }
    currentState = "connecting"
    servicesDiscoveryStarted.set(false)
    notifyQueue.clear()
    writingDescriptor = false

    emitConnectionState("connecting", null)

    val gatt = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
      device.connectGatt(context, false, gattCallback, BluetoothDevice.TRANSPORT_LE)
    } else {
      @Suppress("DEPRECATION")
      device.connectGatt(context, false, gattCallback)
    }
    activeGatt = gatt
    return mapOf("started" to true)
  }

  @SuppressLint("MissingPermission")
  private fun disconnectImpl() {
    closeGattInternal("disconnected", null)
  }

  @SuppressLint("MissingPermission")
  private fun closeGattInternal(finalState: String, errorMsg: String?) {
    mtuFallbackRunnable?.let { mainHandler.removeCallbacks(it) }
    mtuFallbackRunnable = null
    notifyQueue.clear()
    writingDescriptor = false

    val gatt = activeGatt
    activeGatt = null
    if (gatt != null) {
      try {
        gatt.disconnect()
      } catch (_: Exception) {
      }
      try {
        gatt.close()
      } catch (_: Exception) {
      }
    }

    if (currentState != finalState || errorMsg != null) {
      currentState = finalState
      emitConnectionState(finalState, errorMsg)
    }
    currentDeviceId = null
    currentDeviceName = null
  }

  private fun emitConnectionState(state: String, errorMsg: String?) {
    currentState = state
    val map = mutableMapOf<String, Any>(
      "state" to state,
      "deviceId" to (currentDeviceId ?: ""),
    )
    currentDeviceName?.let { map["deviceName"] = it }
    errorMsg?.let { map["error"] = it }
    sendEvent("onConnectionStateChange", map)
  }

  @SuppressLint("MissingPermission")
  private fun beginServiceDiscovery(gatt: BluetoothGatt) {
    if (!servicesDiscoveryStarted.compareAndSet(false, true)) return
    mtuFallbackRunnable?.let { mainHandler.removeCallbacks(it) }
    mtuFallbackRunnable = null
    mainHandler.post {
      if (activeGatt !== gatt) return@post
      val ok = try {
        gatt.discoverServices()
      } catch (_: Exception) {
        false
      }
      if (!ok) {
        closeGattInternal("error", "Failed to start GATT service discovery")
      }
    }
  }

  @SuppressLint("MissingPermission")
  private fun processNextDescriptorWrite(gatt: BluetoothGatt) {
    if (activeGatt !== gatt || writingDescriptor) return
    while (notifyQueue.isNotEmpty()) {
      val ch = notifyQueue.pollFirst() ?: continue
      val props = ch.properties
      val supportsNotify = (props and BluetoothGattCharacteristic.PROPERTY_NOTIFY) != 0
      val supportsIndicate = (props and BluetoothGattCharacteristic.PROPERTY_INDICATE) != 0
      if (!supportsNotify && !supportsIndicate) continue

      gatt.setCharacteristicNotification(ch, true)
      val cccd = ch.getDescriptor(CCCD_UUID) ?: continue
      val value = if (supportsNotify) {
        BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE
      } else {
        BluetoothGattDescriptor.ENABLE_INDICATION_VALUE
      }

      writingDescriptor = true
      val started = try {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
          gatt.writeDescriptor(cccd, value) == BluetoothGatt.GATT_SUCCESS
        } else {
          @Suppress("DEPRECATION")
          cccd.value = value
          @Suppress("DEPRECATION")
          gatt.writeDescriptor(cccd)
        }
      } catch (_: Exception) {
        false
      }
      if (started) {
        return
      }
      writingDescriptor = false
    }

    if (currentState != "connected") {
      emitConnectionState("connected", null)
    }
  }

  @SuppressLint("MissingPermission")
  private fun readCharacteristicImpl(serviceUuid: String, charUuid: String): Map<String, Any> {
    val gatt = activeGatt ?: throw IllegalStateException("No BLE wristband connected")
    val normSvc = normalizeUuid(serviceUuid) ?: throw IllegalArgumentException("Invalid service UUID")
    val normChar = normalizeUuid(charUuid) ?: throw IllegalArgumentException("Invalid characteristic UUID")
    val svc = gatt.services.firstOrNull { it.uuid.toString().lowercase(Locale.ROOT) == normSvc }
      ?: throw IllegalStateException("BLE service not found")
    val ch = svc.characteristics.firstOrNull { it.uuid.toString().lowercase(Locale.ROOT) == normChar }
      ?: throw IllegalStateException("BLE characteristic not found")
    val ok = gatt.readCharacteristic(ch)
    return mapOf("requested" to ok)
  }

  private fun emitCharacteristicBytes(characteristic: BluetoothGattCharacteristic, value: ByteArray) {
    val deviceId = currentDeviceId ?: return
    val svcUuid = characteristic.service?.uuid?.toString()?.lowercase(Locale.ROOT) ?: ""
    val charUuid = characteristic.uuid.toString().lowercase(Locale.ROOT)
    val b64 = Base64.encodeToString(value, Base64.NO_WRAP)
    val utf8 = String(value, Charsets.UTF_8)
    val ints = value.map { it.toInt() and 0xFF }
    sendEvent(
      "onCharacteristicData",
      mapOf(
        "deviceId" to deviceId,
        "serviceUuid" to svcUuid,
        "characteristicUuid" to charUuid,
        "base64" to b64,
        "utf8" to utf8,
        "bytes" to ints,
      )
    )
  }

  private val gattCallback = object : BluetoothGattCallback() {
    @SuppressLint("MissingPermission")
    override fun onConnectionStateChange(gatt: BluetoothGatt, status: Int, newState: Int) {
      if (activeGatt !== gatt) return
      if (newState == BluetoothProfile.STATE_CONNECTED && status == BluetoothGatt.GATT_SUCCESS) {
        emitConnectionState("discovering", null)
        mainHandler.post {
          if (activeGatt !== gatt) return@post
          try {
            gatt.requestConnectionPriority(BluetoothGatt.CONNECTION_PRIORITY_BALANCED)
          } catch (_: Exception) {
          }
          val mtuRequested = try {
            gatt.requestMtu(247)
          } catch (_: Exception) {
            false
          }
          if (!mtuRequested) {
            beginServiceDiscovery(gatt)
          } else {
            val fallback = Runnable { beginServiceDiscovery(gatt) }
            mtuFallbackRunnable = fallback
            mainHandler.postDelayed(fallback, 700L)
          }
        }
      } else if (newState == BluetoothProfile.STATE_DISCONNECTED) {
        val err = if (status != BluetoothGatt.GATT_SUCCESS) {
          "BLE connection closed (GATT status $status)"
        } else {
          null
        }
        mainHandler.post {
          closeGattInternal(if (err != null) "error" else "disconnected", err)
        }
      }
    }

    override fun onMtuChanged(gatt: BluetoothGatt, mtu: Int, status: Int) {
      if (activeGatt !== gatt) return
      beginServiceDiscovery(gatt)
    }

    @SuppressLint("MissingPermission")
    override fun onServicesDiscovered(gatt: BluetoothGatt, status: Int) {
      if (activeGatt !== gatt) return
      if (status != BluetoothGatt.GATT_SUCCESS) {
        mainHandler.post {
          closeGattInternal("error", "GATT service discovery failed (status $status)")
        }
        return
      }

      val discovered = mutableListOf<Map<String, Any>>()
      val prioritized = mutableListOf<BluetoothGattCharacteristic>()
      val secondary = mutableListOf<BluetoothGattCharacteristic>()

      for (svc in gatt.services) {
        val svcUuid = svc.uuid.toString().lowercase(Locale.ROOT)
        val charInfos = mutableListOf<Map<String, Any>>()
        for (ch in svc.characteristics) {
          val charUuid = ch.uuid.toString().lowercase(Locale.ROOT)
          val props = ch.properties
          val canRead = (props and BluetoothGattCharacteristic.PROPERTY_READ) != 0
          val canNotify = (props and BluetoothGattCharacteristic.PROPERTY_NOTIFY) != 0
          val canIndicate = (props and BluetoothGattCharacteristic.PROPERTY_INDICATE) != 0
          val canWrite = (props and (BluetoothGattCharacteristic.PROPERTY_WRITE or BluetoothGattCharacteristic.PROPERTY_WRITE_NO_RESPONSE)) != 0
          charInfos.add(
            mapOf(
              "uuid" to charUuid,
              "canRead" to canRead,
              "canNotify" to canNotify,
              "canIndicate" to canIndicate,
              "canWrite" to canWrite,
            )
          )

          if (canNotify || canIndicate) {
            val matchesPref = preferredCharUuid != null && charUuid == preferredCharUuid &&
              (preferredServiceUuid == null || svcUuid == preferredServiceUuid)
            val isKnown = KNOWN_TELEMETRY_CHARS.contains(charUuid)
            val isGeneric = svcUuid == GENERIC_ACCESS_UUID || svcUuid == GENERIC_ATTR_UUID
            if (matchesPref || isKnown) {
              prioritized.add(ch)
            } else if (!isGeneric) {
              secondary.add(ch)
            }
          }
        }
        discovered.add(mapOf("uuid" to svcUuid, "characteristics" to charInfos))
      }

      sendEvent(
        "onServicesDiscovered",
        mapOf(
          "deviceId" to (currentDeviceId ?: ""),
          "services" to discovered,
        )
      )

      mainHandler.post {
        if (activeGatt !== gatt) return@post
        notifyQueue.clear()
        val chosen = if (prioritized.isNotEmpty()) prioritized else secondary
        for (ch in chosen) {
          notifyQueue.addLast(ch)
        }
        if (notifyQueue.isEmpty()) {
          emitConnectionState("connected", null)
        } else {
          processNextDescriptorWrite(gatt)
        }
      }
    }

    override fun onDescriptorWrite(
      gatt: BluetoothGatt,
      descriptor: BluetoothGattDescriptor,
      status: Int
    ) {
      if (activeGatt !== gatt) return
      mainHandler.post {
        writingDescriptor = false
        processNextDescriptorWrite(gatt)
      }
    }

    override fun onCharacteristicChanged(
      gatt: BluetoothGatt,
      characteristic: BluetoothGattCharacteristic,
      value: ByteArray
    ) {
      if (activeGatt !== gatt) return
      emitCharacteristicBytes(characteristic, value)
    }

    @Deprecated("Deprecated in Java")
    override fun onCharacteristicChanged(
      gatt: BluetoothGatt,
      characteristic: BluetoothGattCharacteristic
    ) {
      if (activeGatt !== gatt || Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) return
      @Suppress("DEPRECATION")
      val value = characteristic.value ?: return
      emitCharacteristicBytes(characteristic, value)
    }

    override fun onCharacteristicRead(
      gatt: BluetoothGatt,
      characteristic: BluetoothGattCharacteristic,
      value: ByteArray,
      status: Int
    ) {
      if (activeGatt !== gatt || status != BluetoothGatt.GATT_SUCCESS) return
      emitCharacteristicBytes(characteristic, value)
    }

    @Deprecated("Deprecated in Java")
    override fun onCharacteristicRead(
      gatt: BluetoothGatt,
      characteristic: BluetoothGattCharacteristic,
      status: Int
    ) {
      if (activeGatt !== gatt || status != BluetoothGatt.GATT_SUCCESS || Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) return
      @Suppress("DEPRECATION")
      val value = characteristic.value ?: return
      emitCharacteristicBytes(characteristic, value)
    }
  }
}
