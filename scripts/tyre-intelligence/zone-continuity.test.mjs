import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { extract } from './intervals.mjs';
import { collect } from './replay.mjs';
import { apply } from './worker.mjs';
import { evidence } from './zone-fixture.mjs';

function block() {
  const frames = evidence([99,98,98,98,91,91,91].map((wear,i) => ({
    seq:i+1, at:10000+i*1000, received:10100+i*1000, measured:10000+i*1000,
    pit:i>=2 && i<=5, lap:[1,1,6,6,6,7,7][i], fuel:50-i, sets:[1,1,1,1],
    wear:[wear,90,90,90], trigger:'sim_refresh'
  })));
  frames[2].confirmation = {answer:'fuel',time:17000};
  const laps = [3,4,5,6].map(lap => ({lap,clean:true,started:11000+lap*250,ended:11100+lap*250,received:11200+lap*250}));
  return {frames,laps,kind:'race',session:'a'.repeat(64),group:'b'.repeat(64),current:true};
}
function state(b) { return [...collect([b]).groups.values()][0]; }
function worker(b) {
  const db = new DatabaseSync(':memory:');
  try {return apply(db,JSON.stringify(b)+'\n{"completeAt":18000}',18000);}
  finally {db.close();}
}

test('confirmed same set: measure before finish, qualify only at exit and confirmation',()=>{
  const b = block();
  const {samples,targets} = state(b);
  assert.deepEqual(samples.map(s=>[s.wheel,s.start,s.end,s.measuredAt,s.availableAt,s.laps,s.rate]),[[0,11000,14000,14000,17000,5,1.4]]);
  assert.deepEqual(targets,[]);
  assert.equal(worker(b).diagnostics.wheelSamples,1);
  b.frames[0].wear[0]=98;
  delete b.frames[0].zones;
  evidence(b.frames);
  assert.equal(state(b).samples.length,0);
  assert.equal(state(b).stats.evidence[0].endLabels,1);
});

for (const [step,order] of [[3,'before'],[4,'same'],[5,'after']]) test(`counter ${order}: candidate only, never infer physical assignment`,()=>{
  const b = block();
  b.frames[2].confirmation = {answer:'tyres',time:17000};
  for (const f of b.frames.slice(step)) f.sets[0]++;
  evidence(b.frames);
  const {stats,samples,targets} = state(b);
  assert.deepEqual([samples,targets],[[],[]]);
  assert.equal(stats.evidence[0][order],1);
  assert.equal(stats.evidence[0].endLabels,0);
  assert.equal(stats.evidence[1].candidates,0);
  const result = extract(b.frames,b.laps,{includeOpen:true});
  assert.deepEqual(result.candidates.map(c=>[c.wheel,c.at,c.lap,c.remaining,c.increment]),[[0,14000,6,91,b.frames[step].at]]);
  assert.deepEqual(result.endLabels,[]);
});

test('a per-wheel step plus a rise and even a global answer never proves an outgoing baseline',()=>{
  for (const answer of ['both','tyres',null]) {
    const b = block();
    b.frames[2].confirmation = answer && {answer,time:15500};
    for (const f of b.frames.slice(4)) {
      f.sets[0]++;
      f.wear[0]=100;
      f.zones[0].fill(100);
    }
    evidence(b.frames);
    assert.deepEqual(state(b).targets,[]);
    assert.equal(worker(b).diagnostics.wheelSamples,0);
  }
});

test('no finish, own clock before global snapshot; reject conflicting totals, stale, reset and duplicate steps',()=>{
  const b=block();
  for (const f of b.frames.slice(4)) {
    f.lap=6;
    f.evidence.zoneMs.fill(13975,0,3);
  }
  assert.deepEqual(state(b).samples.map(s=>[s.end,s.measuredAt,s.laps,s.rate]),[[13975,13975,5,1.4]]);
  for (const mutate of [f=>f.setsUsed=2,f=>f.setsAvailable=255,f=>f.sets[0]=255,
    f=>f.evidence.epoch='b'.repeat(32),f=>f.evidence.counterMs[0]++,f=>f.evidence.zoneMs[0]=1,
    f=>f.evidence.zoneMs[1]=null,f=>f.evidence.counterMs[1]='0']) {
    const bad=structuredClone(b);
    mutate(bad.frames[4]);
    assert.equal(worker(bad).diagnostics.wheelSamples,0);
  }
  const duplicate=block();
  duplicate.frames.slice(4).forEach((f,i)=>{f.sets[0]+=i?2:1;});
  evidence(duplicate.frames);
  assert.equal(state(duplicate).stats.evidence[0].candidates,0);
});

