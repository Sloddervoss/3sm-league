import { extract } from './intervals.mjs';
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
      if (previous?.pit && proof && proof.time >= entry.received && proof.time <= f.received+600000) {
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
    return {...f, lap, at, answer, known, confirmedAt};
  });
}

function features(first, laps) {
  const prior = laps.filter(l => l.clean === true && l.lap === first.lap-1 && l.ended < first.at && l.received < first.at);
  return {startFuel:first.fuel, startTemp:prior.length===1 ? prior[0].temp : null,
    startLoad:prior.length===1 ? prior[0].load : null};
}

const late = f => f.confirmedAt !== null && f.confirmedAt > f.at;

// Only consume an entire private snapshot. Numeric groups are snapshot-local.
export function collect(rows) {
  const groups = new Map(), latest = new Map(), report = {};
  for (const {kind, group, session, frames, laps} of rows) {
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
    const {samples, rejected, anchors, shortAnchorPairs} = extract(prepared, laps, {includeOpen:true});
    const spans = stats.shortAnchorPairs ??= {zeroLaps:0, oneLap:0, twoLaps:0};
    for (const name of Object.keys(spans)) spans[name] += shortAnchorPairs[name];
    // Blocks arrive in arbitrary order; even an empty candidate set supersedes
    // older targets. An unorderable block or tied newest receipts fail closed.
    const ordered = prepared.length && prepared.every(({received},i) =>
      Number.isSafeInteger(received) && received >= (i ? prepared[i-1].received : 0));
    const stamp = ordered ? prepared.at(-1).received : Infinity;
    const previous = latest.get(key) ?? -1;
    if (stamp >= previous) {
      latest.set(key, stamp);
      bucket.targets = [];
      bucket.skipped = [];
      if (stamp > previous && Number.isFinite(stamp)) {
        anchors.forEach((f,wheel) => {
          if (!f || late(f)) return bucket.skipped.push(f ? 'late_confirmation' : 'no_anchor');
          bucket.targets.push({session,wheel,start:f.at,...features(f,laps),received:f.received});
        });
      } else {
        bucket.skipped = Array(4).fill(ordered ? 'tied_receipts' : 'unordered_receipts');
      }
    }
    for (const [reason,n] of Object.entries(rejected)) stats.rejected[reason] = (stats.rejected[reason] ?? 0) + n;
    for (const sample of samples) {
      const first = prepared.find(f => f.at === sample.start);
      const last = prepared.find(f => f.at === sample.end);
      const interior = laps.filter(l => l.lap > first.lap && l.lap < last.lap);
      if (interior.length !== sample.laps-1 || !interior.every(l => l.started > sample.start && l.started < l.ended && l.ended < last.measured && l.clean === true)) {
        stats.rejected.timing = (stats.rejected.timing ?? 0)+1;
        continue;
      }
      const availableAt = Math.max(sample.end,first.known,last.known,...interior.map(l=>l.received));
      if (!Number.isSafeInteger(availableAt)) {
        stats.rejected.invalid_availability = (stats.rejected.invalid_availability ?? 0)+1;
        continue;
      }
      bucket.samples.push({...sample, session, availableAt, measuredAt:last.measured, ...features(first,laps),
        // Later confirmation may qualify training, never an earlier forecast.
        trainOnly:late(first)});
    }
  }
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
  return {report,groups};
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
