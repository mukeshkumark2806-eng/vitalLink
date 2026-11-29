import Ionicons from "@react-native-vector-icons/ionicons";
import { useRouter } from "expo-router";
import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Platform,
  Pressable,
  Text,
  TextInput,
  View,
  type ColorValue,
  type StyleProp,
  type TextInputProps,
  type ViewStyle,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { makeStyles, radius, spacing, useTheme } from "@/src/theme";

export type IconName = React.ComponentProps<typeof Ionicons>["name"];

export function Icon({
  name,
  size = 20,
  color,
}: {
  name: IconName;
  size?: number;
  color?: ColorValue;
}) {
  const { colors } = useTheme();
  return <Ionicons name={name} size={size} color={(color ?? colors.onSurface) as any} />;
}

// ---------------- Toast ----------------
type ToastTone = "success" | "error" | "info";
type ToastFn = (message: string, tone?: ToastTone) => void;

const ToastContext = createContext<ToastFn>(() => {});

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const s = useStyles();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const [toastState, setToastState] = useState<{
    message: string;
    tone: ToastTone;
  } | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const show = useCallback<ToastFn>((message, tone = "info") => {
    if (timerRef.current) clearTimeout(timerRef.current);
    setToastState({ message, tone });
    timerRef.current = setTimeout(() => setToastState(null), 3600);
  }, []);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  const bg =
    toastState?.tone === "error"
      ? colors.error
      : toastState?.tone === "success"
        ? colors.success
        : colors.surfaceInverse;

  return (
    <ToastContext.Provider value={show}>
      {children}
      {toastState && (
        <View
          pointerEvents="box-none"
          style={[s.toastWrap, { top: insets.top + spacing.sm }]}
        >
          <Pressable
            onPress={() => setToastState(null)}
            style={[s.toast, { backgroundColor: bg }]}
            testID="app-toast"
          >
            <Icon
              name={
                toastState.tone === "error"
                  ? "alert-circle"
                  : toastState.tone === "success"
                    ? "checkmark-circle"
                    : "information-circle"
              }
              size={18}
              color={colors.onBrandPrimary}
            />
            <Text style={s.toastText}>{toastState.message}</Text>
          </Pressable>
        </View>
      )}
    </ToastContext.Provider>
  );
}

export function useToast() {
  return useContext(ToastContext);
}

// ---------------- Card ----------------
export function Card({
  children,
  style,
  testID,
}: {
  children?: React.ReactNode;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}) {
  const s = useStyles();
  return (
    <View testID={testID} style={[s.card, style]}>
      {children}
    </View>
  );
}

// ---------------- Button ----------------
export function Button({
  title,
  onPress,
  variant = "primary",
  icon,
  loading = false,
  disabled = false,
  style,
  testID,
}: {
  title: string;
  onPress?: () => void;
  variant?: "primary" | "secondary" | "danger" | "ghost";
  icon?: IconName;
  loading?: boolean;
  disabled?: boolean;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}) {
  const s = useStyles();
  const { colors } = useTheme();
  const isDisabled = disabled || loading;

  const bg =
    variant === "primary"
      ? colors.brandPrimary
      : variant === "danger"
        ? colors.error
        : variant === "secondary"
          ? colors.surfaceSecondary
          : "transparent";

  const fg =
    variant === "primary"
      ? colors.onBrandPrimary
      : variant === "danger"
        ? colors.onError
        : variant === "secondary"
          ? colors.onSurface
          : colors.brandPrimary;

  return (
    <Pressable
      testID={testID}
      onPress={onPress}
      disabled={isDisabled}
      style={({ pressed }) => [
        s.button,
        { backgroundColor: bg },
        variant === "secondary" && s.buttonSecondaryBorder,
        pressed && !isDisabled && { opacity: 0.85 },
        isDisabled && { opacity: 0.55 },
        style,
      ]}
    >
      {loading ? (
        <ActivityIndicator size="small" color={fg} />
      ) : (
        <>
          {icon && <Icon name={icon} size={18} color={fg} />}
          <Text style={[s.buttonText, { color: fg }]}>{title}</Text>
        </>
      )}
    </Pressable>
  );
}

