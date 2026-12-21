import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {evidence} from './zone-fixture.mjs';
import {coverage} from './intake-coverage.mjs';

const cli = input => spawnSync(process.execPath,[fileURLToPath(new URL('./intake-coverage.mjs',import.meta.url))],{input,encoding:'utf8'});
function trip() {
  const frames = [99,99,94,94,94,90,90].map((v,seq)=>({seq,at:1000+1000*seq,measured:1000+1000*seq,
    received:1100+1000*seq,lap:seq<4?1:2,pit:seq%3!==0,fuel:20,wear:Array(4).fill(v),sets:Array(4).fill(1)}));
  return {kind:'practice',group:1,session:'123456789',frames:evidence(frames),laps:[]};
}
function proof(row) {
  const {kind,group,session}=row;
  row.wheelVisits=[1,4].flatMap(entry=>[0,1,2,3].map(wheel=>({kind,group,session,wheel,entry,
    epoch:'ab'.repeat(16),incoming:entry+1,from:entry-1,exit:entry+2,source:'executed_service',complete:true,
    measuredAt:row.frames[entry+1].at,serviceAt:row.frames[entry+1].at+100,knownAt:row.frames[entry+2].received,
    action:entry===1?'replaced':'retained',brandNew:entry===1})));
  return row;
}
const summary = row => coverage([row]).byKind.practice;

