import * as SMS from "expo-sms";
import { Linking, PermissionsAndroid, Platform } from "react-native";

import {
  addSmsDeliveryListener,
  hasCallPhonePermission,
  hasSendSmsPermission,
  isNativeTelephonyAvailable,
  isTelephonyHardwarePresent,
  openDialerNative,
  placeDirectCallNative,
  sendDirectSmsNative,
  type SmsDeliveryEvent,
} from "@/modules/vitallink-telephony";
import type { Contact, DispatchResult } from "@/src/api";

export interface TelephonyCapabilities {
  platform: string;
  nativeModuleAvailable: boolean;
  telephonyHardwarePresent: boolean;
  sendSmsGranted: boolean;
  callPhoneGranted: boolean;
  smsComposerAvailable: boolean;
}

export async function getTelephonyCapabilities(): Promise<TelephonyCapabilities> {
  let smsComposerAvailable = false;
  if (Platform.OS !== "web") {
    try {
      smsComposerAvailable = await SMS.isAvailableAsync();
    } catch {
      smsComposerAvailable = false;
    }
  }
  return {
    platform: Platform.OS,
    nativeModuleAvailable: isNativeTelephonyAvailable,
    telephonyHardwarePresent: isTelephonyHardwarePresent(),
    sendSmsGranted: hasSendSmsPermission(),
    callPhoneGranted: hasCallPhonePermission(),
    smsComposerAvailable,
  };
}

export async function requestAndroidSmsPermission(): Promise<boolean> {
  if (Platform.OS !== "android") return false;
  try {
    const res = await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.SEND_SMS, {
      title: "Allow VitalLink to send Emergency SMS",
      message:
        "VitalLink uses your phone's cellular SIM to send emergency alerts to your chosen contacts when critical vitals or SOS triggers occur. Standard carrier SMS charges may apply.",
      buttonPositive: "Allow SMS",
      buttonNegative: "Deny",
    });
    return res === PermissionsAndroid.RESULTS.GRANTED;
  } catch {
    return false;
  }
}

export async function requestAndroidCallPermission(): Promise<boolean> {
  if (Platform.OS !== "android") return false;
  try {
    const res = await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.CALL_PHONE, {
      title: "Allow VitalLink to place Emergency Calls",
      message:
        "When you confirm an emergency call in VitalLink, this permission lets Android initiate the call directly via your carrier SIM. Standard carrier call charges may apply.",
      buttonPositive: "Allow Calling",
      buttonNegative: "Use Dialer Only",
    });
    return res === PermissionsAndroid.RESULTS.GRANTED;
  } catch {
    return false;
  }
}

export function subscribeSmsDelivery(
  onUpdate: (event: SmsDeliveryEvent) => void,
): { remove: () => void } {
  return addSmsDeliveryListener(onUpdate);
}

