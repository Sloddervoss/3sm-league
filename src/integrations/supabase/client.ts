import { createClient } from "@supabase/supabase-js";
import type { Database } from "./types";
import { takePasswordRecoveryCallback } from "@/lib/passwordRecoveryBootstrap";

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL as string | undefined;
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined;

if (!supabaseUrl || !supabaseAnonKey) {
  throw new Error("Missing Supabase environment variables: VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY");
}

const callback = takePasswordRecoveryCallback();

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
