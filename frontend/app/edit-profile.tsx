import { useRouter } from "expo-router";
import React, { useState } from "react";
import { KeyboardAwareScrollView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { api, type User } from "@/src/api";
import { useAuth } from "@/src/auth";
import {
  Button,
  combinePhone,
  Field,
  isValidE164,
  PhoneField,
  splitPhone,
  StackHeader,
  useToast,
} from "@/src/components/ui";
import { makeStyles, spacing } from "@/src/theme";

const TEXT_FIELDS = [
  ["name", "Full name", "Alex Morgan"],
  ["date_of_birth", "Date of birth", "1990-04-12"],
  ["blood_type", "Blood type", "O+"],
  ["conditions", "Conditions", "e.g. Asthma"],
  ["medications", "Medications", "e.g. Salbutamol inhaler"],
  ["allergies", "Allergies", "e.g. Penicillin"],
] as const;

export default function EditProfile() {
  const s = useStyles();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const toast = useToast();
  const { user, setUser } = useAuth();
  const initialPhone = splitPhone(user?.phone);
  const [vals, setVals] = useState<Record<string, string>>(
    Object.fromEntries(TEXT_FIELDS.map(([k]) => [k, (user as any)?.[k] ?? ""])),
  );
  const [countryCode, setCountryCode] = useState(initialPhone.code);
  const [phoneNumber, setPhoneNumber] = useState(initialPhone.number);
  const [busy, setBusy] = useState(false);

  if (!user) return null;

  const save = async () => {
    if (!vals.name.trim()) return toast("Name is required", "error");
    const fullPhone = combinePhone(countryCode, phoneNumber);
    if (fullPhone && !isValidE164(fullPhone)) {
      return toast("Enter a valid country code (e.g. +91 or +1) followed by the phone number", "error");
    }
    setBusy(true);
    try {
      const payload = {
        ...Object.fromEntries(Object.entries(vals).map(([k, v]) => [k, v.trim()])),
        phone: fullPhone,
      };
      setUser(await api<User>("/profile", { method: "PUT", body: payload }));
      toast("Profile updated", "success");
      router.back();
    } catch (e: any) {
      toast(e.message, "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <StackHeader title="Edit profile" />
      <KeyboardAwareScrollView style={s.root} contentContainerStyle={{ padding: spacing.lg, paddingBottom: insets.bottom + spacing.xl }} keyboardShouldPersistTaps="handled" bottomOffset={24}>
        {TEXT_FIELDS.slice(0, 3).map(([k, label, ph]) => (
          <Field key={k} testID={`profile-${k}-input`} label={label} value={vals[k]} placeholder={ph} onChangeText={(v) => setVals((p) => ({ ...p, [k]: v }))} />
        ))}
        <PhoneField
          label="Country code & phone number"
          code={countryCode}
          number={phoneNumber}
          onChangeCode={setCountryCode}
          onChangeNumber={setPhoneNumber}
          testIDPrefix="profile"
        />
        {TEXT_FIELDS.slice(3).map(([k, label, ph]) => (
          <Field key={k} testID={`profile-${k}-input`} label={label} value={vals[k]} placeholder={ph} onChangeText={(v) => setVals((p) => ({ ...p, [k]: v }))} />
        ))}
        <Button testID="profile-save-button" title="Save" onPress={save} loading={busy} style={{ marginTop: spacing.md }} />
      </KeyboardAwareScrollView>
    </>
  );
}

const useStyles = makeStyles((c) => ({ root: { flex: 1, backgroundColor: c.surface } }));