export async function sendEmergencySmsToContact(
  contact: Contact,
  message: string,
  opts: { allowComposerFallback: boolean },
): Promise<DispatchResult> {
  const ts = new Date().toISOString();
  const phone = (contact.phone || "").trim();
  if (!phone) {
    return {
      channel: "sms",
      contact_id: contact.contact_id,
      to: "",
      name: contact.name,
      status: "failed",
      timestamp: ts,
      error: "Contact has no phone number",
    };
  }

  if (Platform.OS !== "android" && Platform.OS !== "ios") {
    return {
      channel: "sms",
      contact_id: contact.contact_id,
      to: phone,
      name: contact.name,
      status: "failed",
      timestamp: ts,
      error: "Cellular SIM SMS requires an Android or iOS mobile device",
    };
  }

  if (Platform.OS === "android" && isNativeTelephonyAvailable) {
    let permitted = hasSendSmsPermission();
    if (!permitted && opts.allowComposerFallback) {
      permitted = await requestAndroidSmsPermission();
    }
    if (permitted) {
      if (!isTelephonyHardwarePresent()) {
        return {
          channel: "sms",
          contact_id: contact.contact_id,
          to: phone,
          name: contact.name,
          status: "failed",
          timestamp: ts,
          error: "Device reports no cellular telephony hardware / SIM",
        };
      }
      const res = await sendDirectSmsNative(phone, message);
      if (res) {
        return {
          channel: "sms",
          contact_id: contact.contact_id,
          to: phone,
          name: contact.name,
          status: res.status,
          ref: res.trackingId,
          detail: res.status === "sent" ? res.detail : undefined,
          error: res.status === "failed" ? res.detail : undefined,
          timestamp: new Date().toISOString(),
        };
      }
    }
  }

  if (opts.allowComposerFallback) {
    try {
      const avail = await SMS.isAvailableAsync();
      if (avail) {
        const resp = await SMS.sendSMSAsync([phone], message);
        if (resp.result === "cancelled") {
          return {
            channel: "sms",
            contact_id: contact.contact_id,
            to: phone,
            name: contact.name,
            status: "failed",
            timestamp: new Date().toISOString(),
            error: "User cancelled SMS composer",
          };
        }
        // Android ACTION_SENDTO always returns "unknown" — never falsely claim "sent"
        return {
          channel: "sms",
          contact_id: contact.contact_id,
          to: phone,
          name: contact.name,
          status: resp.result === "sent" ? "sent" : "composer_opened",
          detail:
            resp.result === "sent"
              ? "SMS handed off via OS composer (carrier rates apply)"
              : "SMS app opened — press Send in Messages to send. Delivery cannot be confirmed by Android.",
          timestamp: new Date().toISOString(),
        };
      }
    } catch (e: any) {
      return {
        channel: "sms",
        contact_id: contact.contact_id,
        to: phone,
        name: contact.name,
        status: "failed",
        timestamp: new Date().toISOString(),
        error: e?.message || "Unable to open SMS composer",
      };
    }
  }

  return {
    channel: "sms",
    contact_id: contact.contact_id,
    to: phone,
    name: contact.name,
    status: "failed",
    timestamp: ts,
    error: "SEND_SMS permission or native Android build required for automatic SIM SMS",
  };
}

export async function placeConfirmedEmergencyCall(contact: {
  contact_id?: string | null;
  name: string;
  phone: string;
}): Promise<DispatchResult> {
  const ts = new Date().toISOString();
  const phone = contact.phone.trim();
  if (!phone) {
    return {
      channel: "call",
      contact_id: contact.contact_id,
      to: "",
      name: contact.name,
      status: "failed",
      timestamp: ts,
      error: "No phone number configured",
    };
  }

  if (Platform.OS === "android" && isNativeTelephonyAvailable) {
    let permitted = hasCallPhonePermission();
    if (!permitted) {
      permitted = await requestAndroidCallPermission();
    }
    if (permitted) {
      try {
        const res = await placeDirectCallNative(phone);
        if (res) {
          return {
            channel: "call",
            contact_id: contact.contact_id,
            to: phone,
            name: contact.name,
            status: res.status,
            detail: res.detail,
            timestamp: new Date().toISOString(),
          };
        }
      } catch (e: any) {
        return {
          channel: "call",
          contact_id: contact.contact_id,
          to: phone,
          name: contact.name,
          status: "failed",
          timestamp: new Date().toISOString(),
          error: e?.message || "Direct Android call failed",
        };
      }
    }

    try {
      const res = await openDialerNative(phone);
      if (res) {
        return {
          channel: "call",
          contact_id: contact.contact_id,
          to: phone,
          name: contact.name,
          status: res.status,
          detail: res.detail,
          timestamp: new Date().toISOString(),
        };
      }
    } catch {
      // fall through to Linking
    }
  }

  try {
    await Linking.openURL(`tel:${phone}`);
    return {
      channel: "call",
      contact_id: contact.contact_id,
      to: phone,
      name: contact.name,
      status: "dialer_opened",
      detail: "System dialer opened — tap Call to connect",
      timestamp: new Date().toISOString(),
    };
  } catch (e: any) {
    return {
      channel: "call",
      contact_id: contact.contact_id,
      to: phone,
      name: contact.name,
      status: "failed",
      timestamp: new Date().toISOString(),
      error: e?.message || "Unable to open phone dialer",
    };
  }
}
