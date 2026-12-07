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

type Callback = NonNullable<ReturnType<typeof readRecoveryCallback>>;
let captured: Callback | null = null;

// Run before the Pitwall bootstrap strips every remaining URL fragment.
export function capturePasswordRecoveryFromLocation() {
  if (typeof window === "undefined") return;
  const callback = readRecoveryCallback(new URL(window.location.href));
  if (!callback) return;
  captured = callback;
  window.history.replaceState(window.history.state, "", "/auth/?reset=1");
}

export function takePasswordRecoveryCallback() {
  const callback = captured;
  captured = null;
  return callback;
}
