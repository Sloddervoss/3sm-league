import { extract } from './intervals.mjs';
import { endpointSnapshot } from './tyrecycle.mjs';
import { evaluate } from './estimator.mjs';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

function prepare(frames) {
  let entry;
  return frames.map((f,i) => {
    const previous = frames[i-1];
    let answer = null, known = f.received, confirmedAt = null;
    if (f.pit && previous?.pit === false) entry = f;
    if (!f.pit) {
      const proof = entry?.confirmation;
      if (previous?.pit && proof && Number.isSafeInteger(proof.time) && proof.time >= entry.received && proof.time <= f.received+600000) {
        answer = proof.answer === 'both' ? 'tyres' : proof.answer;
        confirmedAt = proof.time;
        known = Math.max(known,confirmedAt);
      }
      entry = null;
    }
    // The connector timestamps the frame before reading the tyre snapshot.
    const at = f.trigger === 'sim_refresh' && Number.isSafeInteger(f.at) && f.measured > f.at && f.measured-f.at <= 25
      ? f.measured : f.at;
    // Telemetry gives completed laps; lap summaries number the current lap.
    const lap = Number.isSafeInteger(f.lap) && f.lap >= 0 ? f.lap + 1 : null;
    return {...f, lap, capturedAt:f.at, at, answer, known, confirmedAt};
  });
}

function features(first, laps) {
  const prior = laps.filter(l => l.clean === true && l.lap === first.lap-1 &&
    Number.isSafeInteger(l.ended) && l.ended >= 0 && l.ended < first.at &&
    Number.isSafeInteger(l.received) && l.received >= 0 && l.received < first.at);
  return {startFuel:first.fuel, startTemp:prior.length===1 ? prior[0].temp : null,
    startLoad:prior.length===1 ? prior[0].load : null};
}

const late = f => f.confirmedAt !== null && f.confirmedAt > f.at;

// Only consume an entire private snapshot. Numeric groups are snapshot-local.
export function collect(rows, {diagnoseCycles = false} = {}) {
  const tyreCycles = diagnoseCycles === true ? [] : null;
  const snapshot = tyreCycles ? endpointSnapshot() : null;
  const groups = new Map(), latest = new Map(), report = {};
  for (const row of rows) {
    const {kind, group, session, frames, laps} = row;
    const validGroup = (Number.isSafeInteger(group) && group > 0) ||
      (typeof group === 'string' && /^[a-f0-9]{64}$/.test(group));
    if (!['race','practice','offline testing'].includes(kind) || !validGroup ||
        typeof session !== 'string' || !session.trim()) throw Error('Invalid scope');
    const stats = report[kind] ??= {blocks:0, frames:0, cleanLaps:0, rejected:{}, wheels:[]};
    stats.blocks++;
    stats.frames += frames.length;
    stats.cleanLaps += laps.filter(l => l.clean === true).length;
    const key = `${kind}:${group}`;
    if (!groups.has(key)) groups.set(key, {stats, samples:[], targets:[]});
    const bucket = groups.get(key);
    const prepared = prepare(frames);
    const {samples, rejected, anchors, shortAnchorPairs, evidence, cycles} = extract(prepared, laps,
      {includeOpen:true, cycleInput:tyreCycles ? row : null, observeCycle:snapshot?.block(row)});
    if (tyreCycles) tyreCycles.push(cycles);
    const spans = stats.shortAnchorPairs ??= {zeroLaps:0, oneLap:0, twoLaps:0};
    for (const name of Object.keys(spans)) spans[name] += shortAnchorPairs[name];
    // Blocks arrive in arbitrary order; even an empty candidate set supersedes
    // older targets. An unorderable block or tied newest receipts fail closed.
    const ordered = prepared.length && prepared.every(({received},i) =>
      Number.isSafeInteger(received) && received >= (i ? prepared[i-1].received : 0));
    stats.evidence ??= evidence.map(()=>({}));
    evidence.forEach((counts,w)=>{
      const totals = stats.evidence[w];
      for (const [k,v] of Object.entries(counts)) totals[k] = (totals[k] ?? 0)+(ordered ? v : 0);
    });
    const stamp = ordered ? prepared.at(-1).received : Infinity;
    const previous = latest.get(key) ?? -1;
    if (stamp >= previous) {
      latest.set(key, stamp);
      bucket.targets = [];
      bucket.skipped = [];
      if (stamp > previous && Number.isFinite(stamp)) {
        anchors.forEach((f,wheel) => {
          if (!f || late(f)) return bucket.skipped.push(f ? 'late_confirmation' : 'no_anchor');
          if (f.exitAt > f.at) return bucket.skipped.push('late_exit');
          bucket.targets.push({session,wheel,start:f.at,...features(f,laps),received:f.received});
        });
      } else {
        bucket.skipped = Array(4).fill(ordered ? 'tied_receipts' : 'unordered_receipts');
      }
    }
    for (const [reason,n] of Object.entries(rejected)) stats.rejected[reason] = (stats.rejected[reason] ?? 0) + n;
    for (const {first,last,...sample} of samples) {
      const interior = laps.filter(l => l.lap > first.lap && l.lap < last.lap);
      if (!ordered || interior.length !== sample.laps-1 || !interior.every(l => Number.isSafeInteger(l.started) && Number.isSafeInteger(l.ended) && l.started > sample.start && l.started < l.ended && l.ended < last.at && l.clean === true)) {
        stats.rejected.timing = (stats.rejected.timing ?? 0)+1;
        continue;
      }
      const times = [sample.end,first.known,last.known,first.exitAt ?? first.at,last.exitAt ?? last.at,...interior.map(l=>l.received)];
      if (!times.every(t=>Number.isSafeInteger(t) && t>=0)) {
        stats.rejected.invalid_availability = (stats.rejected.invalid_availability ?? 0)+1;
        continue;
      }
      const availableAt = Math.max(...times);
      bucket.samples.push({...sample, session, availableAt, measuredAt:last.at, ...features(first,laps),
        // Later confirmation may qualify training, never an earlier forecast.
        trainOnly:late(first) || first.exitAt > first.at || first.known >= last.at});
    }
  }
  snapshot?.finish();
  for (const {stats,samples} of groups.values()) {
    for (const row of evaluate(samples)) {
      const w = stats.wheels[row.wheel] ??= {intervals:0, scored:0, errorSum:0, baselineSum:0};
      w.intervals++;
      if (Number.isFinite(row.forecast) && Number.isFinite(row.baseline)) {
        w.scored++;
        w.errorSum += Math.abs(row.actual-row.forecast);
        w.baselineSum += Math.abs(row.actual-row.baseline);
      }
    }
  }
  return {report,groups,...(tyreCycles ? {tyreCycles} : {})};
}

export function replay(rows) {
  return collect(rows).report;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const rows = [];
  try {
    for await (const line of createInterface({input:process.stdin})) if (line.trim()) rows.push(JSON.parse(line));
    console.log(JSON.stringify({mode:'historical replay only',report:replay(rows)}));
  } catch {
    console.error('Snapshot rejected'); process.exitCode = 1;
  }
}
// Shared with the opt-in intake audit.
export { prepare };
