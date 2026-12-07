import { createClient } from "@supabase/supabase-js";
import type { Database } from "./types";

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL as string | undefined;
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined;

if (!supabaseUrl || !supabaseAnonKey) {
  throw new Error("Missing Supabase environment variables: VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY");
}

// Claim recovery fragments before the normal client can turn them into a
// persisted login. The reset uses a separate, in-memory client instead.
export function readRecoveryCallback(url: URL) {
  const hash = new URLSearchParams(url.hash.slice(1));
  const onAuth = url.pathname === "/auth/" || url.pathname === "/auth";
  const recovery = hash.get("type") === "recovery" && (onAuth || url.pathname === "/");
  const expired = onAuth && (url.searchParams.has("reset") || hash.get("error_code") === "otp_expired" || url.searchParams.get("error_code") === "otp_expired");
  if (!recovery && !expired) return null;
  const access_token = hash.get("access_token");
  const refresh_token = hash.get("refresh_token");
  return { tokens: recovery && access_token && refresh_token ? { access_token, refresh_token } : null };
}

const callback = typeof window === "undefined" ? null : readRecoveryCallback(new URL(window.location.href));
if (callback) window.history.replaceState(window.history.state, "", "/auth/?reset=1");

export const supabase = createClient<Database>(supabaseUrl, supabaseAnonKey);

const recoveryClient = callback?.tokens ? createClient<Database>(supabaseUrl, supabaseAnonKey, {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false, storageKey: "3sm-password-recovery" },
}) : null;

// One verification even if React remounts the page. Never use a normal login
// as fallback; an invalid link must not edit the account already signed in.
const recoveryTokens = callback?.tokens;
if (callback) callback.tokens = null;
export const passwordRecovery = recoveryClient && recoveryTokens ? {
  session: recoveryClient.auth.setSession(recoveryTokens).then(({ data, error }) => error ? null : data.user?.email ?? null).catch(() => null),
  update: async (password: string) => {
    const { error } = await recoveryClient.auth.updateUser({ password });
    if (!error) await recoveryClient.auth.signOut({ scope: "local" }).catch(() => {});
    return error;
  },
} : null;
