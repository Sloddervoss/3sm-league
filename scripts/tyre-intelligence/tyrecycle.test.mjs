import test from 'node:test';
import assert from 'node:assert/strict';
import {collect, replay} from './replay.mjs';
import {evidence} from './zone-fixture.mjs';

function example(partial = false) {
  const scope = {kind:'race',group:1,session:'example'};
  const frames = [], wheelVisits = [];
  let values = [99,99,99,99];
  function frame(at,lap,pit) {
    const f = {seq:frames.length,at,received:at+10,lap,pit,measured:at,fuel:20,
      wear:[...values],zones:values.map(v=>[v+1,v,v+0.5]),sets:[1,1,1,1]};
    frames.push(f);
    return f;
  }
  frame(1000,0,false);
  for (const lap of [4,6,8]) {
    const at = lap*60000;
    const from = frames.at(-1).seq;
    const entry = frame(at,lap,true);
    values = values.map((_,w)=>partial && w ? 98-lap : lap===6 ? 97 : 94);
    const incoming = frame(at+1000,lap,true);
    const exit = frame(at+3000,lap,false);
    for (let wheel=0;wheel<4;wheel++) {
      const replace = lap===4 && (!partial || !wheel);
      wheelVisits.push({...scope,wheel,epoch:'ab'.repeat(16),entry:entry.seq,exit:exit.seq,
        from,complete:true,source:'executed_service',incoming:incoming.seq,measuredAt:incoming.at,
        serviceAt:at+2000,knownAt:exit.received+100,action:replace?'replaced':'retained',brandNew:replace});
    }
  }
  const laps = [6,8].map(lap=>({lap,clean:true,started:(lap-1)*60000,ended:lap*60000-100,
    received:lap*60000+5000}));
  return {...scope,frames:evidence(frames),laps,wheelVisits};
}
function diagnose(row,w=0) {
  const {tyreCycles,...normal} = collect([row],{diagnoseCycles:true});
  assert.deepEqual(normal,collect([row]));
  return tyreCycles[0].filter(x=>x.wheel===w);
}

test('incoming A closes old rubber; B and C measure the new generation, not a change at B',()=>{
  const row = example();
  const {wheelVisits,...plain} = row;
  assert.deepEqual(collect([row]),collect([plain]));
  assert.deepEqual(replay([row]),replay([plain]));
  assert.deepEqual(collect([row],{diagnoseCycles:'true'}),collect([plain]));
  assert.deepEqual(collect([row]).groups.get('race:1').samples,[]);
  for (let w=0;w<4;w++) {
    const [a,b,c] = diagnose(row,w);
    assert.deepEqual([a,b,c].map(x=>x.incoming.zones),[[95,94,94.5],[98,97,97.5],[95,94,94.5]]);
    assert.notEqual(a.generation,a.outgoing);
    assert.equal(a.outgoing,b.generation);
    assert.equal(b.outgoing,c.generation);
    assert.equal(b.generation,c.generation);
    assert.equal(a.interval,null);
    assert.equal(b.interval,null);
    assert.deepEqual(b.estimate,{assumedStart:100,laps:2,rate:1.5});
    assert.deepEqual(c.estimate,{assumedStart:100,laps:4,rate:1.5});
    assert.deepEqual(c.interval,{laps:2,rate:1.5,availableAt:485000});
    assert.equal(b.incoming.measuredAt,361000);
    assert.equal(b.incoming.availableAt,wheelVisits[4].knownAt);
  }
});

test('partial replacement and a used tyre: independent generations, no assumed start',()=>{
  const row = example(true);
  row.wheelVisits[0].brandNew = false;
  for (const f of row.frames.slice(3)) f.sets[0]++;
  evidence(row.frames);
  const [a,b,c] = diagnose(row);
  assert.notEqual(a.outgoing,a.generation);
  assert.equal(b.estimate,null);
  assert.equal(b.interval,null);
  assert.equal(c.interval.rate,1.5);
  for (const w of [1,2,3]) {
    const [first,second] = diagnose(row,w);
    assert.equal(first.generation,second.generation);
    assert.equal(second.interval.rate,1);
    assert.equal(second.estimate,null);
  }
});

test('unknown departure preserves a proven endpoint but breaks continuity',()=>{
  const row=example();
  row.wheelVisits[4].action='unknown';
  const [,b,c]=diagnose(row);
  assert.equal(b.incoming.zones[1],97);
  assert.equal(b.outgoing,null);
  assert.notEqual(b.generation,c.generation);
  assert.equal(c.interval,null);
  assert.equal(c.estimate,null);
});

