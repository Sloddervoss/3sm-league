const natural = n => Number.isSafeInteger(n) && n >= 0;
const litres = n => Number.isFinite(n) && n >= 0;
const validFrame = f => natural(f?.seq) && natural(f.at) && natural(f.lap) &&
  typeof f.pit === 'boolean' && litres(f.fuel) && natural(f.measured) && f.measured <= f.at;
const validWheel = (f, w) => Array.isArray(f.sets) && natural(f.sets[w]) &&
  Array.isArray(f.wear) && Number.isFinite(f.wear[w]) && f.wear[w] >= 0 && f.wear[w] <= 100;

function mean(rows, key) {
  const values = rows.map(row => row[key]).filter(n => Number.isFinite(n) && (key !== 'fuel' || n >= 0));
  return values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
}

// A stop is evaluated atomically at exit. Never ascribe the exit answer to
// earlier frames, or assume a carried pit-entry reading describes service.
function service(visit, w) {
  const [before] = visit;
  const exit = visit.at(-1);
  let rise = false;
  let refresh;
  let increment;
  for (let i = 1; i < visit.length; i++) {
    const prev = visit[i - 1], f = visit[i];
    if (!validWheel(prev, w) || !validWheel(f, w)) return 'missing_data';
    if (f.sets[w] !== prev.sets[w]) {
      if (increment || f.sets[w] !== prev.sets[w] + 1) return 'counter_conflict';
      increment = f;
    }
    if (f.wear[w] !== prev.wear[w]) {
      if (i === 1 || f.measured <= prev.at || f.at - f.measured > 5000) return 'stale_wear';
      if (rise) return 'wear_increase';
      rise = f.wear[w] > prev.wear[w];
      refresh = f;
    }
  }
  const continuation = exit.answer === 'fuel' || exit.answer === 'none';
  if (continuation && increment) return 'counter_conflict';
  if (!refresh || refresh.measured !== exit.measured || refresh.lap !== exit.lap || (increment && refresh.at < increment.at)) return 'stale_wear';
  if (continuation) {
    if (exit.answer === 'none' && visit.some((f, i) => i && f.fuel > visit[i - 1].fuel)) return 'fuel_increase';
    return rise ? 'wear_increase' : 'continue';
  }
  // 0 -> 1 can be channel initialization. A manual confirmation still
  // needs a fresh per-corner observation, not an assumed full set.
  const automatic = exit.answer === null && increment && before.sets[w] > 0;
  if (!automatic && exit.answer !== 'tyres') return 'unknown_pit';
  return exit.wear[w] > before.wear[w] ? 'start' : 'unproven_change';
}

/** One pre-scoped session, in receipt order. Rejections count wheel events. */
export function extract(frames, laps, {includeOpen = false} = {}) {
  const samples = [], rejected = {};
  // Count each pair of frame objects once within this block, even if all
  // four wheels share it. A short pair does not prove a physical stint.
  const shortAnchorPairs = {zeroLaps:0, oneLap:0, twoLaps:0};
  const lastShortEnd = new Map();
  const byLap = new Map();
  for (const row of laps) {
    if (natural(row?.lap)) byLap.set(row.lap, byLap.has(row.lap) ? null : row);
  }
  const anchors = Array(4).fill(null);
  function reject(w, reason) {
    rejected[reason] = (rejected[reason] ?? 0) + 1;
    anchors[w] = null;
  }
  function observe(w, f) {
    const start = anchors[w];
    anchors[w] = f;
    if (!start) return;
    const distance = f.lap - start.lap;
    const rate = (start.wear[w] - f.wear[w]) / distance;
    const rows = [];
    let reason;
    if (distance < 3) {
      reason = 'too_short';
      if (includeOpen && lastShortEnd.get(start) !== f) {
        lastShortEnd.set(start, f);
        shortAnchorPairs[['zeroLaps','oneLap','twoLaps'][distance]]++;
      }
    }
    else if (rate > 5 || rate <= 0) reason = 'implausible_rate';
    else {
      for (let lap = start.lap + 1; lap < f.lap; lap++) {
        const row = byLap.get(lap);
        if (row?.clean !== true) { reason = 'lap_coverage'; break; }
        rows.push(row);
      }
    }
    if (reason) {
      // Reject this pair; the independently fresh endpoint can start another.
      rejected[reason] = (rejected[reason] ?? 0) + 1;
      return;
    }
    samples.push({ wheel: w, start: start.at, end: f.at, laps: distance, rate,
      temp: mean(rows, 'temp'), fuel: mean(rows, 'fuel'), load: mean(rows, 'load') });
  }

  let prev, visit;
  for (const f of frames) {
    const invalid = !validFrame(f) || (f.answer != null && (!prev?.pit || f.pit));
    if (invalid || (prev && (f.seq <= prev.seq || f.at <= prev.at || f.lap < prev.lap || f.measured < prev.measured))) {
      for (let w = 0; w < 4; w++) reject(w, invalid ? 'invalid_frame' : 'discontinuity');
      prev = visit = undefined;
      continue;
    }
    if (f.pit) {
      if (prev && !prev.pit) visit = [prev];
      visit?.push(f);
    } else if (prev?.pit) {
      visit?.push(f);
      for (let w = 0; w < 4; w++) {
        const action = visit ? service(visit, w) : 'missing_entry';
        if (action === 'start') anchors[w] = f;
        else if (action === 'continue') observe(w, f);
        else reject(w, action);
      }
      visit = undefined;
    } else if (prev) {
      for (let w = 0; w < 4; w++) {
        if (!validWheel(f, w) || !validWheel(prev, w)) reject(w, 'missing_data');
        else if (f.sets[w] !== prev.sets[w]) reject(w, 'counter_conflict');
        else if (f.fuel > prev.fuel) reject(w, 'fuel_increase');
        else if (f.wear[w] > prev.wear[w]) reject(w, 'wear_increase');
        else if (f.wear[w] < prev.wear[w]) {
          if (f.measured <= prev.at || f.at - f.measured > 5000) reject(w, 'stale_wear');
          else observe(w, f);
        }
      }
    }
    prev = f;
  }
  if (prev?.pit) for (let w = 0; w < 4; w++) reject(w, 'missing_exit');
  if (includeOpen) return { samples, rejected, anchors, shortAnchorPairs };
  return { samples, rejected };
}
