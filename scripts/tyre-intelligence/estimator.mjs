// Local replay only. Caller partitions by personal scope, car, layout, compound,
// session type and policy, and is responsible for availability of start fields.
const features = [
  // Fixed comparison scales (°C, litres, lateral g), never fit on future rows.
  ['startTemp', 'temp', 5],
  ['startFuel', 'fuel', 20],
  ['startLoad', 'load', 0.25],
];

function valid(row) {
  return typeof row?.session === 'string' && row.session.trim().length > 0 &&
    Number.isInteger(row.wheel) && row.wheel >= 0 && row.wheel <= 3 &&
    Number.isSafeInteger(row.start) && row.start >= 0 &&
    Number.isSafeInteger(row.end) && row.end > row.start &&
    Number.isSafeInteger(row.laps) && row.laps >= 3 &&
    Number.isFinite(row.rate) && row.rate >= 0 && row.rate <= 5 && row.rate <= 100 / row.laps;
}

function intervals(samples) {
  // One closing anchor per session and wheel. Quarantine conflicting versions
  // rather than choosing a label by input order. First completed interval wins
  // over later overlaps: a later close cannot revoke evidence used at a cutoff.
  const anchors = new Map();
  const fields = ['start', 'laps', 'rate', ...features.flatMap(([key, mean]) => [key, mean])];
  for (const row of samples) {
    if (!valid(row)) continue;
    const id = JSON.stringify([row.session, row.wheel, row.end]);
    const previous = anchors.get(id);
    if (previous === undefined) anchors.set(id, row);
    else if (previous && fields.some(key => (previous[key] ?? null) !== (row[key] ?? null))) {
      anchors.set(id, null);
    }
  }
  const lastEnd = new Map();
  return [...anchors.values()].filter(Boolean).sort((a, b) => a.end - b.end).filter(row => {
    const key = JSON.stringify([row.session, row.wheel]);
    if (row.start < lastEnd.get(key)) return false;
    lastEnd.set(key, row.end);
    return true;
  });
}

function contextualMedian(history, target, baseline) {
  const known = features.filter(([key]) => Number.isFinite(target[key]));
  if (!known.length) return baseline;

  // History is already sorted by rate. Only completed intervals may supply
  // means; prefer like-for-like starts if the source exposes them.
  const weights = history.map(row => {
    let distance = 0;
    for (const [key, mean, scale] of known) {
      const value = Number.isFinite(row[key]) ? row[key] : row[mean];
      if (!Number.isFinite(value)) return 0;
      distance += ((value - target[key]) / scale) ** 2;
    }
    // Discount short spans without letting one very long stint dominate.
    return Math.min(row.laps, 8) / (1 + distance);
  });
  if (new Set(history.filter((_, i) => weights[i] > 0).map(row => row.session)).size < 2) return baseline;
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

export function evaluate(samples) {
  const closed = intervals(samples);
  const targets = [...closed].sort((a, b) => a.start - b.start || a.wheel - b.wheel || a.end - b.end);
  const byWheel = [[], [], [], []];
  let next = 0;
  return targets.map(target => {
    const { session, wheel, start, end, rate: actual } = target;
    while (next < closed.length && closed[next].end < start) {
      const row = closed[next++];
      byWheel[row.wheel].push(row);
    }
    const pool = byWheel[wheel];
    const history = [];
    for (let i = pool.length - 1; i >= 0 && history.length < 30; i--) {
      if (pool[i].session !== session) history.push(pool[i]);
    }
    let baseline = null;
    let forecast = null;
    if (history.length >= 3 && new Set(history.map(row => row.session)).size >= 2) {
      history.sort((a, b) => a.rate - b.rate);
      const mid = Math.floor(history.length / 2);
      baseline = history.length % 2 ? history[mid].rate : (history[mid - 1].rate + history[mid].rate) / 2;
      forecast = contextualMedian(history, target, baseline);
    }
    return { session, wheel, start, end, forecast, actual, baseline,
      error: forecast === null ? null : Math.abs(forecast - actual) };
  });
}