// ---------------- Pill ----------------
export function Pill({
  label,
  tone = "neutral",
  icon,
  testID,
}: {
  label: string;
  tone?: "brand" | "success" | "warning" | "error" | "neutral";
  icon?: IconName;
  testID?: string;
}) {
  const s = useStyles();
  const { colors } = useTheme();

  const palette = {
    brand: { bg: colors.brandTertiary, fg: colors.onBrandTertiary },
    success: { bg: colors.successSoft, fg: colors.success },
    warning: { bg: colors.warningSoft, fg: colors.onWarningSoft },
    error: { bg: colors.errorSoft, fg: colors.error },
    neutral: { bg: colors.surfaceTertiary, fg: colors.onSurfaceTertiary },
  }[tone];

  return (
    <View testID={testID} style={[s.pill, { backgroundColor: palette.bg }]}>
      {icon && <Icon name={icon} size={12} color={palette.fg} />}
      <Text style={[s.pillText, { color: palette.fg }]}>{label}</Text>
    </View>
  );
}

// ---------------- SectionTitle ----------------
export function SectionTitle({
  title,
  action,
}: {
  title: string;
  action?: React.ReactNode;
}) {
  const s = useStyles();
  return (
    <View style={s.sectionRow}>
      <Text style={s.sectionTitle}>{title}</Text>
      {action}
    </View>
  );
}

// ---------------- Field ----------------
export function Field({
  label,
  testID,
  error,
  style,
  ...rest
}: TextInputProps & {
  label: string;
  testID?: string;
  error?: string;
}) {
  const s = useStyles();
  const { colors } = useTheme();
  return (
    <View style={s.fieldWrap}>
      <Text style={s.fieldLabel}>{label}</Text>
      <TextInput
        testID={testID}
        placeholderTextColor={colors.muted}
        style={[s.fieldInput, error ? { borderColor: colors.error } : null, style]}
        {...rest}
      />
      {!!error && <Text style={s.fieldError}>{error}</Text>}
    </View>
  );
}

// ---------------- PhoneField ----------------
const KNOWN_COUNTRY_CODES = ["+971", "+91", "+44", "+61", "+65", "+81", "+49", "+33", "+86", "+1"];
const QUICK_COUNTRY_CODES = ["+91", "+1", "+44", "+61", "+971", "+65"];

export function splitPhone(
  phone?: string | null,
  fallbackCode = "+91",
): { code: string; number: string } {
  const clean = (phone ?? "").replace(/[\s()-]/g, "");
  if (!clean) return { code: fallbackCode, number: "" };
  for (const cc of KNOWN_COUNTRY_CODES) {
    if (clean.startsWith(cc) && clean.length > cc.length) {
      return { code: cc, number: clean.slice(cc.length) };
    }
  }
  const m = clean.match(/^(\+\d{1,3})(\d{6,})$/);
  if (m) return { code: m[1], number: m[2] };
  if (clean.startsWith("+")) return { code: clean.slice(0, 4), number: clean.slice(4) };
  return { code: fallbackCode, number: clean };
}

export function combinePhone(code: string, number: string): string {
  const rawNum = number.trim();
  if (!rawNum) return "";
  if (rawNum.startsWith("+")) {
    const digits = rawNum.replace(/\D/g, "");
    return digits ? `+${digits}` : "";
  }
  const codeDigits = code.replace(/\D/g, "");
  const numDigits = rawNum.replace(/\D/g, "");
  if (!numDigits) return "";
  return codeDigits ? `+${codeDigits}${numDigits}` : numDigits;
}

