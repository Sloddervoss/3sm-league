import { MAX_PIT_LANE_SECONDS, MIN_PIT_LANE_SECONDS } from "./pitStops";

type Car = { id: string; group: string };
type Rival = Car & {
  connected: boolean;
  // Signed whole laps plus signed remainder, both positive behind. Not a raw lap-counter delta.
  lapsBehind: number;
  residual: number;
  margin: number;
  // Cumulative net seconds from this frame, including service. Null = unknown cycle.
  cycle: { exitLoss: number; totalLoss: number } | null;
};

type Cut = {
  frame: string; end: number; section: string; rivalId: string; green: boolean;
  ownPitLap: number; rivalPitLap: number;
  // Complete elapsed seconds to the same finish line crossing, including both stops.
  ownSeconds: number; rivalSeconds: number; margin: number;
};

export interface RejoinInput {
  enabled?: boolean;
  frame: string;
  startLap: number;
  green: boolean;
  own: Car;
  fieldSize: number; // independent roster count including self, never inferred from visible rows
  lapSeconds: number;
  stop: { section: string; gross: number; service: number; margin: number; confirmed: boolean };
  stretch: { section: string; seconds: number; green: boolean };
  rivals: readonly Rival[];
  cuts?: { early: Cut; late: Cut } | null;
}

const key = (v: string) => typeof v === "string" && v.length > 0 && v.trim() === v;
const bounded = (n: number, max: number) => Number.isFinite(n) && n >= 0 && n <= max;
const lap = (n: number) => Number.isInteger(n) && bounded(n, 32766);

function compareCuts(input: RejoinInput) {
  const early = input.cuts?.early;
  const late = input.cuts?.late;
  if (!early || !late || early.end !== late.end || early.rivalId !== late.rivalId ||
      early.rivalPitLap !== late.rivalPitLap || !input.rivals.some(r => r.id === early.rivalId) ||
      !(early.ownPitLap < early.rivalPitLap && late.ownPitLap > late.rivalPitLap)) return null;
  for (const c of [early, late]) {
    if (c.frame !== input.frame || c.section !== input.stop.section || c.green !== true ||
        !lap(c.end) || !lap(c.ownPitLap) || !lap(c.rivalPitLap) ||
        c.ownPitLap <= input.startLap || c.ownPitLap >= c.end ||
        !bounded(c.ownSeconds, 604799) || !bounded(c.rivalSeconds, 604799) ||
        c.ownSeconds <= input.stop.gross || c.rivalSeconds <= 0 || !bounded(c.margin, 900)) return null;
  }
  return { earlyAdvantage: (early.rivalSeconds - early.ownSeconds) - (late.rivalSeconds - late.ownSeconds),
    margin: early.margin + late.margin };
}

// Offline, constant relative pace. Margins include pace drift and cycle uncertainty
// through settlement. This requires qualified replay evidence, not the capped widget rows.
export function projectRejoin(input: RejoinInput | null) {
  if (input?.enabled !== true || input.green !== true || !key(input.frame) || !lap(input.startLap) ||
      !key(input.own?.id) || !key(input.own?.group) || !Array.isArray(input.rivals) ||
      input.fieldSize !== input.rivals.length + 1 || input.fieldSize < 2 ||
      !bounded(input.lapSeconds, 3600) || input.lapSeconds <= 0) return null;
  const { stop, stretch } = input;
  if (stop?.confirmed !== true || stretch?.green !== true || !key(stop.section) ||
      stop.section !== stretch.section || !bounded(stop.gross, MAX_PIT_LANE_SECONDS) ||
      stop.gross < MIN_PIT_LANE_SECONDS || !bounded(stop.service, stop.gross) ||
      stop.service === stop.gross || !bounded(stretch.seconds, input.lapSeconds) ||
      stretch.seconds <= 0 || !bounded(stop.margin, MAX_PIT_LANE_SECONDS)) return null;
  const net = stop.gross - stretch.seconds;
  if (net <= 0) return null;
  const ranks = () => ({ overall: { best: 1, worst: 1 }, inClass: { best: 1, worst: 1 } });
  const exit = ranks(), settled = ranks();
  const seen = new Set([input.own.id]);
  for (const row of input.rivals) {
    if (row?.connected !== true || !key(row.id) || !key(row.group) || seen.has(row.id) ||
        !lap(Math.abs(row.lapsBehind)) || !Number.isInteger(row.lapsBehind) ||
        !Number.isFinite(row.residual) || Math.abs(row.residual) >= input.lapSeconds ||
        row.lapsBehind * row.residual < 0 || !bounded(row.margin, MAX_PIT_LANE_SECONDS) ||
        !row.cycle || !bounded(row.cycle.totalLoss, MAX_PIT_LANE_SECONDS) ||
        !bounded(row.cycle.exitLoss, row.cycle.totalLoss)) return null;
    seen.add(row.id);
    const gap = row.lapsBehind * input.lapSeconds + row.residual - net;
    const margin = row.margin + stop.margin + 1e-6; // Keep sub-microsecond ties ambiguous.
    function count(order: typeof exit, loss: number) {
      const groups = row.group === input.own.group ? [order.overall, order.inClass] : [order.overall];
      for (const rank of groups) {
        if (gap + loss < -margin) rank.best++;
        if (gap + loss <= margin) rank.worst++;
      }
    }
    count(exit, row.cycle.exitLoss);
    count(settled, row.cycle.totalLoss);
  }
  return { gross: stop.gross, service: stop.service, net, exit, settled, cut: compareCuts(input) };
}