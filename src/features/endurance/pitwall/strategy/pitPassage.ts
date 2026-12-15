/** Track progress is a fraction of a lap, not a physical pit-lane length. */
export interface PitPassage {
  current: number;
  entry: number;
  boxAfterEntry: number;
}

interface Visit {
  entryPct: number | null;
  exitPct: number | null;
  stallPct: number | null;
  driverPitTrkPct: number | null;
  lapDistancePct: number;
  visitEndSeconds: number | null;
  sessionTimeSeconds: number;
}
const point = (p: number | null): p is number => p != null && Number.isFinite(p) && p >= 0 && p < 1;
const forward = (from: number, to: number) => to >= from ? to - from : 1 - from + to;

export function qualifyPassage(v: Visit): PitPassage | null {
  const { entryPct: entry, exitPct: exit, stallPct: stall, driverPitTrkPct: box, lapDistancePct: current } = v;
  if (!point(entry) || !point(exit) || !point(stall) || !point(box) || !point(current) ||
      v.visitEndSeconds == null || !(v.visitEndSeconds > 0 && v.visitEndSeconds <= v.sessionTimeSeconds)) return null;
  const length = forward(entry, exit);
  const boxAfterEntry = forward(entry, box);
  const observed = forward(entry, stall);
  // Reject reversed/ambiguous arcs and a stall not corroborating the assigned box.
  if (length >= 0.5 || boxAfterEntry <= 0 || boxAfterEntry >= length || observed <= 0 ||
      observed >= length || Math.abs(observed - boxAfterEntry) > 0.001) return null;
  return { current, entry, boxAfterEntry };
}

export function boxDistance(path: PitPassage | null, laps: number | null): number | null {
  if (!path || laps == null || !Number.isSafeInteger(laps) || laps < 0) return null;
  // PIT THIS LAP and the first passage both require the current lap's entry.
  // Do not wrap a missed entry or move a late box back one lap to fit the deadline.
  const toEntry = Math.max(0, laps - 1) + (path.entry - path.current);
  if (toEntry <= 0) return null;
  return Number((toEntry + path.boxAfterEntry).toFixed(10));
}

interface Tank {
  driverCarFuelMaxLtr: number | null;
  driverCarMaxFuelPct: number | null;
  classMaxFuelPct: number | null;
  fuelLevelPct: number | null;
  fuelLitres: number;
}

export function allowedFuel(t: Tank, capacity: number | null): number | null {
  const { driverCarMaxFuelPct: fraction, fuelLevelPct: level } = t;
  if (capacity == null || !Number.isFinite(capacity) || capacity <= 0 || t.driverCarFuelMaxLtr !== capacity ||
      fraction == null || !(fraction > 0 && fraction <= 1) || fraction !== t.classMaxFuelPct ||
      level == null || !(level > 0 && level <= 1) || !(t.fuelLitres > 0)) return null;
  // Cross-check the denominator against raw FuelLevelPct, not connector-derived fuelPct.
  // Allow only float conversion noise. Apply the class/driver restriction once.
  if (Math.abs(t.fuelLitres / level - capacity) > capacity * 0.00001) return null;
  const limit = capacity * fraction;
  return t.fuelLitres <= limit ? limit : null;
}
