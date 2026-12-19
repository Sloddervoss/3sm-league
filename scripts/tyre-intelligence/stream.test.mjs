import test from 'node:test';
import assert from 'node:assert/strict';
import { collect, replay } from './replay.mjs';
import { evidence } from './zone-fixture.mjs';

const group = 'ab'.repeat(32), session = '1'.repeat(64);
function block() {
  const frames = [99,99,98,98,92].map((wear,i) => ({
    seq:i+1, at:1000*i, received:1000*i+50, trigger:'sim_refresh',
    measured:[0,0,2008,2008,4000][i], lap:[1,1,1,2,4][i], pit:i===1,
    fuel:50-i, wear:[wear], sets:[1]
  }));
  frames[1].confirmation={answer:'fuel',time:2008};
  evidence(frames);
  const laps = [1,3,4].map(lap => ({lap, clean:true, started:lap*1000-900,
    ended:lap*1000-100, received:lap*1000-50, temp:25, load:1}));
  return {kind:'race', group, session, frames, laps};
}
function state(...rows) {
  return collect(rows).groups.get(`race:${group}`);
}

test('confirmed fuel exit opens one wheel; refresh closes it and opens the next start', () => {
  const b = block();
  const end = b.frames.pop();
  const {targets,samples} = state(b);
  assert.deepEqual(samples, []);
  assert.deepEqual(targets, [{session,wheel:0,start:2008,received:2050,startFuel:48,startTemp:25,startLoad:1}]);
  b.frames.push(end);
  const closed = state(b);
  assert.equal(closed.samples.length, 1);
  const {received,...features} = targets[0];
  for (const [k,v] of Object.entries(features)) assert.equal(closed.samples[0][k],v);
  assert.deepEqual(closed.targets, [{...features,start:4000,received:4050,startFuel:46}]);
  assert.deepEqual(collect([b]).report, replay([b]));
});

test('prior received at start cannot supply features; late service answers are training only', () => {
  const b = block();
  b.frames.pop();
  b.laps[0].received = 2008;
  for (const f of b.frames) f.sets = [1];
  b.frames[1].confirmation = {answer:'fuel',time:2008};
  assert.deepEqual(state(b).targets, [{session,wheel:0,start:2008,received:2050,startFuel:48,startTemp:null,startLoad:null}]);
  b.frames[1].confirmation.time++;
  assert.deepEqual(state(b).targets, []);
});

for (const change of [{pit:true},{seq:1},{at:1},{lap:0},{sets:[3]},{wear:[99]},{fuel:60},{wear:[95]}]) {
  test(`discard broken or pending anchor ${JSON.stringify(change)}`, () => {
    const b = block();
    b.frames.pop();
    Object.assign(b.frames.at(-1), change);
    assert.deepEqual(state(b).targets, []);
  });
}

test('wheel resets are local and an unordered receipt stream cannot revive an older block', () => {
  const b = block();
  b.frames.pop();
  for (const f of b.frames) {
    f.wear[2] = f.wear[0];
    f.sets[2] = f.sets[0];
    f.zones[2] = [...f.zones[0]];
  }
  evidence(b.frames);
  b.frames.at(-1).sets[0] = 0;
  assert.deepEqual(state(b).targets.map(t => t.wheel), [2]);
  b.frames[1].received = 5000;
  assert.deepEqual(state(b,block()).targets, []);
});

test('unknown visit cannot carry an old anchor through exit', () => {
  const b = block();
  b.frames[3].pit = true;
  assert.deepEqual(state(b).targets, []);
});

test('latest receipt wins across sessions even without an anchor; tied blocks abstain', () => {
  const old = block(), next = block();
  next.session = '2'.repeat(64);
  next.frames.pop();
  next.frames.at(-1).received = 4050;
  assert.deepEqual(state(old,next).targets, []);
  next.frames.at(-1).received++;
  assert.equal(state(next,old).targets[0].session, next.session);
  next.frames.at(-1).pit = true;
  for (const rows of [[old,next],[next,old]]) {
    assert.deepEqual(state(...rows).targets, []);
    assert.equal(state(...rows).samples.length, 1);
  }
});

test('accept snapshot numbers or strict lowercase worker keys only', () => {
  assert.ok(collect([{...block(),group:1}]).groups.has('race:1'));
  for (const bad of [0,-1,1.1,'1',group.toUpperCase(),group.slice(1),group+'a',[group]]) {
    assert.throws(() => collect([{...block(),group:bad}]), /Invalid scope/);
  }
});
