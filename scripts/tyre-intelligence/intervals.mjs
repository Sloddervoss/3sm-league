import {cycleDiagnostics} from './tyrecycle.mjs';

const natural = n => Number.isSafeInteger(n) && n >= 0;
const percent = n => Number.isFinite(n) && n >= 0 && n <= 100;
const counter = n => natural(n) && n < 255;
const validFrame = f => natural(f?.seq) && natural(f.at) && natural(f.lap) &&
  typeof f.pit === 'boolean' && Number.isFinite(f.fuel) && f.fuel >= 0 && natural(f.measured) && f.measured <= f.at;

function validEvidence({evidence:e, capturedAt, at, zones, setsUsed, setsAvailable}) {
  const clocks = (a,n) => Array.isArray(a) && a.length === n &&
    Array.from(a).every(t => t === null || (natural(t) && t > 0 && t <= (capturedAt ?? at)+25));
  return e && typeof e === 'object' && !Array.isArray(e) && Object.keys(e).length === 3 &&
    typeof e.epoch === 'string' && /^[a-f0-9]{32}$/.test(e.epoch) &&
    clocks(e.zoneMs,12) && clocks(e.counterMs,4) && Array.isArray(zones) && zones.length === 4 &&
    [setsUsed,setsAvailable].every(n => n == null || (natural(n) && n <= 255));
}

function wheel(f,w,zonesOnly = false) {
  const values = f.zones[w];
  const times = f.evidence.zoneMs.slice(w*3,w*3+3);
  const count = f.sets?.[w], changed = f.evidence.counterMs[w];
  if (!Array.isArray(values) || values.length !== 3 || !Array.from(values).every(percent) ||
      !times.every(Boolean)) return null;
  if (!zonesOnly && (!changed || !Array.isArray(f.sets) || !counter(count))) return null;
  const remaining = Math.min(...values);
  if (f.wear != null && (!Array.isArray(f.wear) || f.wear[w] !== remaining)) return null;
  return {values:[...values],times,count,changed,remaining};
}

// Track the value at the last material change, not successive rounded snapshots.
// A different corner or a temperature refresh cannot advance these clocks.
const fresh = (prev,f,time) => time > prev.at && f.at-time <= 5000;

function transition(prev,f,old,next) {
  if (!old || !next) return 'missing_data';
  const step = next.count !== old.count;
  if (step ? next.count !== old.count+1 || !old.count || next.changed <= old.changed || !fresh(prev,f,next.changed)
    : next.changed !== old.changed) return 'counter_conflict';
  return zoneTransition(prev,f,old,next,step,false);
}

function zoneTransition(prev,f,old,next,step,incoming) {
  let time = null;
  for (let k=0;k<3;k++) {
    const delta = next.values[k]-old.values[k];
    const clock = next.times[k];
    if (clock === old.times[k]) {
      if (Math.abs(delta)>0.050000001) return 'stale_wear';
      // Other zones (or the counter) may have moved. Do not silently
      // shift this zone's reference as a side effect of their update.
      next.values[k] = old.values[k];
      continue;
    }
    if (clock < old.times[k] || !fresh(prev,f,clock) || Math.abs(delta)<=0.050000001 ||
        clock > f.measured || f.measured <= prev.at || f.at-f.measured > 5000) return 'stale_wear';
    if (!incoming && delta > 0) return {error:'wear_increase',riseAt:clock};
    if (time !== null && time !== clock) return 'stale_wear';
    time = clock;
  }
  next.remaining = Math.min(...next.values);
  // Across mounts even a rise can be a fresh observation. Require all
  // three clocks together; never relax the regular extractor's checks.
  if (time !== null) {
    if (prev.lap !== f.lap && time < (f.capturedAt ?? f.at)-25) return 'stale_wear';
    if (incoming) return next.times.every(t=>t===time) ? {step,time,rise:true} : 'stale_wear';
    // A real drop above the frozen minimum advances only its own zone.
    if (next.remaining === old.remaining && next.values.every((v,i)=>v>next.remaining || next.times[i]!==time)) {
      return {step,nonMinimum:true};
    }
    if (old.remaining-next.remaining <= 0.050000001 ||
        next.values.some((v,i)=>v===next.remaining && next.times[i]!==time)) return 'stale_wear';
  }
  return {step,time};
}

function mean(rows, key) {
  const values = rows.map(row => row[key]).filter(n => Number.isFinite(n) && (key !== 'fuel' || n >= 0));
  return values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
}

