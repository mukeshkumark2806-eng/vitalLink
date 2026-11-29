import { requireOptionalNativeModule } from "expo-modules-core";

export interface DirectSmsResult {
  status: "sent" | "failed";
  trackingId?: string;
  parts?: number;
  code: number;
  detail: string;
}

export interface DirectCallResult {
  status: "call_initiated" | "dialer_opened";
  detail: string;
}

export interface SmsDeliveryEvent {
  trackingId: string;
  phoneNumber: string;
  status: "delivered" | "delivery_failed";
  code: number;
  detail: string;
}

interface NativeVitalLinkTelephony {
  isTelephonyHardwarePresent(): boolean;
  hasSendSmsPermission(): boolean;
  hasCallPhonePermission(): boolean;
  sendDirectSms(phoneNumber: string, message: string): Promise<DirectSmsResult>;
  placeDirectCall(phoneNumber: string): Promise<DirectCallResult>;
  openDialer(phoneNumber: string): Promise<DirectCallResult>;
  addListener?(
    eventName: "onSmsDelivery",
    listener: (event: SmsDeliveryEvent) => void,
  ): { remove: () => void };
}

const nativeModule = requireOptionalNativeModule<NativeVitalLinkTelephony>("VitalLinkTelephony");

export const isNativeTelephonyAvailable = Boolean(nativeModule);

export function isTelephonyHardwarePresent(): boolean {
  if (!nativeModule) return false;
  try {
    return nativeModule.isTelephonyHardwarePresent();
  } catch {
    return false;
  }
}

export function hasSendSmsPermission(): boolean {
  if (!nativeModule) return false;
  try {
    return nativeModule.hasSendSmsPermission();
  } catch {
    return false;
  }
}

export function hasCallPhonePermission(): boolean {
  if (!nativeModule) return false;
  try {
    return nativeModule.hasCallPhonePermission();
  } catch {
    return false;
  }
}

export async function sendDirectSmsNative(
  phoneNumber: string,
  message: string,
): Promise<DirectSmsResult | null> {
  if (!nativeModule) return null;
  return nativeModule.sendDirectSms(phoneNumber, message);
}

export async function placeDirectCallNative(
  phoneNumber: string,
): Promise<DirectCallResult | null> {
  if (!nativeModule) return null;
  return nativeModule.placeDirectCall(phoneNumber);
}

export async function openDialerNative(
  phoneNumber: string,
): Promise<DirectCallResult | null> {
  if (!nativeModule) return null;
  return nativeModule.openDialer(phoneNumber);
}

export function addSmsDeliveryListener(
  listener: (event: SmsDeliveryEvent) => void,
): { remove: () => void } {
  if (!nativeModule?.addListener) {
    return { remove: () => {} };
  }
  return nativeModule.addListener("onSmsDelivery", listener);
}