for (const [reason,alter] of Object.entries({
  duplicate:r=>r.wheelVisits.push({...r.wheelVisits[4]}),
  missing:r=>r.wheelVisits.splice(4,1),
  untrusted:r=>r.wheelVisits[4].source='request',
  scope:r=>r.wheelVisits[4].session='other',
  epoch:r=>r.wheelVisits[4].epoch='cd'.repeat(16),
  stale:r=>r.frames[5].evidence.zoneMs[2]--,
  postService:r=>r.wheelVisits[4].serviceAt=360500,
  early:r=>r.wheelVisits[4].knownAt=360500,
  prematureCoverage:r=>r.wheelVisits[4].knownAt=362500,
  late:r=>r.wheelVisits[4].knownAt=999999,
  wrongVisit:r=>r.wheelVisits[4].exit=9,
  wrongProfile:r=>r.wheelVisits[4].incoming=2,
  wrongTime:r=>r.wheelVisits[4].measuredAt++,
  incomplete:r=>r.wheelVisits[4].complete=false,
  disconnected:r=>r.wheelVisits[4].from=0,
  counter:r=>{for(const f of r.frames.slice(6)) f.sets[0]++; evidence(r.frames);},
  contradictory:r=>r.wheelVisits[4].brandNew=true,
})) test(`${reason}: no bridge through B`,()=>{
  const row=example(); alter(row);
  const [,b,c]=diagnose(row);
  assert.equal(b.outgoing,null);
  assert.equal(c.interval,null);
  assert.equal(c.estimate,null);
  assert.equal(diagnose(row,1)[2].interval.rate,1.5);
});

test('gaps, dirty laps and a rise on retained rubber cannot support a rate',()=>{
  for (const alter of [r=>r.laps.pop(),r=>r.laps[1].clean=false,r=>r.laps.push(r.laps[1]),
    r=>{for(const f of r.frames.slice(7)) f.seq++;},
    r=>{for(const f of r.frames.slice(8)) f.zones[0][0]=99; evidence(r.frames);}]) {
    const row=example(); alter(row);
    const c=diagnose(row)[2];
    assert.equal(c.interval,null);
    assert.equal(c.estimate,null);
  }
});
test('no independent evidence, no mount even with global answer, step and jump',()=>{
  const row=example();
  delete row.wheelVisits;
  row.frames[1].confirmation={answer:'tyres',time:243100};
  row.frames[4].confirmation={answer:'none',time:363100};
  for (const f of row.frames.slice(3)) f.sets[0]++;
  evidence(row.frames);
  assert.ok(diagnose(row).every(x=>!x.outgoing && !x.interval && !x.estimate));
});

test('later proof gates derived values; next replacement only after closing the incoming pair',()=>{
  const row=example();
  row.wheelVisits[0].knownAt=510000;
  row.wheelVisits[8].action='replaced';
  const [a,b,c]=diagnose(row);
  assert.equal(b.availableAt,510000);
  assert.equal(c.interval.availableAt,510000);
  assert.equal(c.generation,a.outgoing);
  assert.notEqual(c.outgoing,c.generation);
  assert.equal(c.incoming.remaining,94);
});

test('missing exit, duplicate sequence, unordered receipt and restart fail closed',()=>{
  const open=example(); open.frames.pop();
  assert.equal(diagnose(open).length,2);
  for (const alter of [r=>r.frames[5].received=1,r=>r.frames[5].seq=4,
    r=>{for(const f of r.frames.slice(4)) f.evidence.epoch='cd'.repeat(16);},
    r=>r.frames[1].confirmation={answer:'none',time:243100}]) {
    const row=example(); alter(row);
    assert.ok(diagnose(row).every(x=>!x.estimate));
  }
});

for (const [name,started,ended] of [
  ['before B exit',361500,362500], ['after C entry',480010,480990],
  ['overlaps exit',362999,479900], ['overlaps entry',420000,480001],
]) test(`inner lap contradicts frame clock: ${name}`,()=>{
  const row=example();
  Object.assign(row.laps[1],{started,ended});
  const [,b,c]=diagnose(row);
  assert.ok(b.outgoing);
  assert.deepEqual([c.reason,c.interval,c.estimate],['lap_coverage',null,null]);
});

for (const seq of [6,7]) test(`visit crosses into or out of inner lap at frame ${seq}`,()=>{
  const row=example();
  row.frames[seq].lap=7; // completed; the current lap is 8
  if (seq===6) row.laps[1].started=362500;
  else row.laps[1].ended=480500;
  assert.equal(diagnose(row)[2].interval.rate,1.5);
  if (seq===6) row.laps[1].started=363001;
  else row.laps[1].ended=479999;
  assert.equal(diagnose(row)[2].reason,'lap_coverage');
});

