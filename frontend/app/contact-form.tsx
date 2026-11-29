import { useQueryClient } from "@tanstack/react-query";
import { useLocalSearchParams, useRouter } from "expo-router";
import React, { useState } from "react";
import { Pressable, Switch, Text, View } from "react-native";
import { KeyboardAwareScrollView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { api, type Contact, type PairingCode } from "@/src/api";
import {
  Button,
  Card,
  combinePhone,
  Field,
  Icon,
  isValidE164,
  PhoneField,
  splitPhone,
  StackHeader,
  useToast,
} from "@/src/components/ui";
import { useContacts } from "@/src/hooks";
import { makeStyles, radius, spacing, useTheme } from "@/src/theme";

export default function ContactForm() {
  const { id, kind: kindParam } = useLocalSearchParams<{ id?: string; kind?: string }>();
  const existing = useContacts().data?.find((c) => c.contact_id === id);
  return <Form key={existing?.contact_id ?? "new"} existing={existing} kind={(existing?.kind ?? kindParam ?? "person") as Contact["kind"]} />;
}

function Form({ existing, kind }: { existing?: Contact; kind: Contact["kind"] }) {
  const s = useStyles();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const toast = useToast();
  const qc = useQueryClient();
  const initialPhone = splitPhone(existing?.phone);
  const [f, setF] = useState({
    name: existing?.name ?? "",
    relation: existing?.relation ?? "",
    countryCode: initialPhone.code,
    phoneNumber: initialPhone.number,
    email: existing?.email ?? "",
    notify_sms: existing?.notify_sms ?? kind === "person",
    notify_call: existing?.notify_call ?? false,
    notify_email: existing?.notify_email ?? true,
    notify_push: existing?.notify_push ?? true,
  });
  const [busy, setBusy] = useState(false);
  const [pairing, setPairing] = useState<PairingCode | null>(null);
  const [pairingBusy, setPairingBusy] = useState(false);
  const set = (k: keyof typeof f) => (v: any) => setF((p) => ({ ...p, [k]: v }));
  const hospital = kind === "hospital";

  const save = async () => {
    if (!f.name.trim()) return toast("Name is required", "error");
    const fullPhone = combinePhone(f.countryCode, f.phoneNumber);
    if (!fullPhone && !f.email.trim()) return toast("Add a phone number or email", "error");
    if (fullPhone && !isValidE164(fullPhone)) {
      return toast("Enter a valid country code (e.g. +91 or +1) followed by the phone number", "error");
    }
    setBusy(true);
    try {
      const body = {
        kind,
        name: f.name.trim(),
        relation: f.relation.trim() || null,
        phone: fullPhone || null,
        email: f.email.trim() || null,
        notify_sms: f.notify_sms,
        notify_call: f.notify_call,
        notify_email: f.notify_email,
        notify_push: f.notify_push,
      };
      await api(existing ? `/contacts/${existing.contact_id}` : "/contacts", { method: existing ? "PUT" : "POST", body });
      qc.invalidateQueries({ queryKey: ["contacts"] });
      toast("Saved", "success");
      router.back();
    } catch (e: any) {
      toast(e.message, "error");
    } finally {
      setBusy(false);
    }
  };

  const generatePairing = async () => {
    if (!existing) return;
    setPairingBusy(true);
    try {
      const code = await api<PairingCode>(`/contacts/${existing.contact_id}/pairing-code`, { method: "POST" });
      setPairing(code);
    } catch (e: any) {
      toast(e.message, "error");
    } finally {
      setPairingBusy(false);
    }
  };

  const remove = async () => {
    await api(`/contacts/${existing!.contact_id}`, { method: "DELETE" }).catch(() => {});
    qc.invalidateQueries({ queryKey: ["contacts"] });
    router.back();
  };

  return (
    <View style={s.root}>
      <StackHeader
        title={`${existing ? "Edit" : "Add"} ${hospital ? "hospital" : "contact"}`}
        right={existing ? (
          <Pressable testID="contact-delete-button" onPress={remove} hitSlop={8}><Icon name="trash-outline" size={22} color={colors.error} /></Pressable>
        ) : undefined}
      />
      <KeyboardAwareScrollView contentContainerStyle={{ padding: spacing.lg, paddingBottom: insets.bottom + spacing.xl }} keyboardShouldPersistTaps="handled" bottomOffset={24}>
        <Field testID="contact-name-input" label={hospital ? "Hospital name" : "Full name"} value={f.name} onChangeText={set("name")} placeholder={hospital ? "City General Hospital" : "Jordan Lee"} />
        <Field testID="contact-relation-input" label={hospital ? "Department (optional)" : "Relationship (optional)"} value={f.relation} onChangeText={set("relation")} placeholder={hospital ? "Emergency department" : "Spouse"} />
        <PhoneField
          label="Country code & phone number"
          code={f.countryCode}
          number={f.phoneNumber}
          onChangeCode={set("countryCode")}
          onChangeNumber={set("phoneNumber")}
          testIDPrefix="contact"
        />
        <Field testID="contact-email-input" label="Email" value={f.email} onChangeText={set("email")} placeholder="name@example.com" autoCapitalize="none" keyboardType="email-address" />
        <Card style={{ paddingVertical: spacing.xs, marginTop: spacing.sm }}>
          <Toggle
            label="Send SIM SMS"
            sub="Uses phone SIM on Android. Carrier SMS rates may apply."
            value={f.notify_sms}
            onChange={set("notify_sms")}
            testID="contact-sms-switch"
          />
          <Toggle
            label="Enable emergency call"
            sub="Places call via Android phone after confirmation."
            value={f.notify_call}
            onChange={set("notify_call")}
            testID="contact-call-switch"
          />
          <Toggle
            label="Send email (SMTP)"
            sub="Free Gmail/SMTP hospital or contact email."
            value={f.notify_email}
            onChange={set("notify_email")}
            testID="contact-email-switch"
          />
          <Toggle
            label="Send FCM push alert"
            sub="Real-time free push to contact's paired Android phone."
            value={f.notify_push}
            onChange={set("notify_push")}
            testID="contact-push-switch"
            last
          />
        </Card>

        {existing && (
          <Card style={{ marginTop: spacing.md, gap: spacing.sm }}>
            <Text style={s.label}>Contact Push Device Pairing ({existing.push_devices_count ?? 0} paired)</Text>
            <Text style={s.sub}>
              Generate a 24-hour code for {existing.name} to enter on their Android VitalLink login screen (&quot;Pair as emergency contact&quot;) to receive free FCM push alerts.
            </Text>
            {pairing && (
              <Text testID="contact-pairing-code" selectable style={s.code}>
                {pairing.code}
              </Text>
            )}
            <Button
              testID="generate-pairing-code-button"
              title={pairing ? "Regenerate pairing code" : "Generate pairing code"}
              icon="qr-code-outline"
              variant="secondary"
              onPress={generatePairing}
              loading={pairingBusy}
            />
          </Card>
        )}

        <Button testID="contact-save-button" title={existing ? "Save changes" : "Save"} onPress={save} loading={busy} style={{ marginTop: spacing.xl }} />
      </KeyboardAwareScrollView>
    </View>
  );
}

function Toggle({ label, sub, value, onChange, testID, last }: { label: string; sub?: string; value: boolean; onChange: (v: boolean) => void; testID: string; last?: boolean }) {
  const s = useStyles();
  const { colors } = useTheme();
  return (
    <View style={[s.row, !last && s.divider]}>
      <View style={{ flex: 1, paddingRight: spacing.md }}>
        <Text style={s.label}>{label}</Text>
        {!!sub && <Text style={s.sub}>{sub}</Text>}
      </View>
      <Switch testID={testID} value={value} onValueChange={onChange} trackColor={{ true: colors.brandPrimary, false: colors.border }} />
    </View>
  );
}

const useStyles = makeStyles((c) => ({
  root: { flex: 1, backgroundColor: c.surface },
  row: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", minHeight: 56, paddingVertical: spacing.xs },
  divider: { borderBottomWidth: 0.5, borderBottomColor: c.divider },
  label: { fontSize: 15, fontWeight: "600", color: c.onSurface },
  sub: { fontSize: 12, color: c.muted, lineHeight: 16, marginTop: 2 },
  code: { fontFamily: "monospace", fontSize: 18, fontWeight: "800", letterSpacing: 1.5, textAlign: "center", color: c.brandPrimary, backgroundColor: c.brandTertiary, padding: spacing.md, borderRadius: radius.md },
}));
