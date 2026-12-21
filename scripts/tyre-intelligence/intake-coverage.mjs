// One private operator snapshot. No worker, persistence or prediction output.
import {createInterface} from 'node:readline';
import {pathToFileURL} from 'node:url';
import {isDeepStrictEqual} from 'node:util';
import {collect,prepare} from './replay.mjs';
import {validFrame,validEvidence,wheel,zoneTransition} from './intervals.mjs';
import {intervals} from './estimator.mjs';

const bump = (counts,key,n=1) => { counts[key]=(counts[key]??0)+n; };
const totals = () => ({fresh:0,endLabels:0,measuredIntervals:0,firstEndpoints:0,
  trainingIntervals:0,trainOnly:0,visitWheels:{},endpointRejections:{},
  proof:{missingIncoming:0,missingDeparture:0,complete:0}});
function bucket() {
  return {...totals(),blocks:0,frames:0,freshAllWheels:0,visits:{closed:0,open:0,missingEntry:0},
    wheelFrames:{},betweenVisits:{},gaps:{sequence:0,receipt:0,clock:0,epoch:0},trainingExclusions:{},
    wheels:Array.from({length:4},()=>({...totals(),frames:{}}))};
}

// source.sql can split a session into several blocks. Never join fragments or
// silently select one version of an overlapping frame in the same epoch.
function uniqueBlocks(input) {
  const seen=new Map(), rows=[];
  for(const row of input) {
    if (!Array.isArray(row.frames) || !row.frames.length || !Array.isArray(row.laps)) throw Error();
    const scope=JSON.stringify([row.kind,row.group,row.session]);
    if (!seen.has(scope)) seen.set(scope,new Map());
    const frames=seen.get(scope);
    const key=f=>JSON.stringify([f.evidence?.epoch,f.seq]);
    const previous=frames.get(key(row.frames[0]));
    if (previous && isDeepStrictEqual(previous,row)) continue;
    const sequences=new Set();
    for (const f of row.frames) {
      if (sequences.has(f.seq)) throw Error();
      sequences.add(f.seq);
      const id=key(f);
      if (frames.has(id)) throw Error();
      frames.set(id,row);
    }
    rows.push(row);
  }
  return rows;
}

// Count edges, not seconds or guessed lost packets. One primary cause per edge.
function gap(prev,f) {
  if (!prev) return null;
  if (!Number.isSafeInteger(f.received) || f.received<prev.received) return 'receipt';
  if (f.evidence && prev.evidence && f.evidence.epoch!==prev.evidence.epoch) return 'epoch';
  if (f.at<=prev.at || f.measured<prev.measured || f.lap<prev.lap) return 'clock';
  if (f.seq!==prev.seq+1) return 'sequence';
  return null;
}

// Independent zone-only baseline: a bad set counter cannot manufacture or
// erase a sensor refresh. A baseline, single moving zone or rise on its own
// is not a synchronized three-zone observation.
function reading(f,prev,w,frozen,breakAt) {
  const old=frozen[w];
  frozen[w]=null;
  if (!validFrame(f) || !Number.isSafeInteger(f.received) || f.received<0) return 'invalid_frame';
  if (!validEvidence(f) || !f.evidence.zoneMs.slice(w*3,w*3+3).every(Boolean)) return 'missing_clocks';
  const next=wheel(f,w,true);
  if (!next) return 'invalid_zones';
  frozen[w]=next;
  if (breakAt || !old) return 'baseline';
  const event=zoneTransition(prev,f,old,next,false,true);
  if (typeof event==='string') return event;
  if (event.time==null) return 'unchanged';
  return event.time===f.measured ? 'fresh' : 'stale_wear';
}