for (const identity of ['incoming','measuredAt','exit','all']) test(`conflicting entry shares ${identity} on one wheel`,()=>{
  const row=example();
  const revision={...row.wheelVisits[4],entry:3,action:'replaced',knownAt:555000};
  if (identity==='incoming') Object.assign(revision,{exit:60,measuredAt:361001});
  if (identity==='measuredAt') Object.assign(revision,{exit:60,incoming:50});
  if (identity==='exit') Object.assign(revision,{incoming:50,measuredAt:361001});
  assert.equal(diagnose(row)[2].interval.rate,1.5);
  row.wheelVisits.push(revision);
  for (const versions of [row.wheelVisits,[...row.wheelVisits].reverse()]) {
    const [a,b,c]=diagnose({...row,wheelVisits:versions});
    assert.ok(a.outgoing);
    assert.deepEqual([b.outgoing,c.interval,c.estimate],[null,null,null]);
    assert.equal(diagnose(row,1)[2].interval.rate,1.5);
  }
});

test('sharing only the previous exit does not identify a revision',()=>{
  const row=example();
  row.wheelVisits.push({...row.wheelVisits[4],entry:40,incoming:50,exit:60,measuredAt:361001});
  assert.equal(diagnose(row)[2].interval.rate,1.5);
});

test('a counter conflict on one wheel does not resolve four declarations of retention',()=>{
  const row=example();
  row.frames[4].confirmation={answer:'tyres',time:363110};
  row.wheelVisits[7].knownAt=555000;
  for (const f of row.frames.slice(6)) f.sets[3]++;
  evidence(row.frames);
  const [,b,c]=diagnose(row);
  assert.deepEqual([b.outgoing,b.availableAt,c.interval],[null,555000,null]);
});

for (const answer of ['both','tyres']) for (const mode of ['twoSteps','rise']) {
  test(`${answer}: ${mode} on one wheel cannot hide four retained declarations`,()=>{
    const row=example(true);
    row.frames[4].confirmation={answer,time:370000};
    row.wheelVisits[7].knownAt=555000;
    if (mode==='twoSteps') {
      for (const f of row.frames.slice(4)) f.sets[3]+=f.seq<6 ? 1 : 2;
    } else {
      for (const f of row.frames.slice(5,8)) {
        f.wear[3]=95;
        f.zones[3]=[96,95,95.5];
      }
    }
    evidence(row.frames);
    const [,bad,next]=diagnose(row,3);
    assert.equal(bad.reason,mode==='twoSteps' ? 'counter_conflict' : 'wear_increase');
    assert.deepEqual([bad.incoming,bad.outgoing,next.interval],[null,null,null]);
    for (const w of [0,1,2]) {
      const [a,b,c]=diagnose(row,w);
      assert.equal(a.outgoing,b.generation);
      assert.equal(b.incoming.availableAt,370000);
      if (w===0) assert.equal(b.estimate.rate,1.5);
      else assert.deepEqual(b.interval,{laps:2,rate:1,availableAt:370000});
      assert.deepEqual([b.outgoing,b.availableAt,c.interval,c.estimate],[null,555000,null,null]);
    }
  });
}

function counterAtReading(answer,w,mode) {
  const row=example();
  row.frames[4].confirmation={answer,time:370000};
  row.wheelVisits[4+w].knownAt=555000;
  if (mode==='rise') Object.assign(row.wheelVisits[w],{action:'retained',brandNew:false});
  if (mode==='twoSteps') row.frames[4].sets[w]++;
  if (mode==='jump' || mode==='twoSteps') for (const f of row.frames.slice(5)) f.sets[w]+=2;
  evidence(row.frames);
  if (mode==='missingClock') row.frames[5].evidence.counterMs[w]=null;
  if (mode==='clock' || mode==='rise') {
    for (const f of row.frames.slice(5)) f.evidence.counterMs[w]=row.frames[5].at;
  }
  return row;
}

for (const answer of ['both','tyres']) for (const bad of [0,1,2,3]) {
  for (const mode of ['clock','jump','missingClock','rise','twoSteps']) {
    test(`${answer}: ${mode} at refresh on wheel ${bad} preserves only the declaration`,()=>{
      const row=counterAtReading(answer,bad,mode);
      const [,local,next]=diagnose(row,bad);
      assert.deepEqual([local.incoming,local.outgoing,local.estimate,next.interval],[null,null,null,null]);
      assert.equal(local.reason,mode==='twoSteps' ? 'counter_conflict' : 'invalid_transition');
      for (const w of [0,1,2,3]) if (w!==bad) {
        const [a,b,c]=diagnose(row,w);
        assert.equal(a.outgoing,b.generation);
        assert.deepEqual([b.incoming.availableAt,b.estimate.rate],[370000,1.5]);
        assert.deepEqual([b.outgoing,b.availableAt,c.interval,c.estimate],[null,555000,null,null]);
      }
    });
  }
}

