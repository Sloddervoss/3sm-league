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
  /** Server receipt of confirmed loss, independent of the sender clock. */
  failedAt?: string | null;
  wrongSource?: boolean;
}
const time = (value: unknown) => typeof value === "string" ? Date.parse(value) : NaN;

// Plan from query completion, not Date.now() on every render: a changing
// interval would repeatedly reset the query timer. Keep the usual 1 Hz,
// leaving 350 ms for the round trip if the frame already arrived late.
// Never refresh a timestamp or change the independent three-second cutoff.
export function telemetryPollInterval(captured: unknown, received: unknown, updatedAt: number) {
  const captureAge = updatedAt - time(captured);
  const receiptAge = updatedAt - time(received);
  const age = Math.max(captureAge, receiptAge);
  if (!(captureAge >= 0 && receiptAge >= 0 && age < 2700)) return 1000;
  return Math.min(1000, Math.max(300, 2650 - age));
}

export function deviceHealthLost(health: {
  received_at?: string | null;
  game_connected?: boolean | null;
  telemetry_available?: boolean | null;
} | null | undefined, received: unknown) {
  const at = time(health?.received_at);
  const receipt = time(received);
  return (health?.game_connected === false || health?.telemetry_available === false) &&
    Number.isFinite(at) && (!Number.isFinite(receipt) || at >= receipt);
}

export function telemetryState(frame: Frame, now: number, fence = -Infinity, firstReceipt = Infinity) {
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
  // Server receipt governs visibility; capture time still gates advice. Bound
  // the offset so a newly delivered historical sample cannot revive the screen.
  const receiptAge = now - Math.min(received, firstReceipt);
  const canDisplay = !frame.wrongSource && !frame.failed && captured > fence &&
    Math.abs(received - captured) < 10000 && received <= now && receiptAge >= 0 && receiptAge < 10000;
  return {status, message, age, canDisplay, canAdvise: status === "live" && receiptAge < 3000 && canDisplay};
}

/** Deadlines only, no extra network requests. A receipt is not a new capture. */
export function useTelemetryState(frame: Frame) {
  const [, tick] = useReducer((n: number) => n + 1, 0);
  // De fence/watermark hangt aan de bewezen bron, niet alleen aan de toegang.
  const binding = frame.identity ? `${frame.scope}\u0000${frame.identity}` : frame.scope;
  const initial = {scope:binding, high:-Infinity, fence:-Infinity, receipt:-Infinity, loss:-Infinity};
  const last = useRef(initial);
  const previous = last.current.scope === binding ? last.current : initial;
  const now = Date.now();
  const captured = time(frame.captured);
  const received = time(frame.received);
  const valid = !frame.wrongSource && Number.isFinite(received) && received <= now &&
    Math.abs(received - captured) < 10000;
  const advances = valid && captured > previous.high;
  const high = advances ? captured : previous.high;
  // Repeated polls or re-delivery of one capture never extend its lifetime.
  const receipt = advances ? received : previous.receipt;
  // A late response can carry a newer capture that was still received before
  // the outage. Compare server times only; re-delivery cannot lift either fence.
  const failedAt = time(frame.failedAt);
  const loss = frame.failed && Number.isFinite(failedAt) ? Math.max(previous.loss, failedAt) : previous.loss;
  const fence = frame.failed || receipt <= loss ? high : previous.fence;
  const state = telemetryState(frame, now, captured < high ? high : fence, receipt);
  useLayoutEffect(() => {
    last.current = {scope:binding,high,fence,receipt,loss};
  },[binding, high, fence, receipt, loss]);
  useEffect(() => {
    const refresh = () => tick();
    const next = state.status === "live" ? 3000 : state.status === "delayed" ? (Math.floor(state.age/1000)+1)*1000 : null;
    const deadline = Math.min(next == null ? Infinity : captured + next,
      state.canDisplay ? receipt + (state.canAdvise ? 3000 : 10000) : Infinity);
    const timer = Number.isFinite(deadline) ? window.setTimeout(refresh, Math.max(1,deadline-Date.now())) : undefined;
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("pageshow",refresh);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange",refresh);
      window.removeEventListener("pageshow",refresh);
    };
  },[state.status,state.age,state.canDisplay,state.canAdvise,captured,receipt]);
  return state;
}