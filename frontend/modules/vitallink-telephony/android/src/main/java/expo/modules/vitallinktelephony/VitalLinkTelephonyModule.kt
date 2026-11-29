package expo.modules.vitallinktelephony

import android.Manifest
import android.app.Activity
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.telephony.SmsManager
import androidx.core.content.ContextCompat
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

class VitalLinkTelephonyModule : Module() {
  private val context: Context
    get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()

  private val mainHandler = Handler(Looper.getMainLooper())
  private val activeReceivers = ConcurrentHashMap<String, BroadcastReceiver>()

  override fun definition() = ModuleDefinition {
    Name("VitalLinkTelephony")

    Events("onSmsDelivery")

    Function("isTelephonyHardwarePresent") {
      context.packageManager.hasSystemFeature(PackageManager.FEATURE_TELEPHONY)
    }

    Function("hasSendSmsPermission") {
      ContextCompat.checkSelfPermission(context, Manifest.permission.SEND_SMS) == PackageManager.PERMISSION_GRANTED
    }

    Function("hasCallPhonePermission") {
      ContextCompat.checkSelfPermission(context, Manifest.permission.CALL_PHONE) == PackageManager.PERMISSION_GRANTED
    }

    AsyncFunction("sendDirectSms") { phoneNumber: String, message: String, promise: Promise ->
      sendDirectSmsImpl(phoneNumber, message, promise)
    }

    AsyncFunction("placeDirectCall") { phoneNumber: String ->
      val clean = phoneNumber.trim()
      if (clean.isEmpty()) {
        throw IllegalArgumentException("Phone number is required")
      }
      if (ContextCompat.checkSelfPermission(context, Manifest.permission.CALL_PHONE) != PackageManager.PERMISSION_GRANTED) {
        throw SecurityException("CALL_PHONE permission not granted")
      }
      val intent = Intent(Intent.ACTION_CALL).apply {
        data = Uri.parse("tel:" + Uri.encode(clean))
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      }
      context.startActivity(intent)
      mapOf("status" to "call_initiated", "detail" to "Native Android phone call initiated")
    }

    AsyncFunction("openDialer") { phoneNumber: String ->
      val clean = phoneNumber.trim()
      if (clean.isEmpty()) {
        throw IllegalArgumentException("Phone number is required")
      }
      val intent = Intent(Intent.ACTION_DIAL).apply {
        data = Uri.parse("tel:" + Uri.encode(clean))
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      }
      context.startActivity(intent)
      mapOf("status" to "dialer_opened", "detail" to "Android dialer opened for user confirmation")
    }

    OnDestroy {
      for ((key, receiver) in activeReceivers) {
        try {
          context.unregisterReceiver(receiver)
        } catch (_: Exception) {
        }
        activeReceivers.remove(key)
      }
    }
  }

