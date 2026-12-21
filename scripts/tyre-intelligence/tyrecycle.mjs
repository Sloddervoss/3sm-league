// Private diagnostics only. Consume the extractor's actual visits and wheel
// transitions; never supply an anchor, label or target to the learner.
const timestamp = t => Number.isSafeInteger(t) && t >= 0;
const identityFields = ['incoming','measuredAt','exit'];
const identity = (p,field) => `${p.epoch}:${p.wheel}:${field}:${p[field]}`;

function coverage(start,end,byLap,bySeq) {
  let available = Math.max(start.availableAt,end.availableAt);
  let previous = start.measuredAt;
  let seq = start.seq;
  for (let lap=start.lap+1;lap<end.lap;lap++) {
    const row = byLap.get(lap);
    if (row?.clean !== true || ![row.started,row.ended,row.received].every(timestamp) ||
        row.started <= start.measuredAt || row.started < previous || row.ended <= row.started || row.ended >= end.measuredAt ||
        row.received < row.ended) return null;
    // Merge the contiguous frame stream with the lap clock. A visit can
    // straddle the line: a frame on this lap must fall inside it, not outside.
    while (seq < end.seq && bySeq.get(seq).lap < lap) {
      if (bySeq.get(seq++).at >= row.started) return null;
    }
    while (seq < end.seq && bySeq.get(seq).lap === lap) {
      const {at} = bySeq.get(seq++);
      if (at < row.started || at >= row.ended) return null;
    }
    if (bySeq.get(seq).at < row.ended) return null;
    previous = row.ended;
    available = Math.max(available,row.received);
  }
  return available;
}

export function cycleDiagnostics(scope,frames,byLap) {
  const rows = [], state = Array(4), proofs = new Map(), bySeq = new Map();
  const identities = new Set(), conflicts = new Set();
  const ordered = frames.every((f,i)=>{
    if (bySeq.has(f.seq)) return false;
    bySeq.set(f.seq,f);
    return timestamp(f.received) && (!i || f.received >= frames[i-1].received);
  });
  if (ordered && Array.isArray(scope.wheelVisits)) {
    for (const p of scope.wheelVisits) {
      if (!timestamp(p?.wheel) || p.wheel >= 4) continue;
      // Re-keying entry cannot make a second declaration independent. Never
      // index from: it is legitimately the previous visit's exit.
      if (p.kind === scope.kind && p.group === scope.group && p.session === scope.session && typeof p.epoch==='string') {
        for (const field of identityFields) {
          if (!timestamp(p[field])) continue;
          const id = identity(p,field);
          if (identities.has(id)) conflicts.add(id);
          identities.add(id);
        }
      }
      if (!timestamp(p.entry)) continue;
      const key = `${p.entry}:${p.wheel}`;
      proofs.set(key,proofs.has(key) ? null : p);
    }
  }

  // Match the declaration to one fresh reading. A local transition error
  // can disqualify that reading in close() without erasing the declaration.
  function declarationFor(v,w,exit) {
    const previous = state[w];
    const p = proofs.get(`${v.entry}:${w}`);
    const f = v.refresh;
    if (v.invalidRefresh || !f || !p || p.kind !== scope.kind || p.group !== scope.group || p.session !== scope.session ||
        p.epoch !== exit.evidence.epoch || p.exit !== exit.seq || !timestamp(p.from) || p.from !== previous.from || p.from >= v.entry ||
        p.complete !== true || p.source !== 'executed_service' || p.incoming !== f.seq || p.measuredAt !== f.at ||
        identityFields.some(field=>conflicts.has(identity(p,field))) ||
        !timestamp(p.serviceAt) || p.serviceAt <= f.at || p.serviceAt > exit.at ||
        !timestamp(p.knownAt) || p.knownAt < exit.at || p.knownAt > exit.received+600000) return null;
    return p;
  }

  function close(v,w,exit,visit,p,conflictAt) {
    const previous = state[w];
    const f = v.refresh;
    const result = {visit,wheel:w,generation:null,incoming:null,interval:null,estimate:null,
      action:'unknown',outgoing:null,reason:null};
    rows.push(result);
    // Always advance the coverage boundary, even when this visit failed.
    state[w] = {from:exit.seq};
    if (v.error || !p) {
      result.reason = v.error ?? 'unproven_visit';
      return;
    }
    const incoming = {seq:f.seq,zones:f.zones,remaining:Math.min(...f.zones),lap:f.lap,measuredAt:f.at,
      availableAt:Math.max(exit.at,exit.known,p.knownAt)};
    result.proof = {source:p.source,from:p.from,entry:p.entry,exit:p.exit,serviceAt:p.serviceAt,knownAt:p.knownAt};
    result.incoming = incoming;
    result.availableAt = incoming.availableAt;
    const start = previous.start;
    const availableAt = start && coverage(start,incoming,byLap,bySeq);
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
    if (conflictAt !== null) result.availableAt = Math.max(result.availableAt,conflictAt);
    if (conflictAt !== null || typeof p.brandNew !== 'boolean' || (replace ? ['none','fuel'].includes(exit.answer) :
        p.action !== 'retained' || p.brandNew || v.step || v.totalChanged)) {
      result.reason = 'unproven_departure';
      return;
    }
    result.action = p.action;
    result.brandNew = p.brandNew;
    result.outgoing = replace ? `mounted:${visit}` : result.generation;
    state[w] = {from:exit.seq,generation:result.outgoing,
      newLap:replace ? (p.brandNew ? exit.lap : null) : previous.newLap,
      start:replace ? {seq:exit.seq,lap:exit.lap,measuredAt:p.serviceAt,availableAt:result.availableAt} :
        {...incoming,availableAt:result.availableAt}};
  }

  const pending = [];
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
        v.invalidRefresh = true;
        v.error = 'invalid_refresh';
      }
      v.refresh = {seq:f.seq,at:event.time,lap:f.lap,zones:[...next.values]};
    }
    if (!f.pit) {
      pending[w] = v;
      if (w!==3) return;
      // Check declarations together before applying any departure. A global
      // answer cannot identify a changed corner or invalidate partial service.
      const declarations = pending.map((wheel,i)=>declarationFor(wheel,i,f));
      const conflictAt = f.answer==='tyres' && declarations.every(p=>p?.action==='retained')
        ? Math.max(...declarations.map(p=>p.knownAt)) : null;
      pending.forEach((wheel,i)=>close(wheel,i,f,ordinal,declarations[i],conflictAt));
    }
  }
  return {rows,update,
    reset(f) { for (let w=0;w<4;w++) state[w]={from:f.seq}; },
    roadRefresh(w) { state[w].road=true; },
    breakWheel(w) { state[w]={}; },
  };
}