export function isValidE164(phone: string): boolean {
  return /^\+[1-9]\d{7,14}$/.test(phone);
}

export function PhoneField({
  label = "Phone number",
  code,
  number,
  onChangeCode,
  onChangeNumber,
  testIDPrefix = "phone",
}: {
  label?: string;
  code: string;
  number: string;
  onChangeCode: (v: string) => void;
  onChangeNumber: (v: string) => void;
  testIDPrefix?: string;
}) {
  const s = useStyles();
  const { colors } = useTheme();
  return (
    <View style={s.fieldWrap}>
      <Text style={s.fieldLabel}>{label}</Text>
      <View style={s.phoneRow}>
        <TextInput
          testID={`${testIDPrefix}-country-code-input`}
          value={code}
          onChangeText={(v) => {
            const digits = v.replace(/[^\d+]/g, "");
            onChangeCode(digits.startsWith("+") ? digits : digits ? `+${digits}` : "+");
          }}
          placeholder="+91"
          placeholderTextColor={colors.muted}
          keyboardType="phone-pad"
          maxLength={5}
          style={[s.fieldInput, s.codeInput]}
        />
        <TextInput
          testID={`${testIDPrefix}-phone-input`}
          value={number}
          onChangeText={onChangeNumber}
          placeholder="9876543210"
          placeholderTextColor={colors.muted}
          keyboardType="phone-pad"
          style={[s.fieldInput, s.numberInput]}
        />
      </View>
      <View style={s.codeChips}>
        {QUICK_COUNTRY_CODES.map((cc) => {
          const active = code === cc;
          return (
            <Pressable
              key={cc}
              testID={`${testIDPrefix}-code-chip-${cc.slice(1)}`}
              onPress={() => onChangeCode(cc)}
              style={[s.codeChip, active && s.codeChipActive]}
            >
              <Text style={[s.codeChipText, active && s.codeChipTextActive]}>{cc}</Text>
            </Pressable>
          );
        })}
      </View>
      <Text style={s.phoneHint}>
        Enter country code first (e.g. +91 or +1), then the phone number.
      </Text>
    </View>
  );
}

// ---------------- StackHeader ----------------
export function StackHeader({
  title,
  right,
}: {
  title: string;
  right?: React.ReactNode;
}) {
  const s = useStyles();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();

  const goBack = () => {
    if (router.canGoBack()) router.back();
    else router.replace("/");
  };

  return (
    <View style={[s.stackHeader, { paddingTop: insets.top + spacing.xs }]}>
      <Pressable
        testID="header-back-button"
        onPress={goBack}
        style={s.backBtn}
        hitSlop={6}
      >
        <Icon name="chevron-back" size={22} color={colors.onSurface} />
      </Pressable>
      <Text style={s.stackTitle} numberOfLines={1}>
        {title}
      </Text>
      <View style={s.rightSlot}>{right}</View>
    </View>
  );
}

// ---------------- Disclaimer ----------------
export function Disclaimer({ testID }: { testID?: string }) {
  const s = useStyles();
  const { colors } = useTheme();
  return (
    <View testID={testID} style={s.disclaimer}>
      <Icon name="information-circle-outline" size={16} color={colors.muted} />
      <Text style={s.disclaimerText}>
        VitalLink is a prototype wearable monitor. Readings are not clinically
        validated and do not constitute medical diagnosis or replace emergency
        services.
      </Text>
    </View>
  );
}