/** One pre-scoped session, in receipt order. Rejections count wheel events. */
export function extract(frames, laps, {includeOpen = false, diagnose = false, cycleInput = null, observeCycle} = {}) {
  const samples = [], rejected = {}, endLabels = [], candidates = [];
  const evidence = Array.from({length:4},()=>({candidates:0,before:0,same:0,after:0,endLabels:0}));
  const shortAnchorPairs = {zeroLaps:0, oneLap:0, twoLaps:0};
  const short = new Set(), byLap = new Map();
  for (const row of laps) {
    if (natural(row?.lap)) byLap.set(row.lap, byLap.has(row.lap) ? null : row);
  }
  const cycle = includeOpen === true && cycleInput ? cycleDiagnostics(cycleInput,frames,byLap,observeCycle) : null;
  const anchors = Array(4).fill(null), frozen = Array(4).fill(null);
  const blocked = Array(4).fill(false);
  function reject(w, reason) {
    rejected[reason] = (rejected[reason] ?? 0) + 1;
    anchors[w] = null;
    blocked[w] = true;
  }
  function observe(w, f) {
    const start = anchors[w];
    // Road refreshes inherit the proof that reopened this wheel. A new
    // reading (even after a short interval) cannot backdate that proof.
    if (start?.confirmedAt != null) {
      f.confirmedAt = Math.max(start.confirmedAt,f.confirmedAt ?? 0);
      f.known = Math.max(f.known,f.confirmedAt);
    }
    anchors[w] = f;
    if (!start) return;
    const distance = f.lap - start.lap;
    const rate = (start.remaining - f.remaining) / distance;
    const rows = [];
    let reason;
    if (distance < 3) {
      reason = 'too_short';
      const pair = `${start.seq}:${f.seq}`;
      if (includeOpen && !short.has(pair)) {
        short.add(pair);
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
      rejected[reason] = (rejected[reason] ?? 0) + 1;
      return;
    }
    samples.push({ wheel: w, start: start.at, end: f.at, laps: distance, rate,
      ...(includeOpen ? {first:start,last:f} : {}),
      temp: mean(rows, 'temp'), fuel: mean(rows, 'fuel'), load: mean(rows, 'load') });
  }

  function close(w,visit,exit) {
    const {error,refresh,increment,refuel} = visit;
    if (error) return reject(w,error);
    if (!refresh) return reject(w,'stale_wear');
    const counts = evidence[w];
    counts.candidates++;
    candidates.push({wheel:w,at:refresh.at,lap:refresh.lap,remaining:refresh.remaining,
      increment:increment ?? null,received:refresh.received,known:exit.known});
    if (increment) {
      counts[increment < refresh.at ? 'before' : increment > refresh.at ? 'after' : 'same']++;
      // Neither a global tyre answer nor a step identifies which generation
      // supplied the profile. Keep the candidate, never manufacture a mount.
      return reject(w,['fuel','none'].includes(exit.answer) ? 'counter_conflict' : 'unproven_change');
    }
    if (visit.totalChanged) return reject(w,'counter_conflict');
    if (!['fuel','none'].includes(exit.answer)) return reject(w,'unknown_pit');
    if (exit.answer === 'none' && refuel) return reject(w,'fuel_increase');
    const endpoint = {...refresh,known:exit.known,received:exit.received,confirmedAt:exit.confirmedAt,exitAt:exit.at};
    counts.endLabels++;
    endLabels.push({wheel:w,at:endpoint.at,lap:endpoint.lap,remaining:endpoint.remaining,known:endpoint.known});
    // A split update supports the complete incoming label alone.
    if (visit.nonMinimum) return reject(w,'split_refresh');
    blocked[w] = false;
    observe(w,endpoint);
  }

  let prev, visits, epoch;
  // Private replay only: offsets from observed entry, not proof of a mount.
  const visitDiagnostics = includeOpen === true && diagnose === true ? [] : null;
  let ordinal = 0, entryAt;
  function finishDiagnostics(status) {
    if (!visitDiagnostics || !visits) return;
    visits.forEach(({changes},wheel) => visitDiagnostics.push({visit:ordinal,wheel,status,changes}));
  }

  for (const f of frames) {
    const invalid = !validFrame(f) || (f.answer != null && (!prev?.pit || f.pit));
    const missing = !invalid && !validEvidence(f);
    if (invalid || missing || (prev && (f.seq <= prev.seq || f.at <= prev.at || f.lap < prev.lap ||
        f.measured < prev.measured))) {
      for (let w = 0; w < 4; w++) reject(w, invalid ? 'invalid_frame' : missing ? 'missing_data' : 'discontinuity');
      finishDiagnostics('interrupted');
      prev = visits = undefined;
      continue;
    }
    // A new epoch supplies a baseline only. A rejected visit cannot be
    // skipped by losing a frame and returning in the same epoch.
    if (epoch !== f.evidence.epoch) {
      if (prev) for (let w=0;w<4;w++) reject(w,'discontinuity');
      finishDiagnostics('interrupted');
      epoch = f.evidence.epoch;
      prev = visits = undefined;
      blocked.fill(false);
    }
    if (!prev || f.seq !== prev.seq+1) cycle?.reset(f);
    const entry = f.pit && prev?.pit === false;
    const totalChanged = prev && ['setsUsed','setsAvailable'].some(k=>prev[k] !== f[k]);
    if (entry) {
      ordinal++;
      entryAt = f.at;
      visits = Array.from({length:4},()=>visitDiagnostics ? {changes:[]} : {});
    }
    for (let w=0;w<4;w++) {
      const next = wheel(f,w), old = frozen[w];
      if (!prev) { frozen[w] = next; continue; }
      const event = transition(prev,f,old,next);
      const error = typeof event === 'string' ? event : event.error;
      if (error || event.time || event.step || event.nonMinimum) frozen[w] = next;
      const refresh = event.time && {seq:f.seq,at:event.time,lap:f.lap,fuel:f.fuel,remaining:next.remaining,
        received:f.received,known:f.known,confirmedAt:f.confirmedAt};
      if (f.pit || prev.pit) {
        const visit = visits?.[w];
        if (!visit) { if (!f.pit) reject(w,'missing_entry'); continue; }
        if (cycle) {
          // A counter rejection precedes zone validation. Recover only the
          // identity for collective contradictions, never the local reading.
          // Recheck on a private copy: zoneTransition freezes unchanged values.
          let incoming = event, snapshot = next;
          if (error === 'wear_increase' || error === 'counter_conflict' || error === 'missing_data') {
            const prior = old ?? wheel(prev,w,true);
            snapshot = wheel(f,w,true);
            if (prior && snapshot) {
              const zones = zoneTransition(prev,f,prior,snapshot,prior.count!==snapshot.count,true);
              if (error === 'wear_increase') incoming = zones;
              else if (zones.time) incoming = {error,time:zones.time};
            }
          }
          cycle.update(visit,w,f,entry,incoming,snapshot,totalChanged,ordinal);
        }
        if (visitDiagnostics && !entry && (refresh || event.riseAt)) {
          const at = refresh?.at ?? event.riseAt;
          visit.changes.push({direction:refresh ? 'minimum_down' : 'zone_up',offsetMs:at-entryAt});
        }
        visit.error ||= error;
        if (event.nonMinimum) {
          if (visit.refresh) visit.error ||= 'stale_wear';
          visit.nonMinimum = true;
        }
        visit.totalChanged ||= totalChanged;
        if (event.step) {
          if (visit.increment) visit.error ||= 'counter_conflict';
          visit.increment = next.changed;
        }
        if (refresh) {
          if (entry || visit.refresh || (visit.nonMinimum && !next.times.every(t=>t===event.time))) visit.error ||= 'stale_wear';
          visit.refresh = refresh;
        }
        visit.refuel ||= f.fuel > prev.fuel;
        if (!f.pit) close(w,visit,f);
        continue;
      }
      if (error || event.step || event.nonMinimum || totalChanged || f.fuel > prev.fuel) cycle?.breakWheel(w);
      else if (refresh) cycle?.roadRefresh(w);
      if (error) reject(w,error);
      else if (event.step || totalChanged) reject(w,'counter_conflict');
      else if (event.nonMinimum) reject(w,'split_refresh');
      else if (f.fuel > prev.fuel) reject(w,'fuel_increase');
      else if (refresh && !blocked[w]) observe(w,refresh);
    }
    if (!f.pit) {
      finishDiagnostics('closed');
      visits = undefined;
    }
    prev = f;
  }
  if (prev?.pit) for (let w = 0; w < 4; w++) reject(w, 'missing_exit');
  finishDiagnostics('open');
  if (includeOpen) return { samples, rejected, anchors, shortAnchorPairs, evidence, endLabels, candidates,
    ...(cycle ? {cycles:cycle.rows} : {}),
    ...(visitDiagnostics ? {visitDiagnostics} : {}) };
  return { samples, rejected };
}
// Shared with the opt-in intake audit.
export { validFrame, validEvidence, wheel, zoneTransition };
