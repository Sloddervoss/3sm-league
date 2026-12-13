import { useEffect, useLayoutEffect, useReducer, useRef } from "react";

interface Frame {
  /** Toegang: actor/event/team of device. */
  scope: string;
  /**
   * Bewezen bron: sessie + fysieke auto + circuit. De fence/watermark hoort aan
   * deze identiteit, niet alleen aan de toegang. Zonder dit veld blijft de
   * bestaande scope leidend (bijvoorbeeld in geïsoleerde tests).
   */
  identity?: string;
  received: unknown;
  captured: unknown;
  failed: boolean;
  wrongSource?: boolean;
}
const time = (value: unknown) => typeof value === "string" ? Date.parse(value) : NaN;

export function telemetryState(frame: Frame, now: number, fence = -Infinity) {
  const received = time(frame.received);
  const captured = time(frame.captured);
  const measured = Number.isFinite(captured) ? captured : received;
  const age = now - measured;
  const status = frame.wrongSource ? "source" : frame.failed ? "error"
    : !Number.isFinite(captured) || captured > now ? "invalid"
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
  // De fence/watermark hangt aan de bewezen bron, niet alleen aan de toegang.
  const binding = frame.identity ? `${frame.scope}\u0000${frame.identity}` : frame.scope;
  const last = useRef({scope:binding, high:-Infinity, fence:-Infinity});
  const previous = last.current.scope === binding ? last.current : {scope:binding, high:-Infinity, fence:-Infinity};
  const now = Date.now();
  const captured = time(frame.captured);
  const high = Number.isFinite(captured) && captured <= now && !frame.wrongSource ? Math.max(previous.high,captured) : previous.high;
  const failed = frame.failed || frame.wrongSource;
  const fence = failed ? high : previous.fence;
  const state = telemetryState(frame,now,fence);
  useLayoutEffect(() => {
    last.current = {scope:binding,high,fence};
  },[binding, high, fence]);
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