test('CLI: empty, ordinary road, no raw output even on malformed or augmented rows',()=>{
  assert.deepEqual(JSON.parse(cli('').stdout),{blocks:0,duplicates:0,frames:0,byKind:{}});
  const row=trip(); row.frames=row.frames.slice(0,1);
  const result=cli(JSON.stringify(row));
  assert.equal(result.status,0);
  assert.doesNotMatch(result.stdout+result.stderr,/123456789|abab|wear|zones\":\[/);
  assert.equal(JSON.parse(result.stdout).byKind.practice.visits.closed,0);
  for(const input of ['123456789 bad',JSON.stringify(proof(trip()))]) {
    const bad=cli(input); assert.equal(bad.status,1); assert.equal(bad.stdout,''); assert.doesNotMatch(bad.stderr,/123456789|abab/);
  }
});
test('four then none: passive reception, not executed service; repeated blocks count once',()=>{
  const row=trip();
  for(const f of row.frames.slice(2)) f.sets.fill(2);
  evidence(row.frames);
  const report=coverage([row,structuredClone(row)]), s=report.byKind.practice;
  assert.equal(report.duplicates,1); assert.equal(report.frames,7);
  assert.equal(s.visits.closed,2); assert.equal(s.freshAllWheels,2);
  assert.deepEqual(s.visitWheels,{unproven_visit:8});
  assert.equal(s.trainingIntervals,0); assert.equal(s.firstEndpoints,0);
  assert.equal(s.wheels[0].frames.fresh,2);
  assert.equal(s.wheels[0].frames.unchanged,4);
  row.frames[1].confirmation={answer:'tyres',time:4000}; row.frames[4].confirmation={answer:'none',time:7000};
  assert.equal(summary(row).endLabels,4); assert.equal(summary(row).firstEndpoints,0);
});
test('missing clocks, partial clocks, repeated and open visits',()=>{
  const row=trip(); row.frames.forEach(f=>f.evidence=null);
  assert.deepEqual(summary(row).visitWheels,{missing_clocks:8});
  assert.equal(summary(row).wheels[0].frames.missing_clocks,7);
  const partial=trip();partial.frames[2].evidence.zoneMs[0]=null;
  assert.equal(summary(partial).wheels[0].frames.fresh,1);
  assert.deepEqual(summary(partial).visitWheels,{missing_clocks:1,unproven_visit:7});
  const open=trip();open.frames.pop(); open.frames[2].evidence.zoneMs[0]=1000;
  assert.equal(summary(open).visits.open,1);// The changed value with an old clock and the subsequent late tick both fail.
  assert.equal(summary(open).wheels[0].frames.stale_wear,2);
  const stale=trip();stale.frames.length=2;stale.frames.push({...stale.frames[0],measured:2000,at:3000,received:3100,seq:2});
  assert.deepEqual(summary(stale).visitWheels,{no_refresh:4});
});
test('synthetic oracle only: first endpoints vs retained pairs vs training; no double counting',()=>{
  const row=proof(trip()); assert.equal(summary(row).firstEndpoints,4);
  for(const p of row.wheelVisits.slice(1,4)) Object.assign(p,{action:'retained',brandNew:false});
  const s=summary(row);assert.equal(s.firstEndpoints,1);assert.equal(s.measuredIntervals,3);
  assert.equal(s.trainingIntervals,0);assert.deepEqual(s.visitWheels,{proven:8});
  row.wheelVisits.push(row.wheelVisits[4]);assert.equal(summary(row).firstEndpoints,0);
  row.wheelVisits.forEach(p=>p.source='self_report');assert.equal(summary(row).measuredIntervals,0);
});
test('sequence hole, epoch change and receipt reversal do not create cycle evidence',()=>{
  const row=proof(trip());row.frames.slice(4).forEach(f=>f.seq++);
  assert.equal(summary(row).gaps.sequence,1);assert.equal(summary(row).firstEndpoints,0);
  const reset=proof(trip());reset.frames[2].evidence.epoch='ac'.repeat(16);
  assert.equal(summary(reset).gaps.epoch,2);assert.equal(summary(reset).firstEndpoints,0);
  const reversed=proof(trip());reversed.frames[3].received=1;
  assert.equal(summary(reversed).gaps.receipt,1);assert.equal(summary(reversed).firstEndpoints,0);
});
test('no pit: regular training intervals survive; source kinds stay separate',()=>{
  const row=trip();
  row.frames.forEach((f,i)=>{f.pit=false;f.lap=i;});
  row.laps=[4,5].map(lap=>({lap,clean:true,started:lap*1000-100,ended:lap*1000+800,received:lap*1000+900}));
  const report=coverage([row,{...row,kind:'offline testing'}]);
  for(const s of Object.values(report.byKind)) {
    assert.equal(s.trainingIntervals,4);
    assert.equal(s.trainOnly,0);
    assert.equal(s.measuredIntervals,0);
    assert.equal(s.wheelFrames.fresh,8);
    assert.equal(s.visits.closed,0);
  }
  assert.equal(Object.keys(report.byKind).length,2);
});
test('between exits: any zone clock rollback breaks continuity, not stale wear alone',()=>{
  const control=summary(trip());
  for(let zone=0;zone<12;zone++) {
    const row=trip();
    row.frames[4].evidence.zoneMs[zone]=1000;
    const s=summary(row);
    assert.deepEqual(s.betweenVisits,{invalid_frame_or_clocks:1});
    assert.deepEqual(s.gaps,control.gaps);
    assert.equal(s.trainingIntervals,control.trainingIntervals);
    s.wheels.forEach((slot,w)=>{
      if (w===Math.floor(zone/3)) assert.equal(slot.frames.stale_wear,1);
      else assert.deepEqual(slot,control.wheels[w]);
    });
  }
  const stale=trip();
  stale.frames[5].evidence.zoneMs[0]=stale.frames[4].evidence.zoneMs[0];
  assert.ok(summary(stale).wheels[0].frames.stale_wear);
  assert.deepEqual(summary(stale).betweenVisits,{continuous:1});
});
test('between exits: preserve the first gap and do not carry a rollback into the next pair',()=>{
  for(const [hole,rollback,reason] of [[4,5,'sequence'],[4,4,'sequence'],[5,4,'invalid_frame_or_clocks']]) {
    const row=trip();
    row.frames.slice(hole).forEach(f=>f.seq++);
    row.frames[rollback].evidence.zoneMs[0]=1000;
    assert.deepEqual(summary(row).betweenVisits,{[reason]:1});
  }
  const row=trip();
  row.frames[3].evidence.zoneMs[0]=1000;
  assert.deepEqual(summary(row).betweenVisits,{continuous:1});
  row.frames[6].evidence.zoneMs[0]=1000;
  assert.deepEqual(summary(row).betweenVisits,{invalid_frame_or_clocks:1});
});
test('overlaps fail closed; inter-visit gaps counted separately from in-pit refreshes',()=>{
  const row=trip();
  assert.throws(()=>coverage([row,{...row,frames:row.frames.slice(3)}]));
  const disputed=structuredClone(row);disputed.frames[0].at++;
  assert.throws(()=>coverage([row,disputed]));
  const partial=trip();partial.frames[5].evidence.zoneMs[4]=null;
  assert.equal(summary(partial).betweenVisits.invalid_frame_or_clocks,1);
  assert.equal(summary(row).proof.missingIncoming,8);
  assert.equal(summary(row).betweenVisits.continuous,1);
  row.frames.splice(4,0,{...row.frames[3],seq:5,at:4500,received:4600});
  row.frames.slice(5).forEach(f=>f.seq+=2);
  const s=summary(row);
  assert.deepEqual(s.betweenVisits,{sequence:1});
  assert.equal(s.wheelFrames.fresh,8);
  assert.equal(s.proof.missingIncoming,8);
  assert.equal(s.visitWheels.unproven_visit,8);
});