function observe(row,cycles,s) {
  const byExit=new Map();
  for(const c of cycles) {
    if (!byExit.has(c.exitSeq)) byExit.set(c.exitSeq,[]);
    byExit.get(c.exitSeq)[c.wheel]=c;
  }
  const frozen=[];
  let prev, visit, priorStatus, sinceExit;
  s.blocks++;
  for(const f of prepare(row.frames)) {
    const edge=gap(prev,f);
    if (edge) bump(s.gaps,edge);
    s.frames++;
    const status=s.wheels.map((slot,w)=>{
      const reason=reading(f,prev,w,frozen,edge);
      bump(slot.frames,reason);
      bump(s.wheelFrames,reason);
      if (reason==='fresh') {slot.fresh++;s.fresh++;}
      return reason;
    });
    if (status.every(x=>x==='fresh')) s.freshAllWheels++;
    const invalidClock=status.some(reason=>reason==='invalid_frame' || reason==='missing_clocks');
    if (sinceExit && !sinceExit.gap) {
      // A rollback invalidates this edge, not the next pair starting at this exit.
      if (edge) sinceExit.gap=edge;
      else if (invalidClock || f.evidence.zoneMs.some((time,i)=>time<prev.evidence.zoneMs[i])) {
        sinceExit.gap='invalid_frame_or_clocks';
      }
    }
    if (f.pit===true && prev?.pit!==true) {
      visit={entry:prev?.pit===false,errors:Array(4).fill(null),refreshes:[0,0,0,0]};
    }
    if (visit) {
      for(const [w,reason] of status.entries()) {
        for(const value of [priorStatus?.[w],reason]) {
          if (['invalid_frame','missing_clocks','invalid_zones','stale_wear'].includes(value)) visit.errors[w] ||= value;
        }
        if (edge) visit.errors[w] ||= edge+'_gap';
        if (reason==='fresh' && f.pit && prev?.pit) visit.refreshes[w]++;
      }
      if (f.pit!==true) {
        if (!visit.entry || f.pit!==false) s.visits.missingEntry++;
        else {
          s.visits.closed++;
          if (sinceExit) bump(s.betweenVisits,sinceExit.gap ?? 'continuous');
          sinceExit={gap:invalidClock ? 'invalid_frame_or_clocks' : null};
          s.wheels.forEach((slot,w)=>{
            const c=byExit.get(f.seq)?.[w];
            const reason=visit.errors[w] ?? (!c ? 'interrupted' : c.reason==='unproven_visit' && !visit.refreshes[w]
              ? 'no_refresh' : c.reason ?? 'proven');
            for(const dest of [s,slot]) {
              bump(dest.visitWheels,reason);
              bump(dest.proof,!c?.incoming ? 'missingIncoming' : !c.outgoing ? 'missingDeparture' : 'complete');
              if(c?.interval) dest.measuredIntervals++;
              if(c?.firstEndpoint) dest.firstEndpoints++;
              if(c?.endpointReason) bump(dest.endpointRejections,c.endpointReason);
            }
          });
        }
        visit=null;
      }
    }
    prev=f;
    priorStatus=status;
  }
  if (visit) s.visits.open++;
}

// Test adapters may supply independent cycle evidence. The CLI accepts only
// the existing operator projection, never declarations or human reports.
export function coverage(input) {
  const rows=uniqueBlocks(input);
  const {report,groups,tyreCycles}=collect(rows,{diagnoseCycles:true});
  const byKind={};
  for(const [kind,stats] of Object.entries(report)) {
    const s=byKind[kind]=bucket();
    s.rejectedWheelEvents=stats.rejected;
    stats.evidence.forEach(({endLabels},w)=>{
      s.wheels[w].endLabels=endLabels;
      s.endLabels+=endLabels;
    });
  }
  rows.forEach((row,i)=>observe(row,tyreCycles[i],byKind[row.kind]));
  for(const [key,{samples}] of groups) {
    const s=byKind[key.split(':')[0]];
    const eligible=intervals(samples,Infinity,null,(k,n)=>bump(s.trainingExclusions,k,n));
    for(const sample of eligible) for(const dest of [s,s.wheels[sample.wheel]]) {
      dest.trainingIntervals++;
      if(sample.trainOnly) dest.trainOnly++;
    }
  }
  return {blocks:rows.length,duplicates:input.length-rows.length,
    frames:rows.reduce((n,r)=>n+r.frames.length,0),byKind};
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  try {
    const rows=[];
    for await(const line of createInterface({input:process.stdin})) {
      if (!line.trim()) continue;
      const row=JSON.parse(line);
      if (Object.keys(row).sort().join(',')!=='frames,group,kind,laps,session' ||
          !Number.isSafeInteger(row.group) || typeof row.session!=='string' || !/^[1-9]\d*$/.test(row.session)) throw Error();
      rows.push(row);
    }
    console.log(JSON.stringify(coverage(rows)));
  } catch {
    console.error('Tyre intake snapshot rejected');
    process.exitCode=1;
  }
}