// Private diagnostics only. Consume the extractor's actual visits and wheel
// transitions; never supply an anchor, label or target to the learner.
const timestamp = t => Number.isSafeInteger(t) && t >= 0;

function coverage(start,end,byLap) {
  let available = Math.max(start.availableAt,end.availableAt);
  let previous = start.measuredAt;
  for (let lap=start.lap+1;lap<end.lap;lap++) {
    const row = byLap.get(lap);
    if (row?.clean !== true || ![row.started,row.ended,row.received].every(timestamp) ||
        row.started <= start.measuredAt || row.started < previous || row.ended <= row.started || row.ended >= end.measuredAt ||
        row.received < row.ended) return null;
    previous = row.ended;
    available = Math.max(available,row.received);
  }
  return available;
}

export function cycleDiagnostics(scope,frames,byLap) {
  const rows = [], state = Array(4), proofs = new Map(), seen = new Set();
  const ordered = frames.every((f,i)=>{
    if (seen.has(f.seq)) return false;
    seen.add(f.seq);
    return timestamp(f.received) && (!i || f.received >= frames[i-1].received);
  });
  if (ordered && Array.isArray(scope.wheelVisits)) {
    for (const p of scope.wheelVisits) {
      if (!timestamp(p?.entry) || !timestamp(p.wheel) || p.wheel >= 4) continue;
      const key = `${p.entry}:${p.wheel}`;
      proofs.set(key,proofs.has(key) ? null : p);
    }
  }

  function close(v,w,exit,visit) {
    const previous = state[w];
    const p = proofs.get(`${v.entry}:${w}`);
    const f = v.refresh;
    const result = {visit,wheel:w,generation:null,incoming:null,interval:null,estimate:null,
      action:'unknown',outgoing:null,reason:null};
    rows.push(result);
    // Always advance the coverage boundary, even when this visit failed.
    state[w] = {from:exit.seq};
    if (v.error || !f || !p || p.kind !== scope.kind || p.group !== scope.group || p.session !== scope.session ||
        p.epoch !== exit.evidence.epoch || p.exit !== exit.seq || !timestamp(p.from) || p.from !== previous.from || p.from >= v.entry ||
        p.complete !== true || p.source !== 'executed_service' || p.incoming !== f.seq || p.measuredAt !== f.at ||
        !timestamp(p.serviceAt) || p.serviceAt <= f.at || p.serviceAt > exit.at ||
        !timestamp(p.knownAt) || p.knownAt < exit.at || p.knownAt > exit.received+600000) {
      result.reason = v.error ?? 'unproven_visit';
      return;
    }
    const incoming = {seq:f.seq,zones:f.zones,remaining:Math.min(...f.zones),lap:f.lap,measuredAt:f.at,
      availableAt:Math.max(exit.at,exit.known,p.knownAt)};
    result.proof = {source:p.source,from:p.from,entry:p.entry,exit:p.exit,serviceAt:p.serviceAt,knownAt:p.knownAt};
    result.incoming = incoming;
    result.availableAt = incoming.availableAt;
    const start = previous.start;
    const availableAt = start && coverage(start,incoming,byLap);
    if (start && (availableAt === null || (start.zones && incoming.zones.some((z,k)=>z>start.zones[k])))) {
      result.reason = availableAt === null ? 'lap_coverage' : 'wear_increase';
      return;
    }
    result.generation = previous.generation ?? `incoming:${visit}`;
    if (start) {
      result.availableAt = availableAt;
      const laps = incoming.lap-start.lap;
      if (start.zones && laps > 0) {
        result.interval = {laps,rate:(start.remaining-incoming.remaining)/laps,availableAt};
      }
      if (previous.newLap != null && incoming.lap > previous.newLap) {
        const distance = incoming.lap-previous.newLap;
        result.estimate = {assumedStart:100,laps:distance,rate:(100-incoming.remaining)/distance};
      }
    }

    // Only now apply the executed service. No incoming zones on a new mount.
    const replace = p.action === 'replaced';
    if (typeof p.brandNew !== 'boolean' || (replace ? ['none','fuel'].includes(exit.answer) :
        p.action !== 'retained' || p.brandNew || v.step || v.totalChanged)) {
      result.reason = 'unproven_departure';
      return;
    }
    result.action = p.action;
    result.brandNew = p.brandNew;
    result.outgoing = replace ? `mounted:${visit}` : result.generation;
    state[w] = {from:exit.seq,generation:result.outgoing,
      newLap:replace ? (p.brandNew ? exit.lap : null) : previous.newLap,
      start:replace ? {lap:exit.lap,measuredAt:p.serviceAt,availableAt:result.availableAt} :
        {...incoming,availableAt:result.availableAt}};
  }

  function update(visit,w,f,entry,event,next,totalChanged,ordinal) {
    if (entry) visit.cycle = {entry:f.seq};
    const v = visit.cycle;
    if (typeof event === 'string' || event.error || event.nonMinimum) v.error = 'invalid_transition';
    if (event.step) {
      if (v.step) v.error = 'counter_conflict';
      v.step = true;
    }
    v.totalChanged ||= totalChanged;
    if (event.rise && (state[w].road || state[w].start?.zones)) v.error = 'wear_increase';
    if (event.time) {
      if (entry || !f.pit || v.refresh || !next.times.every(t=>t===event.time) || event.time!==f.measured) {
        v.error = 'invalid_refresh';
      }
      v.refresh = {seq:f.seq,at:event.time,lap:f.lap,zones:[...next.values]};
    }
    if (!f.pit) close(v,w,f,ordinal);
  }
  return {rows,update,
    reset(f) { for (let w=0;w<4;w++) state[w]={from:f.seq}; },
    roadRefresh(w) { state[w].road=true; },
    breakWheel(w) { state[w]={}; },
  };
}
