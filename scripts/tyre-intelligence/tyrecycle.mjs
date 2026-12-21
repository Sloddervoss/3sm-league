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

// Only veto locally computed endpoints. Index even single closed visits and
// keep every alias of a disputed visit: another block may reuse just one.
export function endpointSnapshot() {
  const seen = new Map(), conflicts = new Set(), candidates = [];
  function record(key,value) {
    if (!seen.has(key)) seen.set(key,value);
    else if (seen.get(key)!==value) conflicts.add(key);
    return key;
  }

  function block({kind,group,session}) {
    const previous = [];
    return (row,{entry,refresh},exit) => {
      const {wheel,epoch,exitSeq,proof,incoming} = row;
      const scope = JSON.stringify([kind,group,session,epoch,wheel]);

      const id = `${scope}:exit:${exitSeq}`;
      // Do not compare local generations, previous lap coverage or outgoing
      // service decisions when checking a measured arrival.
      const reading = JSON.stringify([entry,exitSeq,proof,incoming]);
      const arrival = [record(id,reading),record(`${scope}:entry:${entry}`,reading)];
      if (refresh) {
        arrival.push(record(`${scope}:incoming:${refresh.seq}`,reading),
          record(`${scope}:measuredAt:${refresh.at}`,reading));
      }
      if (proof) arrival.push(record(`${scope}:serviceAt:${proof.serviceAt}`,reading));
      const departure = record(`${id}:departure`,JSON.stringify([row.action,row.brandNew,exit.at,exit.lap,exit.fuel]));
      const start = previous[wheel];
      previous[wheel] = {id,arrival,departure,epoch};
      if (start?.epoch !== epoch) return;
      const pair = record(`${start.id}:pair`,JSON.stringify(row.firstEndpoint));
      if (row.firstEndpoint) candidates.push({row,pair,keys:[...start.arrival,start.departure,...arrival,pair]});
    };
  }

  function finish() {
    const emitted = new Set();
    for (const {row,pair,keys} of candidates) {
      if (keys.some(key=>conflicts.has(key))) row.endpointReason = 'conflicting_endpoint';
      else if (emitted.has(pair)) row.endpointReason = 'duplicate_endpoint';
      else {
        emitted.add(pair);
        continue;
      }
      row.firstEndpoint = null;
    }
  }
  return {block,finish};
}

export function cycleDiagnostics(scope,frames,byLap,observe) {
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
    const result = {visit,wheel:w,epoch:exit.evidence.epoch,exitSeq:exit.seq,generation:null,incoming:null,interval:null,estimate:null,
      action:'unknown',outgoing:null,reason:null,firstEndpoint:null,endpointReason:null};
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

    if (conflictAt !== null) result.availableAt = Math.max(result.availableAt,conflictAt);
    // Only a new replacement carries a mount. Retention below advances
    // to the measured profile, never to another cumulative endpoint.
    if (start?.mount) {
      if (start.availableAt >= incoming.measuredAt) result.endpointReason = 'late_mount';
      else if (incoming.remaining === 100) result.endpointReason = 'full_scale';
      else result.firstEndpoint = {...start.mount,incoming:incoming.seq,measuredAt:incoming.measuredAt,
        zones:[...incoming.zones],remaining:incoming.remaining,lineCrossings:incoming.lap-start.lap,
        availableAt:result.availableAt};
    }

    // Only now apply the executed service. No incoming zones on a new mount.
    const replace = p.action === 'replaced';
    if (conflictAt !== null || typeof p.brandNew !== 'boolean' || (replace ? ['none','fuel'].includes(exit.answer) :
        p.action !== 'retained' || p.brandNew || v.step || v.totalChanged)) {
      result.reason = 'unproven_departure';
      return;
    }
    result.action = p.action;
    result.brandNew = p.brandNew;
    result.outgoing = replace ? `mounted:${visit}` : result.generation;
    const mount = replace && p.brandNew ? {kind:p.kind,group:p.group,session:p.session,epoch:p.epoch,wheel:w,
      mountExit:exit.seq,serviceAt:p.serviceAt,exitAt:exit.at,startFuel:exit.fuel,startAvailableAt:result.availableAt} : null;
    state[w] = {from:exit.seq,generation:result.outgoing,
      newLap:replace ? (p.brandNew ? exit.lap : null) : previous.newLap,
      start:replace ? {seq:exit.seq,lap:exit.lap,measuredAt:p.serviceAt,availableAt:result.availableAt,mount} :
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
      pending.forEach((wheel,i)=>{
        close(wheel,i,f,ordinal,declarations[i],conflictAt);
        observe?.(rows.at(-1),wheel,f);
      });
    }
  }
  return {rows,update,
    reset(f) { for (let w=0;w<4;w++) state[w]={from:f.seq}; },
    roadRefresh(w) { state[w].road=true; },
    breakWheel(w) { state[w]={}; },
  };
}
