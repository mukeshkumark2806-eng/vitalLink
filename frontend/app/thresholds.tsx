import { useRouter } from "expo-router";
import React, { useState } from "react";
import { Text } from "react-native";
import { KeyboardAwareScrollView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { api, DEFAULT_THRESHOLDS, type User } from "@/src/api";
import { useAuth } from "@/src/auth";
import { Button, Field, StackHeader, useToast } from "@/src/components/ui";
import { makeStyles, spacing } from "@/src/theme";

const FIELDS = [
  ["hr_min", "Heart rate minimum (bpm)"],
  ["hr_max", "Heart rate maximum (bpm)"],
  ["temp_min", "Body temperature minimum (°C)"],
  ["temp_max", "Body temperature maximum (°C)"],
  ["spo2_min", "SpO₂ minimum (%)"],
  ["battery_min_v", "Low battery warning (V)"],
] as const;

export default function Thresholds() {
  const s = useStyles();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const toast = useToast();
  const { user, setUser } = useAuth();
  const [vals, setVals] = useState<Record<string, string>>(
    Object.fromEntries(FIELDS.map(([k]) => [k, String((user?.thresholds ?? DEFAULT_THRESHOLDS)[k])])),
  );
  const [busy, setBusy] = useState(false);

  if (!user) return null;

  const save = async () => {
    const body: Record<string, number> = {};
    for (const [k, label] of FIELDS) {
      const n = parseFloat(vals[k].replace(",", "."));
      if (!Number.isFinite(n)) return toast(`${label} must be a number`, "error");
      body[k] = n;
    }
    setBusy(true);
    try {
      setUser(await api<User>("/settings/thresholds", { method: "PUT", body }));
      toast("Thresholds saved", "success");
      router.back();
    } catch (e: any) {
      toast(e.message, "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <StackHeader title="Alert thresholds" />
      <KeyboardAwareScrollView style={s.root} contentContainerStyle={{ padding: spacing.lg, paddingBottom: insets.bottom + spacing.xl }} keyboardShouldPersistTaps="handled" bottomOffset={24}>
        <Text style={s.note}>Alerts trigger when a reading crosses these limits. Set them with your clinician — defaults are generic and not personalised medical advice.</Text>
        {FIELDS.map(([k, label]) => (
          <Field key={k} testID={`threshold-${k}-input`} label={label} value={vals[k]} onChangeText={(v) => setVals((p) => ({ ...p, [k]: v }))} keyboardType="decimal-pad" />
        ))}
        <Button testID="thresholds-save-button" title="Save thresholds" onPress={save} loading={busy} style={{ marginTop: spacing.md }} />
      </KeyboardAwareScrollView>
    </>
  );
}

const useStyles = makeStyles((c) => ({
  root: { flex: 1, backgroundColor: c.surface },
  note: { fontSize: 13, color: c.muted, lineHeight: 18, marginBottom: spacing.lg },
}));
