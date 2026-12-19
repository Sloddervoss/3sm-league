import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { apply } from './worker.mjs';
import { evidence } from './zone-fixture.mjs';

// Synthetic sessions: real completed-lap convention and service receipt ordering.
const epoch=1797300000000;
test('a later exit cannot score wear already measured when issued',()=>{
  const db=new DatabaseSync(':memory:');
  try {
    const history=[session(1),session(2),session(3)],start=epoch+405500;
    assert.equal(apply(db,snapshot([...history,session(4,true)],start),start).issued,4);
    assert.equal(apply(db,snapshot([...history,session(4)],start+3000),start+3000).scored,0);
  } finally {db.close();}
});
test('a slow local clock must never backdate issuance before the database seal',()=>{
  const db=new DatabaseSync(':memory:');
  try {
    const history=[session(1),session(2),session(3)],seal=epoch+405500;
    assert.equal(apply(db,snapshot([...history,session(4,true)],seal),seal-2500).issued,4);
    assert.equal(apply(db,snapshot([...history,session(4)],seal+3000),seal+3000).scored,0);
    assert.ok(db.prepare('SELECT min(issuedAt) t FROM forecasts').get().t>=seal);
  } finally {db.close();}
});
function session(n,open=false) {
  const t=epoch+n*100000;
  const frames=[99,99,98,98,98,92,92].map((wear,i)=>({seq:i+1,at:t+i*1000,
    measured:t+[0,0,2008,2008,2008,5008,5008][i],trigger:'sim_refresh',received:t+i*1000+50,
    fuel:50-i,lap:[1,1,1,2,4,4,4][i],pit:[1,4,5].includes(i),wear:Array(4).fill(wear),
    sets:Array(4).fill(1),confirmation:i===4?{answer:'fuel',time:t+7000}:i===1?{answer:'fuel',time:t+2008}:null}));
  evidence(frames);
  const laps=[3,4].map(lap=>({lap,clean:true,started:t+(lap-1)*1000+60,ended:t+lap*1000+50,received:t+lap*1000+80,temp:25,fuel:40,load:1}));
  return {session:String(n).padStart(64,'0'),group:'a'.repeat(64),kind:'race',current:n===4,frames:open?frames.slice(0,3):frames,laps:open?[]:laps};
}
function snapshot(rows,now) {return [...rows,{completeAt:now}].map(r=>JSON.stringify(r)).join('\n');}
test('synthetic complete operator snapshots: open, replay, later close and revoke',()=>{
  const db=new DatabaseSync(':memory:');
  try {
    const history=[session(1),session(2),session(3)],start=epoch+403000;
    const run=(target,now)=>apply(db,snapshot([...history,target],now),now);
    assert.equal(run({...session(4,true),current:false},start).issued,0);
    assert.equal(run(session(4,true),start).issued,4);
    assert.equal(run(session(4,true),start+100).issued,0);
    assert.throws(()=>apply(db,'',start));
    assert.throws(()=>apply(db,JSON.stringify(session(1)),start));
    assert.throws(()=>apply(db,snapshot([],start-6000),start));
    assert.equal(run(session(4),start+5000).scored,4);
    assert.equal(run(session(4),start+6000).scored,0);
    assert.equal(apply(db,snapshot([],start+7000),start+7000).purged,4);
  } finally {db.close();}
});

test('worker applies the account forecast limit even when the scope remains authorised', t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const start=epoch+403000;
  const rows=[session(1),session(2),session(3),session(4,true)].map(b=>({...b,predictionDays:1}));
  const run=now=>apply(db,snapshot(rows,now),now);
  assert.equal(run(start).issued,4);
  assert.equal(run(start+86400000-1).purged,0);
  assert.equal(run(start+86400000).purged,4);
});

test('reject malformed or conflicting retention in a sealed scope',()=>{
  for(const predictionDays of [0,null,-1,1.5,'1',2]) {
    assert.throws(()=>inspect([{...session(1),predictionDays:1},{...session(2),predictionDays}]),/retention/);
  }
});

function inspect(rows,now=epoch+408000) {
  const db=new DatabaseSync(':memory:');
  try {return apply(db,snapshot(rows,now),now).diagnostics;}
  finally {db.close();}
}

test('short anchor pairs count once per span, not once per wheel; never train',()=>{
  const blocks=[0,1,2].map(distance=>{
    const b=session(distance+1);
    for (const f of b.frames.slice(3)) f.lap=1+distance;
    return b;
  });
  blocks[2].frames.at(-1).sets[3]=9;
  assert.deepEqual(inspect([...blocks,session(4,true)]),{
    blocks:4, wheelRejections:{too_short:11,counter_conflict:1}, excludedHistoryWheelSamples:{},
    shortAnchorPairs:{zeroLaps:1,oneLap:1,twoLaps:1},
    wheelSamples:0,trainOnlyWheelSamples:0, skippedForecastWheels:{insufficient_intervals:4}
  });
});