function insertAfterReading(row,extra) {
  row.frames.splice(6,0,extra);
  row.frames.forEach((f,i)=>f.seq=i);
  for (const p of row.wheelVisits) for (const k of ['from','entry','incoming','exit']) if (p[k]>=6) p[k]++;
}

for (const age of [5000,5001]) {
  test(`counter conflict: independent refresh age ${age} ms`,()=>{
    const row=counterAtReading('tyres',3,'clock');
    const [entry,reading,exit]=row.frames.slice(4,7);
    // Only the faulty wheel refreshes on the delayed frame.
    const extra=structuredClone(reading);
    reading.at=reading.measured+age;
    reading.received=reading.at+10;
    for (const w of [0,1,2]) {
      reading.zones[w]=entry.zones[w];
      reading.wear[w]=entry.wear[w];
    }
    reading.evidence.zoneMs.splice(0,9,...entry.evidence.zoneMs.slice(0,9));
    Object.assign(extra,{at:367000,measured:367000,received:367010});
    Object.assign(exit,{at:369000,measured:369000,received:369010});
    for (const f of [extra,exit,row.frames[7]]) f.evidence.zoneMs.fill(extra.at,0,9);
    insertAfterReading(row,extra);
    for (const p of row.wheelVisits.slice(4,7)) {
      Object.assign(p,{incoming:extra.seq,measuredAt:extra.at,serviceAt:368000,knownAt:369100});
    }
    const [,b,c]=diagnose(row);
    assert.equal(b.incoming.availableAt,370000);
    assert.equal(b.availableAt,age===5000 ? 555000 : 370000);
    assert.equal(c.interval?.rate,age===5000 ? undefined : 1.5);
  });
}

for (const mode of ['split','unchanged','multiple','missing','partial']) {
  test(`counter error does not create four proven retained declarations: ${mode}`,()=>{
    const row=counterAtReading('both',3,'clock');
    const reading=row.frames[5];
    if (mode==='split') reading.evidence.zoneMs[9]--;
    if (mode==='unchanged') for (const f of row.frames.slice(2,5)) f.zones[3][0]=reading.zones[3][0];
    if (mode==='multiple') {
      const extra=structuredClone(reading);
      Object.assign(extra,{at:361500,measured:361500,received:361510});
      reading.evidence.counterMs[3]=row.frames[4].evidence.counterMs[3];
      for (const f of [extra,...row.frames.slice(6,8)]) {
        f.evidence.counterMs[3]=extra.at;
        f.wear[3]=96;
        f.zones[3]=[97,96,96.5];
        f.evidence.zoneMs.fill(extra.at,9);
      }
      insertAfterReading(row,extra);
    }
    if (mode==='missing') row.wheelVisits.splice(7,1);
    if (mode==='partial') row.wheelVisits[4].action='replaced';
    const [,local]=diagnose(row,3);
    assert.deepEqual([local.incoming,local.outgoing],[null,null]);
    for (const w of [0,1,2]) {
      const [,b,c]=diagnose(row,w);
      const changed=mode==='partial' && w===0;
      assert.equal(b.action,changed ? 'replaced' : 'retained');
      assert.equal(c.generation,b.outgoing);
      assert.equal(c.interval?.rate,changed ? undefined : 1.5);
    }
  });
}

test('global tyres does not imply retention for an undeclared wheel',()=>{
  const row=example();
  row.frames[4].confirmation={answer:'tyres',time:370000};
  row.wheelVisits.splice(7,1);
  assert.equal(diagnose(row,3)[1].outgoing,null);
  for (const w of [0,1,2]) assert.equal(diagnose(row,w)[2].interval.rate,1.5);
});

test('executed global tyres contradicts four retained departures, not their incoming readings',()=>{
  const row=example();
  row.frames[4].confirmation={answer:'both',time:510000};
  for (let w=0;w<4;w++) {
    const [,b,c]=diagnose(row,w);
    assert.equal(b.estimate.rate,1.5);
    assert.equal(b.availableAt,510000);
    assert.deepEqual([b.outgoing,c.interval,c.estimate],[null,null,null]);
  }
});

test('global tyres allows proven partial service; request alone does not contradict retention',()=>{
  const row=example(true);
  row.frames[1].confirmation={answer:'tyres',time:243100};
  row.frames[4].intent='tyres';
  assert.equal(diagnose(row)[1].estimate.rate,1.5);
  for (let w=1;w<4;w++) assert.equal(diagnose(row,w)[1].interval.rate,1);
  assert.equal(diagnose(row)[2].interval.rate,1.5);
});

test('same wheel increase at B with retained A is not a new set',()=>{
  const row=example();
  Object.assign(row.wheelVisits[0],{action:'retained',brandNew:false});
  const [,b,c]=diagnose(row);
  assert.equal(b.reason,'wear_increase');
  assert.equal(b.outgoing,null);
  assert.equal(c.interval,null);
});
