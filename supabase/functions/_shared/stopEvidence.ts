// Pure validator shared by ingest and the Pitwall read adapter. No client commands.
const optional = ['fuelLevelPct', 'driverCarFuelMaxLtr', 'driverCarMaxFuelPct', 'classMaxFuelPct',
  'driverPitTrkPct', 'entryPct', 'stallPct', 'exitPct', 'visitEndSeconds'] as const;
export type StopEvidence = Record<typeof optional[number], number | null> & {
  revision: 1; transportSessionId: string; sequence: number; observedSessionId: string;
  trackId: number; carId: string; currentDriverId: string; sessionTimeSeconds: number;
  completedLaps: number; lapDistancePct: number; fuelLitres: number;
};
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const id = (v: unknown) => typeof v === 'string' && v.trim().length > 0 && v.length <= 120;
const number = (v: unknown, max: number) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= max;

export function parseStopEvidence(value: unknown, frame: unknown): StopEvidence | null {
  if (!object(value) || !object(frame) || frame.protocolVersion !== 3) return null;
  const { identity, session, timing, track, fuel } = frame;
  if (!object(identity) || !object(session) || !object(timing) || !object(track) || !object(fuel) ||
      session.sessionState !== 'racing' || typeof session.sessionType !== 'string' || session.sessionType.toLowerCase() !== 'race' ||
      session.isInCar !== true || session.pitLaneOpen !== true || track.onPitRoad !== false ||
      (Array.isArray(session.flags) && session.flags.includes('checkered'))) return null;
  const bound = {
    revision: 1, transportSessionId: frame.transportSessionId, sequence: frame.sequence,
    observedSessionId: session.observedSessionId, trackId: identity.trackId, carId: identity.carId,
    currentDriverId: identity.currentDriverId, sessionTimeSeconds: session.sessionTimeSeconds,
    completedLaps: timing.completedLaps, lapDistancePct: track.lapDistancePct, fuelLitres: fuel.fuelLitres,
  };
  if (![bound.transportSessionId, bound.observedSessionId, bound.carId, bound.currentDriverId].every(id) ||
      ![bound.sequence, bound.trackId, bound.completedLaps].every(Number.isSafeInteger) ||
      !number(bound.sequence, Number.MAX_SAFE_INTEGER) || !number(bound.trackId, 2147483647) || bound.trackId === 0 ||
      !number(bound.completedLaps, 100000) || !number(bound.sessionTimeSeconds, 604800) ||
      !number(bound.lapDistancePct, 1) || !number(bound.fuelLitres, 250)) return null;
  const keys = Object.keys(value);
  if (keys.length !== Object.keys(bound).length + optional.length ||
      Object.entries(bound).some(([key, expected]) => !keys.includes(key) || value[key] !== expected)) return null;
  for (const key of optional) {
    const max = key === 'visitEndSeconds' ? 604800 : key === 'driverCarFuelMaxLtr' ? 250 : 1;
    if (!keys.includes(key) || (value[key] !== null && !number(value[key], max))) return null;
  }
  return { ...value } as StopEvidence;
}
