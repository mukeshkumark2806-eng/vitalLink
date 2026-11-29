import React, { useState } from "react";
import { Modal, Platform, Pressable, Text, View } from "react-native";
import { KeyboardAwareScrollView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { api, getServerUrlOverride, resolveBaseUrl, setServerUrlOverride } from "@/src/api";
import { useAuth } from "@/src/auth";
import { Button, Card, Disclaimer, Field, Icon, useToast } from "@/src/components/ui";
import { getNativeFcmPushToken, initializeNotifications } from "@/src/services/notifications";
import { makeStyles, radius, spacing, useTheme } from "@/src/theme";

export default function Login() {
  const s = useStyles();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const toast = useToast();
  const { signIn, signUp, signInWithGoogle } = useAuth();
  const [mode, setMode] = useState<"in" | "up">("in");
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState<"form" | "google" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [pairOpen, setPairOpen] = useState(false);
  const [pairCode, setPairCode] = useState("");
  const [pairBusy, setPairBusy] = useState(false);
  const [serverOpen, setServerOpen] = useState(false);
  const [serverDraft, setServerDraft] = useState(() => getServerUrlOverride() || resolveBaseUrl());

  const saveServerUrl = async () => {
    const clean = serverDraft.trim();
    if (clean && !clean.startsWith("http://") && !clean.startsWith("https://")) {
      return toast("Enter a valid http:// or https:// backend URL (e.g. http://192.168.1.50:8001)", "error");
    }
    const active = await setServerUrlOverride(clean);
    toast(`Backend server set to ${active}`, "success");
    setServerOpen(false);
  };

  const submit = async () => {
    setError(null);
    if (!email.trim() || !password || (mode === "up" && !name.trim())) return setError("Please fill in all fields.");
    if (mode === "up" && password.length < 8) return setError("Password must be at least 8 characters.");
    setBusy("form");
    try {
      if (mode === "in") await signIn(email.trim(), password);
      else await signUp(name.trim(), email.trim(), password);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(null);
    }
  };

  const google = async () => {
    setError(null);
    setBusy("google");
    try {
      await signInWithGoogle();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(null);
    }
  };

  const pairContactDevice = async () => {
    if (!pairCode.trim()) return toast("Enter the pairing code from the patient's app", "error");
    setPairBusy(true);
    try {
      await initializeNotifications("contact_receiver");
      const tok = await getNativeFcmPushToken();
      if (!tok.ok || !tok.token) {
        return toast(tok.error || "FCM device token unavailable on this device", "error");
      }
      const res = await api<{ ok: boolean; patient_name: string; contact_name: string }>("/push/pair", {
        method: "POST",
        token: null,
        body: {
          pairing_code: pairCode.trim().toUpperCase(),
          token: tok.token,
          platform: Platform.OS === "ios" ? "ios" : "android",
          device_name: tok.deviceName,
        },
      });
      toast(`Paired as ${res.contact_name} for ${res.patient_name}'s emergency alerts`, "success");
      setPairOpen(false);
      setPairCode("");
    } catch (e: any) {
      toast(e.message, "error");
    } finally {
      setPairBusy(false);
    }
  };

  return (
    <KeyboardAwareScrollView
      style={{ flex: 1, backgroundColor: colors.surface }}
      contentContainerStyle={[s.container, { paddingTop: insets.top + spacing.xxl, paddingBottom: insets.bottom + spacing.xl }]}
      keyboardShouldPersistTaps="handled"
      bottomOffset={24}
    >
      <View style={s.logo}>
        <Icon name="pulse" size={30} color={colors.onBrandPrimary} />
      </View>
      <Text style={s.brand}>VitalLink</Text>
      <Text style={s.tagline}>Wearable vitals monitoring for the Vital Link wristband prototype.</Text>

      <View style={s.segment}>
        {(["in", "up"] as const).map((m) => (
          <Pressable key={m} testID={`auth-tab-${m === "in" ? "signin" : "signup"}`} onPress={() => setMode(m)} style={[s.segBtn, mode === m && s.segActive]}>
            <Text style={[s.segText, mode === m && s.segTextActive]}>{m === "in" ? "Sign in" : "Create account"}</Text>
          </Pressable>
        ))}
      </View>

      {mode === "up" && <Field testID="auth-name-input" label="Full name" value={name} onChangeText={setName} placeholder="Alex Morgan" autoComplete="name" />}
      <Field testID="auth-email-input" label="Email" value={email} onChangeText={setEmail} placeholder="you@example.com" autoCapitalize="none" keyboardType="email-address" autoComplete="email" />
      <Field testID="auth-password-input" label="Password" value={password} onChangeText={setPassword} placeholder="At least 8 characters" secureTextEntry onSubmitEditing={submit} />

      {error && <Text testID="auth-error" style={s.error}>{error}</Text>}

      <Button testID="auth-submit-button" title={mode === "in" ? "Sign in" : "Create account"} onPress={submit} loading={busy === "form"} />
      <View style={s.orRow}>
        <View style={s.line} /><Text style={s.or}>or</Text><View style={s.line} />
      </View>
      <Button testID="auth-google-button" title="Continue with Google" icon="logo-google" variant="secondary" onPress={google} loading={busy === "google"} />
      <Button
        testID="auth-pair-contact-button"
        title="Pair as emergency contact (FCM)"
        icon="notifications-outline"
        variant="ghost"
        onPress={() => setPairOpen(true)}
        style={{ marginTop: spacing.sm }}
      />
      {Platform.OS !== "web" && (
        <Button
          testID="auth-server-url-button"
          title="Backend server URL"
          icon="server-outline"
          variant="ghost"
          onPress={() => {
            setServerDraft(getServerUrlOverride() || resolveBaseUrl());
            setServerOpen(true);
          }}
        />
      )}

      <Disclaimer testID="auth-disclaimer" />

      <Modal visible={serverOpen} transparent animationType="fade" onRequestClose={() => setServerOpen(false)}>
        <View style={s.modalWrap}>
          <Card style={{ width: "100%", maxWidth: 400, gap: spacing.md }}>
            <Text style={s.modalTitle}>Backend server URL</Text>
            <Text style={s.modalSub}>
              On iPhone or Android, enter your PC or cloud backend URL (for example http://192.168.1.50:8001) to sync history and alerts. Wristband telemetry still arrives over Bluetooth LE.
            </Text>
            <Field
              testID="server-url-input"
              label="Server URL"
              value={serverDraft}
              onChangeText={setServerDraft}
              placeholder="http://192.168.1.50:8001"
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="url"
            />
            <Button testID="server-url-save-button" title="Save server URL" onPress={saveServerUrl} />
            <Button title="Cancel" variant="ghost" onPress={() => setServerOpen(false)} />
          </Card>
        </View>
      </Modal>

      <Modal visible={pairOpen} transparent animationType="fade" onRequestClose={() => setPairOpen(false)}>
        <View style={s.modalWrap}>
          <Card style={{ width: "100%", maxWidth: 400, gap: spacing.md }}>
            <Text style={s.modalTitle}>Pair contact phone for alerts</Text>
            <Text style={s.modalSub}>
              Enter the pairing code generated in the patient&apos;s Emergency → Contact screen to register this phone for free Firebase FCM push alerts.
            </Text>
            <Field
              testID="pair-code-input"
              label="Pairing code"
              value={pairCode}
              onChangeText={setPairCode}
              placeholder="VL-XXXX-XXXX"
              autoCapitalize="characters"
            />
            <Button testID="pair-submit-button" title="Pair this device" onPress={pairContactDevice} loading={pairBusy} />
            <Button title="Cancel" variant="ghost" onPress={() => setPairOpen(false)} />
          </Card>
        </View>
      </Modal>
    </KeyboardAwareScrollView>
  );
}

const useStyles = makeStyles((c) => ({
  container: { paddingHorizontal: spacing.xl },
  logo: { width: 60, height: 60, borderRadius: radius.lg, backgroundColor: c.brandPrimary, alignItems: "center", justifyContent: "center" },
  brand: { fontSize: 32, fontWeight: "800", color: c.onSurface, marginTop: spacing.lg, letterSpacing: -0.8 },
  tagline: { fontSize: 15, color: c.muted, marginTop: spacing.xs, marginBottom: spacing.xl, lineHeight: 21 },
  segment: { flexDirection: "row", backgroundColor: c.surfaceTertiary, borderRadius: radius.md, padding: 4, marginBottom: spacing.xl },
  segBtn: { flex: 1, height: 40, borderRadius: radius.sm + 2, alignItems: "center", justifyContent: "center" },
  segActive: { backgroundColor: c.surfaceSecondary },
  segText: { fontSize: 14, fontWeight: "600", color: c.muted },
  segTextActive: { color: c.onSurface },
  error: { color: c.error, fontSize: 14, marginBottom: spacing.md },
  orRow: { flexDirection: "row", alignItems: "center", gap: spacing.md, marginVertical: spacing.lg },
  line: { flex: 1, height: 1, backgroundColor: c.divider },
  or: { color: c.muted, fontSize: 13 },
  modalWrap: { flex: 1, backgroundColor: c.overlay, alignItems: "center", justifyContent: "center", padding: spacing.lg },
  modalTitle: { fontSize: 18, fontWeight: "800", color: c.onSurface },
  modalSub: { fontSize: 13, color: c.muted, lineHeight: 18 },
}));