test('latest wheel decisions explain inactive, ambiguous, stale and late anchors',()=>{
  const b=session(4,true), now=epoch+403000;
  const skips=(rows,t=now)=>inspect(rows,t).skippedForecastWheels;
  assert.deepEqual(skips([{...b,current:false}]),{not_current:4});
  assert.deepEqual(skips([b,{...b,session:'b'.repeat(64)}]),{tied_receipts:4});
  assert.deepEqual(skips([b],now+30000),{stale_or_future:4});
  assert.deepEqual(skips([session(4)],now+5000),{late_confirmation:4});
  b.frames[2].wear[0]=null;
  assert.deepEqual(skips([b]),{no_anchor:1,insufficient_intervals:3});
  b.frames[1].received=now;
  assert.deepEqual(skips([b]),{unordered_receipts:4});
});

test('aggregate diagnostics only; replay is not a new forecast',()=>{
  const db=new DatabaseSync(':memory:');
  try {
    const rows=[session(1),session(2),session(3),session(4,true)], now=epoch+403000;
    const run=()=>apply(db,snapshot(rows,now),now);
    assert.deepEqual(run(),{issued:4,scored:0,purged:0,byKind:{race:Array(4).fill({candidates:7,before:0,same:0,after:0,endLabels:7,intervals:3,issued:1,scored:0})},diagnostics:{blocks:4,wheelSamples:12,excludedHistoryWheelSamples:{},
      trainOnlyWheelSamples:0,wheelRejections:{},shortAnchorPairs:{zeroLaps:0,oneLap:0,twoLaps:0},skippedForecastWheels:{}}});
    assert.deepEqual(run().diagnostics.skippedForecastWheels,{already_issued:4});
    delete rows[0].laps[0].received;
    rows[1].laps[0].started=0;
    rows[2].frames[1].confirmation={answer:'fuel',time:epoch+303000};
    rows[3].frames[1].confirmation={answer:'private-untrusted',time:now};
    const result=run();
    assert.deepEqual(result.diagnostics.wheelRejections,{invalid_availability:4,timing:4,unknown_pit:4});
    assert.equal(result.diagnostics.trainOnlyWheelSamples,4);
    assert.doesNotMatch(JSON.stringify(result),/private-untrusted|[a-f0-9]{64}/);
  } finally {db.close();}
});

test('conflicting closes quarantine both wheel samples once across four targets',()=>{
  const variant=session(1);
  variant.frames[2].fuel--;
  const rows=[session(1),session(2),session(3),variant,session(4,true)];
  const result=inspect(rows);
  assert.equal(result.wheelSamples,16);
  assert.deepEqual(result.wheelRejections,{});
  assert.deepEqual(result.skippedForecastWheels,{insufficient_intervals:4});
  assert.deepEqual(result.excludedHistoryWheelSamples,{conflicting_end_anchor:8});
  assert.deepEqual(inspect(rows.reverse()),result);
});

test('overlaps drop only the later close; identical copies are separate exclusions',()=>{
  const later=session(1);
  for (const f of later.frames.slice(5)) {
    f.at+=500; f.measured+=500; f.received+=500;
  }
  evidence(later.frames);
  const result=inspect([later,session(1),session(1),session(2),session(3),session(4,true)]);
  assert.equal(result.wheelSamples,20);
  assert.deepEqual(result.skippedForecastWheels,{});
  assert.deepEqual(result.excludedHistoryWheelSamples,{overlapping_interval:4,duplicate_end_anchor:4});
});

test('a revision available exactly at target start cannot affect exclusions or issuance',()=>{
  const variant=session(1);
  variant.frames[2].fuel--;
  variant.laps[0].received=epoch+402008;
  const result=inspect([session(1),session(2),session(3),variant,session(4,true)]);
  assert.equal(result.wheelSamples,16);
  assert.deepEqual(result.skippedForecastWheels,{});
  assert.deepEqual(result.excludedHistoryWheelSamples,{});
});

test('multiple blocks of one session are not independent history',()=>{
  const history=[1,2,3].map(n=>({...session(n),session:'c'.repeat(64)}));
  const b=session(4,true);
  assert.deepEqual(inspect([b,...history]).skippedForecastWheels,{insufficient_sessions:4});
  history[0].current=true;
  assert.deepEqual(inspect([...history,b]).skippedForecastWheels,{ambiguous_current:4});
  assert.deepEqual(inspect([]).skippedForecastWheels,{});
});
