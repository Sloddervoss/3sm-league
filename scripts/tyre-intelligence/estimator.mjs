// Local replay only. Caller partitions by personal scope, car, layout, compound,
// session type and policy, and is responsible for availability of start fields.
const features = [
  // Fixed comparison scales (°C, litres, lateral g), never fit on future rows.
  ['startTemp', 'temp', 5],
  ['startFuel', 'fuel', 20],
  ['startLoad', 'load', 0.25],
];

function validStart(row) {
  return typeof row?.session === 'string' && row.session.trim().length > 0 &&
    Number.isInteger(row.wheel) && row.wheel >= 0 && row.wheel <= 3 &&
    Number.isSafeInteger(row.start) && row.start >= 0;
}

function valid(row) {
  return validStart(row) &&
    Number.isSafeInteger(row.end) && row.end > row.start &&
    (row.availableAt === undefined || (Number.isSafeInteger(row.availableAt) && row.availableAt >= row.end)) &&
    Number.isSafeInteger(row.laps) && row.laps >= 3 &&
    Number.isFinite(row.rate) && row.rate >= 0 && row.rate <= 5 && row.rate <= 100 / row.laps;
}

function intervals(samples, cutoff = Infinity, target, exclude) {
  // One closing anchor per session and wheel. Quarantine conflicting versions
  // rather than choosing a label by input order. First completed interval wins
  // over later overlaps: a later close cannot revoke evidence used at a cutoff.
  const anchors = new Map();
  const fields = ['start', 'laps', 'rate', 'trainOnly', ...features.flatMap(([key, mean]) => [key, mean])];
  for (const row of samples) {
    // Filter before quarantine: a late revision cannot erase earlier evidence.
    if (!valid(row) || (row.availableAt ?? row.end) >= cutoff) continue;
    // The ledger attempts at most one target per wheel in each scope. Only
    // count its own eligible history, never another wheel's cutoff.
    if (target && (row.wheel !== target.wheel || row.session === target.session)) continue;
    const id = JSON.stringify([row.session, row.wheel, row.end]);
    const anchor = anchors.get(id);
    if (!anchor) anchors.set(id, {row, count:1});
    else {
      anchor.count++;
      if (anchor.row && fields.some(key => (anchor.row[key] ?? null) !== (row[key] ?? null))) anchor.row = null;
    }
  }
  // Classify the whole bucket after reading all variants, independent of order.
  const unique = [];
  for (const {row, count} of anchors.values()) {
    if (!row) exclude?.('conflicting_end_anchor', count);
    else {
      if (count > 1) exclude?.('duplicate_end_anchor', count - 1);
      unique.push(row);
    }
  }
  const lastEnd = new Map();
  return unique.sort((a, b) => a.end - b.end).filter(row => {
    const key = JSON.stringify([row.session, row.wheel]);
    if (row.start < lastEnd.get(key)) {
      exclude?.('overlapping_interval', 1);
      return false;
    }
    lastEnd.set(key, row.end);
    return true;
  });
}

function contextualMedian(history, target, baseline) {
  const known = features.filter(([key]) => Number.isFinite(target[key]));


  // History is already sorted by rate. Only completed intervals may supply
  // means; prefer like-for-like starts if the source exposes them.
  let weights = history.map(row => {
    let distance = 0;
    for (const [key, mean, scale] of known) {
      const value = Number.isFinite(row[key]) ? row[key] : row[mean];
      if (!Number.isFinite(value)) return 0;
      distance += ((value - target[key]) / scale) ** 2;
    }
    // Discount short spans without letting one very long stint dominate.
    return Math.min(row.laps, 8) / (1 + distance);
  });
  if (new Set(history.filter((_, i) => weights[i] > 0).map(row => row.session)).size < 2) {
    weights = history.map(row => Math.min(row.laps, 8));
  }
  const half = weights.reduce((sum, w) => sum + w, 0) / 2;
  let cumulative = 0;
  let lower;
  for (const [i, weight] of weights.entries()) {
    cumulative += weight;
    if (cumulative >= half) lower ??= history[i].rate;
    if (cumulative > half) return (lower + history[i].rate) / 2;
  }
  return baseline;
}

function predictFromClosed(pool, target, skip) {
  const { session, wheel, start } = target;
  if (target.trainOnly) return Object.freeze({session, wheel, start, forecast:null, baseline:null});
  const history = [];
  for (let i = pool.length - 1; i >= 0 && history.length < 30; i--) {
    const row = pool[i];
    if (row.wheel === wheel && row.session !== session && (row.availableAt ?? row.end) < start) history.push(row);
  }
  let baseline = null;
  let forecast = null;
  if (history.length >= 3 && new Set(history.map(row => row.session)).size >= 2) {
    history.sort((a, b) => a.rate - b.rate);
    const mid = Math.floor(history.length / 2);
    baseline = history.length % 2 ? history[mid].rate : (history[mid - 1].rate + history[mid].rate) / 2;
    forecast = contextualMedian(history, target, baseline);
  } else {
    skip?.(history.length < 3 ? 'insufficient_intervals' : 'insufficient_sessions');
  }
  return Object.freeze({ session, wheel, start, forecast, baseline });
}

export function predict(history, target, skip, exclude) {
  if (!validStart(target) || 'end' in target || 'rate' in target || 'laps' in target) {
    throw new TypeError('Expected a valid start without outcome fields');
  }
  return predictFromClosed(intervals(history, target.start, target, exclude), target, skip);
}

export function score(prediction, sample) {
  const { session, wheel, start, forecast, baseline } = prediction;
  if (!valid(sample) || session !== sample.session || wheel !== sample.wheel || start !== sample.start) {
    throw new TypeError('Expected a valid closing sample matching the prediction');
  }
  const { end, rate: actual } = sample;
  return { session, wheel, start, end, forecast, actual, baseline,
    error: forecast === null ? null : Math.abs(forecast - actual) };
}

export function evaluate(samples) {
  const rows = Array.from(samples).filter(valid);
  const closed = intervals(rows);
  const targets = [...closed].sort((a, b) => a.start - b.start || a.wheel - b.wheel || a.end - b.end);
  // Only rebuild a wheel at each cutoff if delayed arrivals could have affected
  // deduplication, conflicts or overlaps. Otherwise just skip unavailable rows.
  const replay = new Map();
  for (let wheel = 0; wheel < 4; wheel++) {
    const raw = rows.filter(row => row.wheel === wheel);
    if (raw.some(row => row.availableAt > row.end) && raw.length !== closed.filter(row => row.wheel === wheel).length) {
      replay.set(wheel, raw);
    }
  }
  const byWheel = [[], [], [], []];
  let next = 0;
  return targets.map(target => {
    const { wheel, start } = target;
    while (next < closed.length && closed[next].end < start) {
      const row = closed[next++];
      byWheel[row.wheel].push(row);
    }
    const pool = replay.has(wheel) ? intervals(replay.get(wheel), start) : byWheel[wheel];
    return score(predictFromClosed(pool, target), target);
  });
}
// Shared with the opt-in intake audit.
export { intervals };
