import { useEffect, useLayoutEffect, useReducer, useRef } from "react";

interface Frame {
  scope: string;
  received: unknown;
  captured: unknown;
  failed: boolean;
  wrongSource?: boolean;
}
const time = (value: unknown) => typeof value === "string" ? Date.parse(value) : NaN;

export function telemetryState(frame: Frame, now: number, fence = -Infinity) {
  const received = time(frame.received);
  const captured = time(frame.captured);
  const age = now - Math.min(received, captured);
  const status = frame.wrongSource ? "source" : frame.failed ? "error"
    : !Number.isFinite(age) || Math.max(received, captured) > now ? "invalid"
    : captured <= fence ? "waiting"
    : age >= 10000 ? "stale" : age >= 3000 ? "delayed" : "live";
  const message = {
    source: "Andere bron — geen advies.", error: "Verbinding onderbroken — geen advies.",
    invalid: "Geen geldige actuele meting — geen advies.", waiting: "Wachten op een nieuwe meting na uitval.",
    stale: "Geen actuele telemetrie — geen advies.", delayed: `Telemetrie vertraagd (${Math.floor(age/1000)} s) — advies gepauzeerd.`, live: "",
  }[status];
  return {status, message, age, canAdvise: status === "live"};
}

/** Deadlines only, no extra network requests. A receipt is not a new capture. */
export function useTelemetryState(frame: Frame) {
  const [, tick] = useReducer((n: number) => n + 1, 0);
  const last = useRef({scope:frame.scope, high:-Infinity, fence:-Infinity});
  const previous = last.current.scope === frame.scope ? last.current : {scope:frame.scope, high:-Infinity, fence:-Infinity};
  const now = Date.now();
  const captured = time(frame.captured);
  const high = Number.isFinite(captured) && captured <= now && !frame.wrongSource ? Math.max(previous.high,captured) : previous.high;
  const failed = frame.failed || frame.wrongSource;
  const fence = failed ? high : previous.fence;
  const state = telemetryState(frame,now,fence);
  useLayoutEffect(() => {
    last.current = {scope:frame.scope,high,fence};
  },[frame.scope, high, fence]);
  useEffect(() => {
    const refresh = () => tick();
    const next = state.status === "live" ? 3000 : state.status === "delayed" ? (Math.floor(state.age/1000)+1)*1000 : null;
    const timer = next == null ? undefined : window.setTimeout(refresh,Math.max(1,next-state.age-(Date.now()-now)));
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("pageshow",refresh);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange",refresh);
      window.removeEventListener("pageshow",refresh);
    };
  },[state.status,state.age,now]);
  return state;
}
