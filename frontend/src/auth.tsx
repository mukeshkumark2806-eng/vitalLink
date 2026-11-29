import * as Linking from "expo-linking";
import * as WebBrowser from "expo-web-browser";
import React, { createContext, useCallback, useContext, useEffect, useState } from "react";
import { Platform } from "react-native";

import { api, initServerUrlOverride, TOKEN_KEY, type User } from "@/src/api";
import { queryClient } from "@/src/query-client";
import { storage } from "@/src/utils/storage";

WebBrowser.maybeCompleteAuthSession();

interface AuthResponse {
  token: string;
  user: User;
}

interface AuthContextValue {
  user: User | null;
  loading: boolean;
  setUser: (u: User | null) => void;
  signIn: (email: string, password: string) => Promise<void>;
  signUp: (name: string, email: string, password: string) => Promise<void>;
  signInWithGoogle: () => Promise<void>;
  signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

function extractSessionId(url: string | null | undefined): string | null {
  if (!url) return null;
  const hashIdx = url.indexOf("#");
  const queryIdx = url.indexOf("?");
  const parts = [
    hashIdx >= 0 ? url.slice(hashIdx + 1) : "",
    queryIdx >= 0 ? url.slice(queryIdx + 1, hashIdx >= 0 ? hashIdx : undefined) : "",
  ].filter(Boolean);
  for (const part of parts) {
    const params = new URLSearchParams(part);
    const sid = params.get("session_id");
    if (sid) return sid;
  }
  return null;
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);

  const exchangeSession = useCallback(async (sessionId: string) => {
    const res = await api<AuthResponse>("/auth/session", {
      method: "POST",
      body: { session_id: sessionId },
      token: null,
    });
    await storage.secureSet(TOKEN_KEY, res.token);
    setUser(res.user);
  }, []);

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        await initServerUrlOverride();
        if (Platform.OS === "web" && typeof window !== "undefined") {
          const sid = extractSessionId(window.location.href);
          if (sid) {
            await exchangeSession(sid);
            window.history.replaceState({}, "", window.location.pathname);
            return;
          }
        }
        const token = await storage.secureGet<string | null>(TOKEN_KEY, null);
        if (token) {
          const me = await api<User>("/auth/me", { token });
          if (active) setUser(me);
        }
      } catch {
        await storage.secureRemove(TOKEN_KEY);
        if (active) setUser(null);
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [exchangeSession]);

  const signIn = useCallback(async (email: string, password: string) => {
    const res = await api<AuthResponse>("/auth/login", {
      method: "POST",
      body: { email, password },
      token: null,
    });
    await storage.secureSet(TOKEN_KEY, res.token);
    queryClient.clear();
    setUser(res.user);
  }, []);

  const signUp = useCallback(async (name: string, email: string, password: string) => {
    const res = await api<AuthResponse>("/auth/register", {
      method: "POST",
      body: { name, email, password },
      token: null,
    });
    await storage.secureSet(TOKEN_KEY, res.token);
    queryClient.clear();
    setUser(res.user);
  }, []);

  const signInWithGoogle = useCallback(async () => {
    const redirectUrl =
      Platform.OS === "web" && typeof window !== "undefined"
        ? window.location.origin
        : Linking.createURL("/");
    const authUrl = `https://auth.emergentagent.com/?redirect=${encodeURIComponent(redirectUrl)}`;
    if (Platform.OS === "web" && typeof window !== "undefined") {
      if (window.location.protocol === "file:" || window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1") {
        throw new Error("Google sign-in requires a hosted HTTPS redirect URL. Use email & password for local desktop mode.");
      }
      window.location.assign(authUrl);
      return;
    }
    const result = await WebBrowser.openAuthSessionAsync(authUrl, redirectUrl);
    if (result.type === "success") {
      const sid = extractSessionId(result.url);
      if (!sid) throw new Error("Google sign-in did not return a session ID.");
      await exchangeSession(sid);
    } else if (result.type !== "cancel" && result.type !== "dismiss") {
      throw new Error("Google sign-in could not be completed.");
    }
  }, [exchangeSession]);

  const signOut = useCallback(async () => {
    await api("/auth/logout", { method: "POST" }).catch(() => {});
    await storage.secureRemove(TOKEN_KEY);
    queryClient.clear();
    setUser(null);
  }, []);

  return (
    <AuthContext.Provider value={{ user, loading, setUser, signIn, signUp, signInWithGoogle, signOut }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error("useAuth must be used inside AuthProvider");
  }
  return ctx;
}
