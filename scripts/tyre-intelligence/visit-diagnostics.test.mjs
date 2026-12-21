import test from 'node:test';
import assert from 'node:assert/strict';
import {extract} from './intervals.mjs';
import {evidence} from './zone-fixture.mjs';

const laps = [11,12,13].map(lap => ({lap,clean:true}));
const open = {includeOpen:true};
function replay(last = 96, answer = null) {
  // Flat counters. Service requests are not confirmation of the observed profile.
  return evidence([
    [0,false,98], [10,true,98], [13,true,98], [34,true,89], [35,false,89,answer],
    [250,true,89], [274,true,last], [275,false,last,answer],
  ].map(([s,pit,value,confirmation],seq) => {
    const at = 1700000000000 + s*1000;
    return {seq,at,pit,lap:s < 250 ? 10 : 14,fuel:20,answer:confirmation,
      measured:at-17,wear:Array(4).fill(value),sets:Array(4).fill(1),
      driver:'private',sessionId:'private',received:at+10,known:at+20};
  }));
}
function diagnose(frames) {
  const expected = extract(frames,laps,open);
  assert.ok(!('visitDiagnostics' in expected));
  const {visitDiagnostics,...actual} = extract(frames,laps,{...open,diagnose:true});
  assert.deepEqual(actual,expected);
  return {...actual,visitDiagnostics};
}
function rows(visit,direction,status = 'closed') {
  return Array.from({length:4},(_,wheel) => ({visit,wheel,status,
    changes:direction ? [{direction,offsetMs:23983}] : []}));
}

test('four then none: two local visits, no inference from a rise or request', () => {
  const frames = replay();
  frames[1].flags = 15;
  frames[5].flags = 0;
  const result = diagnose(frames);
  assert.deepEqual(result.visitDiagnostics,[...rows(1,'minimum_down'),...rows(2,'zone_up')]);
  assert.deepEqual(result.rejected,{unknown_pit:4,wear_increase:4});
  assert.deepEqual(result.samples,[]);
  assert.deepEqual(result.endLabels,[]);
  frames[5].flags = 15;
  assert.deepEqual(diagnose(frames),result);
});

test('cancelled request before service does not establish continuity', () => {
  const frames = replay(84);
  frames[1].flags = 15;
  frames[2].flags = 0;
  const result = diagnose(frames);
  assert.deepEqual(result.visitDiagnostics,[...rows(1,'minimum_down'),...rows(2,'minimum_down')]);
  assert.deepEqual(result.rejected,{unknown_pit:8});
  assert.deepEqual(result.samples,[]);
  const confirmed = diagnose(replay(84,'none'));
  assert.equal(confirmed.samples.length,4);
  assert.deepEqual(confirmed.visitDiagnostics,result.visitDiagnostics);
});

for (const restart of ['epoch','sequence','missing evidence']) {
  test(`${restart}: interrupt once and resume only at a fresh entry`, () => {
    const frames = replay();
    frames.splice(4,0,{...structuredClone(frames[3]),seq:4,at:frames[3].at+100});
    for (const f of frames.slice(5)) f.seq++;
    if (restart === 'epoch') for (const f of frames.slice(4)) f.evidence.epoch = 'cd'.repeat(16);
    if (restart === 'sequence') frames[4].seq = frames[3].seq;
    if (restart === 'missing evidence') frames[4].evidence = null;

    const result = diagnose(frames);
    assert.deepEqual(result.visitDiagnostics,[...rows(1,'minimum_down','interrupted'),...rows(2,'zone_up')]);
    assert.deepEqual(result.samples,[]);
  });
}

test('missing entry cannot create a visit; missing exit leaves the next visit open', () => {
  const result = diagnose(replay().slice(1,-1));
  assert.deepEqual(result.rejected,{missing_entry:4,missing_exit:4});
  assert.deepEqual(result.visitDiagnostics,rows(1,'zone_up','open'));
  assert.deepEqual(diagnose(replay().map(f => ({...f,evidence:null}))).visitDiagnostics,[]);
});

test('track only the fresh rising zone on its own wheel, never a post-exit change', () => {
  const frames = replay().slice(0,5);
  for (const f of frames.slice(3)) {
    f.wear.fill(98);
    delete f.zones;
  }
  evidence(frames);
  for (const f of frames.slice(3)) {
    f.zones[2][1] = 99;
    f.evidence.zoneMs[7] = frames[3].measured-100;
  }
  const expected = rows(1);
  expected[2].changes.push({direction:'zone_up',offsetMs:23883});
  frames.push({...replay()[6],pit:false});
  assert.deepEqual(diagnose(frames).visitDiagnostics,expected);
  assert.deepEqual(diagnose(replay().slice(0,3)).visitDiagnostics,rows(1,null,'open'));
});

test('only explicit private replay opt-in adds diagnostics', () => {
  const frames = replay();
  const standard = extract(frames,laps);
  assert.deepEqual(Object.keys(standard),['samples','rejected']);
  assert.deepEqual(extract(frames,laps,{diagnose:true}),standard);
  assert.deepEqual(extract(frames,laps,{...open,diagnose:'false'}),extract(frames,laps,open));
});