test('no false pair when successive returns change the reported minimum twice on the road',()=>{
  const b=block();
  for (const [i,f] of b.frames.entries()) {
    f.pit=false;
    f.zones[0]=i===0?[89,null,null]:i<3?[89,88,null]:[89,88,84];
    f.wear[0]=[89,88,88,84,84,84,84][i];
    delete f.confirmation;
  }
  evidence(b.frames);
  assert.equal(worker(b).diagnostics.wheelSamples,0);
  assert.deepEqual(state(b).targets,[]);
});

function road(time, closed) {
  const b=block();
  b.frames[2].confirmation=time && {answer:'fuel',time};
  for (const [at,lap,remaining] of [[18000,7,90],[24000,11,86]].slice(0,closed?2:1)) {
    b.frames.push({...b.frames.at(-1),seq:b.frames.length+1,at,received:at+100,measured:at,
      lap,wear:[remaining,90,90,90],zones:undefined});
  }
  if (closed) for (const lap of [9,10,11]) {
    const started=19000+(lap-9)*1000;
    b.laps.push({lap,clean:true,started,ended:started+900,received:started+950});
  }
  evidence(b.frames);
  return b;
}

test('dependent road starts require confirmation at start, not at worker execution',()=>{
  const history=['c','d','e'].map(id=>({...block(),session:id.repeat(64),current:false}));
  for (const [time,expected] of [[null,0],[17000,1],[19000,0]]) {
    const db=new DatabaseSync(':memory:');
    const snapshot=(closed,now)=>apply(db,[...history,road(time,closed),{completeAt:now}]
      .map(row=>JSON.stringify(row)).join('\n'),now);
    try {
      assert.equal(snapshot(false,20000).issued,expected);
      assert.equal(snapshot(true,25000).scored,expected);
    } finally {db.close();}
  }
});

test('late proof gates every dependent anchor until an independent epoch',()=>{
  const b=road(26000,true);
  const {samples,targets}=state(b);
  assert.deepEqual(samples.map(s=>[s.start,s.availableAt,s.trainOnly]),[[11000,26000,false],[18000,26000,true]]);
  assert.deepEqual(targets,[]);
  for (const f of b.frames.slice(-2)) f.evidence.epoch='c'.repeat(32);
  assert.deepEqual(state(b).targets.map(t=>t.start),[24000]);
});

test('non-minimum update preserves only a later complete end label, not a pair',()=>{
  for (const knownStart of [false,true]) {
    const b=block();
    for (const [i,f] of b.frames.entries()) {
      if (i===0 && knownStart) continue;
      if (i<4) f.zones[0]=[98,98.31,i===3?98.42:98.57];
      f.wear[0]=Math.min(...f.zones[0]);
    }
    evidence(b.frames);
    const {samples,stats}=state(b);
    assert.deepEqual([stats.evidence[0].candidates,stats.evidence[0].endLabels,samples],[1,1,[]]);
    for (const f of b.frames.slice(4)) f.zones[0][2]=98.42;
    evidence(b.frames);
    assert.equal(state(b).stats.evidence[0].endLabels,0);
  }
});

test('late drop after unknown service never becomes a road start',()=>{
  const b=block();
  b.frames[2].confirmation=null;
  b.frames.push({...b.frames.at(-1),at:19000,received:19100,measured:19000,seq:8,wear:[89,90,90,90],zones:undefined});
  evidence(b.frames);
  assert.deepEqual(state(b).targets,[]);
});

test('mask loss/return, temperature heartbeat, noise and legacy minima cannot train',()=>{
  for (const values of [[[89,88,84],[89,88,null],[89,88,84],[89,88,84]], [99,98.97,98.97,98.95].map(n=>[n,n,n]),[99,99,99,99].map(n=>[n,n,n])]) {
    const frames = evidence(block().frames.slice(0,4).map((f,i)=>({...f,pit:false,lap:[1,1,2,6][i],zones:[values[i],...f.zones.slice(1)],wear:[Math.min(...values[i].filter(Number.isFinite)),90,90,90]})));
    const result = extract(frames,[2,3,4,5].map(lap=>({lap,clean:true})),{includeOpen:true});
    assert.deepEqual(result.samples,[]);
    assert.equal(result.anchors[0],null);
  }
  for (const mutate of [f=>delete f.zones,f=>delete f.evidence,f=>f.evidence.zoneMs[0]=f.at+26,f=>f.evidence.epoch='A'.repeat(32),f=>f.evidence.extra=true,f=>f.evidence.zoneMs[0]--,f=>f.evidence.counterMs.pop(),f=>f.zones[0][2]=null]) {
    const b=block(); mutate(b.frames[3]);
    assert.equal(worker(b).diagnostics.wheelSamples,0);
  }
});
