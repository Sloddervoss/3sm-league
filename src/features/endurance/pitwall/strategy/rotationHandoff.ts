// Offline Endurance replay. Whole seconds since race start, [from, until).
// Scope binds event, team, session and immutable plan revision. Rules are supplied
// by the replay, never inferred from generic fair-share defaults or online status.
type Slot = { id: string; driver: string | null; from: number; until: number };
type Driver = { id: string; from: number; until: number; stintLimit: number | null;
  minimum: number | null; maximum: number | null };
type Window = { scope: string; stint: string; earliest: number; latest: number };
export interface HandoffInput {
  enabled?: boolean;
  scope: string;
  now: number;
  end: number;
  actual?: { scope: string; driver: string; at: number; verified: boolean } | null;
  confirmation?: { scope: string; driver: string; stint: string; at: number; explicit: boolean; ready: boolean } | null;
  window?: Window | null;
  drivers: readonly Driver[];
  stints: readonly Slot[];
}
const id = (v: unknown): v is string => typeof v === "string" && v !== "" && v.trim() === v;
const seconds = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
type Issue = "driverMismatch" | "windowUnknown" | "availability" | "stint" | "driving" | "rulesUnknown" | "unassigned";

// Only the common boundary moves. Durations and driver totals are linear in it,
// so testing both extremes covers the entire proposed interval.
function audit(slots: Slot[], drivers: Map<string, Driver>, issues: Set<Issue>) {
  const totals = new Map<string, number>();
  for (const slot of slots) {
    const driver = slot.driver && drivers.get(slot.driver);
    if (!driver) continue;
    if (slot.from < driver.from || slot.until > driver.until) issues.add("availability");
    const duration = slot.until - slot.from;
    if (!seconds(driver.stintLimit) || !driver.stintLimit) issues.add("rulesUnknown");
    else if (duration > driver.stintLimit) issues.add("stint");
    totals.set(driver.id, (totals.get(driver.id) ?? 0) + duration);
  }
  for (const d of drivers.values()) {
    const total = totals.get(d.id) ?? 0;
    if (!seconds(d.minimum) || !seconds(d.maximum) || d.minimum > d.maximum) issues.add("rulesUnknown");
    else if (total < d.minimum || total > d.maximum) issues.add("driving");
  }
}

export function compareHandoff(input: HandoffInput | null) {
  if (input?.enabled !== true || !id(input.scope) || !seconds(input.now) || !seconds(input.end) ||
      input.now >= input.end || !Array.isArray(input.stints) || !Array.isArray(input.drivers)) return null;
  const { scope, now, confirmation: ack, actual: live } = input;
  const drivers = new Map<string, Driver>();
  for (const d of input.drivers) {
    if (!id(d?.id) || drivers.has(d.id) || !seconds(d.from) || !seconds(d.until) || d.from >= d.until) return null;
    drivers.set(d.id, d);
  }
  const ids = new Set<string>();
  let unassignedSeconds = input.end;
  for (const s of input.stints) {
    if (!id(s?.id) || ids.has(s.id) || !seconds(s.from) || !seconds(s.until) || s.from >= s.until || s.until > input.end) return null;
    ids.add(s.id);
    if (id(s.driver) && drivers.has(s.driver)) unassignedSeconds -= s.until - s.from;
  }
  const slots: Slot[] = [...input.stints].sort((a, b) => a.from - b.from);
  if (slots.some((s, i) => i > 0 && s.from < slots[i - 1].until)) return null;
  const issues = new Set<Issue>();
  if (unassignedSeconds) issues.add("unassigned");
  const fresh = (at: number, age: number) => seconds(at) && at <= now && now - at <= age;
  const actual = live?.verified === true && live.scope === scope && id(live.driver) && fresh(live.at, 10) ? live.driver : null;
  const current = slots.find(s => s.from <= now && now < s.until);
  if (!actual || !current || actual !== current.driver || !live || live.at < current.from) issues.add("driverMismatch");
  const upcoming = slots.find(s => s.from > now && s.driver !== current?.driver);
  const next = upcoming && id(upcoming.driver) && drivers.has(upcoming.driver) ? upcoming.driver : null;
  const outgoing = upcoming && slots[slots.indexOf(upcoming) - 1];
  const w = input.window;
  const window = current && outgoing && upcoming && next && outgoing.until === upcoming.from && w?.scope === scope &&
    w.stint === upcoming.id && seconds(w.earliest) && seconds(w.latest) && w.earliest > outgoing.from &&
    w.earliest <= upcoming.from && w.latest >= upcoming.from && w.latest < upcoming.until ? w : null;
  if (!window) issues.add("windowUnknown");
  if (window) {
    for (const boundary of [Math.max(now, window.earliest), window.latest]) {
      audit(slots.map(s => s === outgoing ? { ...s, until: boundary } :
        s === upcoming ? { ...s, from: boundary } : s), drivers, issues);
    }
  } else audit(slots, drivers, issues);
  const confirmed = !issues.size && next && ack?.explicit === true && ack.scope === scope &&
    ack.stint === upcoming?.id && ack.driver === next && fresh(ack.at, 60);
  const readiness = confirmed && ack.ready === true ? "ready" : confirmed && ack.ready === false ? "notReady" : "unknown";
  return { actual, next, window, preparationSeconds: window ? Math.max(0, window.earliest - now) : null,
    unassignedSeconds, readiness, issues: [...issues] };
}
export type HandoffReport = ReturnType<typeof compareHandoff>;