  private fun registerLocalReceiver(receiver: BroadcastReceiver, action: String) {
    val filter = IntentFilter(action)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      context.registerReceiver(receiver, filter, Context.RECEIVER_NOT_EXPORTED)
    } else {
      @Suppress("UnspecifiedRegisterReceiverFlag")
      context.registerReceiver(receiver, filter)
    }
  }

  private fun safeUnregister(key: String) {
    val receiver = activeReceivers.remove(key) ?: return
    try {
      context.unregisterReceiver(receiver)
    } catch (_: Exception) {
    }
  }

  private fun smsErrorLabel(code: Int): String {
    return when (code) {
      SmsManager.RESULT_ERROR_GENERIC_FAILURE -> "Carrier generic failure (check SIM balance, network, or permissions)"
      SmsManager.RESULT_ERROR_NO_SERVICE -> "No cellular service available"
      SmsManager.RESULT_ERROR_NULL_PDU -> "Invalid SMS PDU"
      SmsManager.RESULT_ERROR_RADIO_OFF -> "Cellular radio is turned off (Airplane mode)"
      SmsManager.RESULT_ERROR_LIMIT_EXCEEDED -> "Carrier SMS rate limit exceeded"
      SmsManager.RESULT_ERROR_SHORT_CODE_NOT_ALLOWED -> "Short code SMS not allowed by carrier"
      else -> "SMS send failed (Android code $code)"
    }
  }

  private fun sendDirectSmsImpl(phoneNumber: String, message: String, promise: Promise) {
    val cleanNumber = phoneNumber.trim()
    val cleanMsg = message.trim()
    if (cleanNumber.isEmpty() || cleanMsg.isEmpty()) {
      promise.resolve(mapOf("status" to "failed", "code" to -99, "detail" to "Phone number and message are required"))
      return
    }
    if (!context.packageManager.hasSystemFeature(PackageManager.FEATURE_TELEPHONY)) {
      promise.resolve(mapOf("status" to "failed", "code" to -98, "detail" to "Device has no cellular telephony hardware"))
      return
    }
    if (ContextCompat.checkSelfPermission(context, Manifest.permission.SEND_SMS) != PackageManager.PERMISSION_GRANTED) {
      promise.resolve(mapOf("status" to "failed", "code" to -97, "detail" to "SEND_SMS permission not granted"))
      return
    }

    val smsManager: SmsManager? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      context.getSystemService(SmsManager::class.java)
    } else {
      @Suppress("DEPRECATION")
      SmsManager.getDefault()
    }

    if (smsManager == null) {
      promise.resolve(mapOf("status" to "failed", "code" to -96, "detail" to "Android SmsManager unavailable"))
      return
    }

    val parts = smsManager.divideMessage(cleanMsg)
    val totalParts = parts.size.coerceAtLeast(1)
    val trackingId = UUID.randomUUID().toString()
    val sentAction = "com.vitallink.telephony.SMS_SENT.$trackingId"
    val deliveredAction = "com.vitallink.telephony.SMS_DELIVERED.$trackingId"

    val settled = AtomicBoolean(false)
    val sentRemaining = AtomicInteger(totalParts)
    val deliveredRemaining = AtomicInteger(totalParts)
    val firstErrorCode = AtomicInteger(Activity.RESULT_OK)

    val sentReceiverKey = "sent:$trackingId"
    val deliveredReceiverKey = "deliv:$trackingId"

    val sentTimeout = Runnable {
      if (settled.compareAndSet(false, true)) {
        safeUnregister(sentReceiverKey)
        promise.resolve(
          mapOf(
            "status" to "failed",
            "trackingId" to trackingId,
            "parts" to totalParts,
            "code" to -95,
            "detail" to "Timed out waiting for Android carrier SMS confirmation",
          )
        )
      }
    }

    val deliveryTimeout = Runnable {
      safeUnregister(deliveredReceiverKey)
    }

    val sentReceiver = object : BroadcastReceiver() {
      override fun onReceive(ctx: Context?, intent: Intent?) {
        val code = resultCode
        if (code != Activity.RESULT_OK) {
          firstErrorCode.compareAndSet(Activity.RESULT_OK, code)
        }
        if (sentRemaining.decrementAndGet() <= 0 && settled.compareAndSet(false, true)) {
          mainHandler.removeCallbacks(sentTimeout)
          safeUnregister(sentReceiverKey)
          val err = firstErrorCode.get()
          if (err == Activity.RESULT_OK) {
            promise.resolve(
              mapOf(
                "status" to "sent",
                "trackingId" to trackingId,
                "parts" to totalParts,
                "code" to Activity.RESULT_OK,
                "detail" to "Accepted by phone SIM carrier ($totalParts part(s)). Carrier SMS charges may apply.",
              )
            )
          } else {
            safeUnregister(deliveredReceiverKey)
            mainHandler.removeCallbacks(deliveryTimeout)
            promise.resolve(
              mapOf(
                "status" to "failed",
                "trackingId" to trackingId,
                "parts" to totalParts,
                "code" to err,
                "detail" to smsErrorLabel(err),
              )
            )
          }
        }
      }
    }

    val deliveredReceiver = object : BroadcastReceiver() {
      override fun onReceive(ctx: Context?, intent: Intent?) {
        val code = resultCode
        if (code != Activity.RESULT_OK) {
          mainHandler.removeCallbacks(deliveryTimeout)
          safeUnregister(deliveredReceiverKey)
          sendEvent(
            "onSmsDelivery",
            mapOf(
              "trackingId" to trackingId,
              "phoneNumber" to cleanNumber,
              "status" to "delivery_failed",
              "code" to code,
              "detail" to "Carrier reported SMS delivery failed (code $code)",
            )
          )
          return
        }
        if (deliveredRemaining.decrementAndGet() <= 0) {
          mainHandler.removeCallbacks(deliveryTimeout)
          safeUnregister(deliveredReceiverKey)
          sendEvent(
            "onSmsDelivery",
            mapOf(
              "trackingId" to trackingId,
              "phoneNumber" to cleanNumber,
              "status" to "delivered",
              "code" to Activity.RESULT_OK,
              "detail" to "Carrier confirmed SMS delivered to recipient handset",
            )
          )
        }
      }
    }

    activeReceivers[sentReceiverKey] = sentReceiver
    activeReceivers[deliveredReceiverKey] = deliveredReceiver
    registerLocalReceiver(sentReceiver, sentAction)
    registerLocalReceiver(deliveredReceiver, deliveredAction)

    mainHandler.postDelayed(sentTimeout, 20000L)
    mainHandler.postDelayed(deliveryTimeout, 90000L)

    try {
      val sentIntents = ArrayList<PendingIntent>(totalParts)
      val deliveryIntents = ArrayList<PendingIntent>(totalParts)
      val flags = PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
      for (i in 0 until totalParts) {
        val reqBase = (trackingId.hashCode() and 0x00FFFFFF) * 16 + i
        val sIntent = Intent(sentAction).setPackage(context.packageName)
        val dIntent = Intent(deliveredAction).setPackage(context.packageName)
        sentIntents.add(PendingIntent.getBroadcast(context, reqBase, sIntent, flags))
        deliveryIntents.add(PendingIntent.getBroadcast(context, reqBase + 1000, dIntent, flags))
      }
      smsManager.sendMultipartTextMessage(cleanNumber, null, parts, sentIntents, deliveryIntents)
    } catch (exc: Exception) {
      if (settled.compareAndSet(false, true)) {
        mainHandler.removeCallbacks(sentTimeout)
        mainHandler.removeCallbacks(deliveryTimeout)
        safeUnregister(sentReceiverKey)
        safeUnregister(deliveredReceiverKey)
        promise.resolve(
          mapOf(
            "status" to "failed",
            "trackingId" to trackingId,
            "parts" to totalParts,
            "code" to -94,
            "detail" to (exc.message ?: "Failed to invoke Android SmsManager"),
          )
        )
      }
    }
  }
}