const useStyles = makeStyles((c) => ({
  toastWrap: {
    position: "absolute",
    left: spacing.lg,
    right: spacing.lg,
    alignItems: "center",
    zIndex: 9999,
  },
  toast: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    borderRadius: radius.md,
    maxWidth: 480,
    width: "100%",
    ...Platform.select({
      ios: {
        shadowColor: "#000",
        shadowOpacity: 0.12,
        shadowRadius: 10,
        shadowOffset: { width: 0, height: 4 },
      },
      android: { elevation: 4 },
      default: { boxShadow: "0 4px 14px rgba(0,0,0,0.14)" } as any,
    }),
  },
  toastText: {
    flex: 1,
    color: "#FFFFFF",
    fontSize: 13,
    fontWeight: "600",
    lineHeight: 18,
  },
  card: {
    backgroundColor: c.surfaceSecondary,
    borderRadius: radius.lg,
    padding: spacing.lg,
    borderWidth: 1,
    borderColor: c.border,
    ...Platform.select({
      ios: {
        shadowColor: "#1A1C1E",
        shadowOpacity: 0.04,
        shadowRadius: 8,
        shadowOffset: { width: 0, height: 2 },
      },
      android: { elevation: 1 },
      default: { boxShadow: "0 1px 4px rgba(26, 28, 30, 0.05)" } as any,
    }),
  },
  button: {
    minHeight: 48,
    borderRadius: radius.md,
    paddingHorizontal: spacing.lg,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: spacing.sm,
  },
  buttonSecondaryBorder: {
    borderWidth: 1,
    borderColor: c.border,
  },
  buttonText: {
    fontSize: 15,
    fontWeight: "700",
  },
  pill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: radius.pill,
  },
  pillText: {
    fontSize: 11,
    fontWeight: "700",
    letterSpacing: 0.2,
  },
  sectionRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginTop: spacing.xl,
    marginBottom: spacing.sm,
  },
  sectionTitle: {
    fontSize: 16,
    fontWeight: "800",
    color: c.onSurface,
    letterSpacing: -0.2,
  },
  fieldWrap: {
    marginBottom: spacing.md,
    gap: 6,
  },
  fieldLabel: {
    fontSize: 13,
    fontWeight: "600",
    color: c.onSurfaceTertiary,
  },
  fieldInput: {
    minHeight: 48,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: c.border,
    backgroundColor: c.surfaceSecondary,
    paddingHorizontal: spacing.md,
    fontSize: 15,
    color: c.onSurface,
  },
  fieldError: {
    fontSize: 12,
    color: c.error,
  },
  phoneRow: {
    flexDirection: "row",
    gap: spacing.sm,
    alignItems: "center",
  },
  codeInput: {
    width: 88,
    textAlign: "center",
    fontWeight: "700",
  },
  numberInput: {
    flex: 1,
  },
  codeChips: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
    marginTop: 2,
  },
  codeChip: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: radius.pill,
    borderWidth: 1,
    borderColor: c.border,
    backgroundColor: c.surfaceSecondary,
  },
  codeChipActive: {
    backgroundColor: c.brandTertiary,
    borderColor: c.brandPrimary,
  },
  codeChipText: {
    fontSize: 12,
    fontWeight: "600",
    color: c.onSurfaceTertiary,
  },
  codeChipTextActive: {
    color: c.brandPrimary,
  },
  phoneHint: {
    fontSize: 12,
    color: c.muted,
    lineHeight: 16,
  },
  stackHeader: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: spacing.md,
    paddingBottom: spacing.sm,
    backgroundColor: c.surface,
    borderBottomWidth: 0.5,
    borderBottomColor: c.divider,
    gap: spacing.sm,
  },
  backBtn: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: "center",
    justifyContent: "center",
  },
  stackTitle: {
    flex: 1,
    fontSize: 18,
    fontWeight: "800",
    color: c.onSurface,
    letterSpacing: -0.3,
  },
  rightSlot: {
    minWidth: 44,
    height: 44,
    alignItems: "flex-end",
    justifyContent: "center",
  },
  disclaimer: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: spacing.sm,
    marginTop: spacing.xl,
    padding: spacing.md,
    borderRadius: radius.md,
    backgroundColor: c.surfaceTertiary,
  },
  disclaimerText: {
    flex: 1,
    fontSize: 12,
    lineHeight: 17,
    color: c.muted,
  },
}));
