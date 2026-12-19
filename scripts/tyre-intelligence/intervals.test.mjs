import test from 'node:test';
import assert from 'node:assert/strict';
import { extract as extractIntervals } from './intervals.mjs';
import { evidence } from './zone-fixture.mjs';
const extract = (frames,rows) => extractIntervals(evidence(structuredClone(frames)),rows);

const all = value => Array(4).fill(value);
const laps = [1, 2, 3, 4, 5].map(lap => ({ lap, clean: lap !== 1 && lap !== 4,
  temp: lap * 10, fuel: lap === 2 ? 0 : null, load: null }));
function frame(seq, lap, pit, remaining, set, answer = null) {
  const at = 1700000000000 + seq * 1000;
  return { seq, at, measured: at, fuel: 50 - lap, lap, pit, wear: all(remaining), sets: all(set + 1), answer };
}
function run() {
  const frames = [frame(1, 1, false, 99, 1), frame(2, 1, true, 99, 1),
    frame(3, 1, false, 98, 1, 'fuel'), frame(4, 2, false, 98, 1),
    frame(5, 4, true, 98, 1), frame(6, 4, true, 92, 1), frame(7, 4, false, 92, 1, 'fuel')];
  frames[6].measured = frames[5].measured;
  return frames;
}

test('confirmed continuation at measured 98; carried service refresh, clean interior only', () => {
  const frames = run();
  const { samples, rejected } = extract(frames, laps);
  assert.deepEqual(samples, [0, 1, 2, 3].map(wheel => ({ wheel, start: frames[2].at,
    end: frames[5].at, laps: 3, rate: 2, temp: 25, fuel: 0, load: null })));
  assert.deepEqual(rejected, {});
});

test('partial change never creates anchors for other corners', () => {
  const frames = run();
  for (const f of frames.slice(2)) {
    f.sets[1] = 0;
    f.wear[1] -= 20;
    f.sets[3] = null;
  }
  frames[6].answer = 'none';
  assert.deepEqual(extract(frames, laps).samples.map(s => s.wheel), [0, 2]);
});

for (const [reason, mutate] of [
  ['unknown_pit', f => { f[6].answer = null; }],
  ['counter_conflict', f => { f[2].sets = all(3); }],
  ['counter_conflict', f => { f[3].sets = all(3); }],
  ['counter_conflict', f => { f[5].sets = all(0); }],
  ['missing_data', f => { f[3].wear = all(null); }],
  ['missing_data', f => { f[3].sets = all(null); }],
  ['invalid_frame', f => { f[3].pit = null; }],
  ['discontinuity', f => { f[3].lap = 0; }],
  ['discontinuity', f => { f[3].measured = f[3].at = f[2].at; }],
  ['discontinuity', f => { f[3].seq = 2; }],
  ['wear_increase', f => { f[3].wear = all(99); }],
  ['stale_wear', f => { f[4].wear = all(92); }],
  ['stale_wear', f => { f[2].wear = all(99); }],
  ['implausible_rate', f => { f[5].wear = f[6].wear = all(70); }],
  ['too_short', f => { for (const row of f.slice(4)) row.lap = 3; }],
]) {
  test(`${reason}: ${mutate}`, () => {
    const frames = run();
    mutate(frames);
    const result = extract(frames, laps);
    assert.deepEqual(result.samples, []);
    assert.ok(result.rejected[reason] > 0);
  });
}

test('no automatic change from wear alone, or first snapshot', () => {
  const frames = run();
  for (const f of frames) { f.sets = all(0); f.answer = null; }
  frames[0].wear = frames[1].wear = all(80);
  assert.deepEqual(extract(frames, laps).samples, []);
  assert.deepEqual(extract(frames.slice(2), laps).samples, []);
});

test('missing, duplicate or unclean lap blocks interval', () => {
  for (const rows of [laps.slice(2), [...laps, laps[1]], laps.map(l => ({ ...l, clean: false }))]) {
    assert.deepEqual(extract(run(), rows).rejected, { lap_coverage: 4 });
  }
});

test('a stale or unknown stop cannot be skipped to reach a later refresh', () => {
  for (const answer of ['fuel', null]) {
    const frames = run();
    frames.splice(3, 1, frame(4, 2, true, 98, 1), frame(5, 2, false, 98, 1, answer));
    for (const f of frames.slice(5)) { f.seq++; f.at += 1000; f.measured = f.at; }
    assert.deepEqual(extract(frames, laps).samples, []);
  }
});

test('fresh track updates reuse only the previous endpoint, isolating a single missing corner', () => {
  const frames = run().slice(0, 4);
  frames[3].sets[0] = null;
  frames.push(frame(5, 4, false, 95, 1), frame(6, 7, false, 89, 1));
  const rows = [...laps, { lap: 6, clean: true }];
  assert.deepEqual(extract(frames, rows).samples.map(s => [s.wheel, s.rate]),
    [[1, 1], [2, 1], [3, 1], [1, 2], [2, 2], [3, 2]]);
});

test('zero to one may be initialization, not an automatic change', () => {
  const frames = run();
  frames.forEach((f,i)=>{ f.sets = all(i < 2 ? 0 : 1); });
  frames[2].answer = null;
  assert.deepEqual(extract(frames, laps).samples, []);
  frames[2].answer = 'tyres';
  assert.equal(extract(frames, laps).samples.length, 0);
});

function track() {
  return [frame(1, 1, false, 99, 0), frame(2, 1, false, 97, 0),
    frame(3, 2, false, 97, 0), frame(4, 4, false, 94, 0)];
}

test('two real on-track refreshes without pit, not a carried heartbeat', () => {
  const frames = track();
  frames[2].measured = frames[1].measured;
  const { samples } = extract(frames, laps);
  assert.equal(samples.length, 4);
  assert.equal(samples[0].start, frames[1].at);
  assert.equal(samples[0].rate, 1);
});

for (const mutate of [
  f => { f[1].measured = f[0].measured; },
  f => { f[3].measured = f[2].measured; },
  f => { f[3].measured++; },
  f => { f[3].measured = null; },
  f => { f[3].at += 5001; },
  f => { f[2].fuel = 75; },
  f => { f[2].fuel = null; },
]) {
  test(`no stop: reject ${mutate}`, () => {
    const frames = track();
    mutate(frames);
    assert.deepEqual(extract(frames, laps).samples, []);
  });
}

test('service refresh must originate inside this stop', () => {
  const frames = run();
  frames[5].measured = frames[6].measured = frames[4].measured;
  assert.deepEqual(extract(frames, laps).samples, []);
});

test('a temporary rise within a fuel stop breaks continuity even below the starting value', () => {
  const frames = run();
  frames[5].wear = all(90);
  frames[6].measured = frames[6].at;
  assert.deepEqual(extract(frames, laps).samples, []);
});

test('a later temperature snapshot cannot redate the independently clocked wear refresh', () => {
  const frames = run();
  frames[6].measured = frames[6].at;
  assert.deepEqual(extract(frames, laps).samples.map(s=>s.end),all(frames[5].at));
});
