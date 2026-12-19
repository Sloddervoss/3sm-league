import test from 'node:test';
import assert from 'node:assert/strict';
import { replay } from './replay.mjs';
import { evidence } from './zone-fixture.mjs';
function block(n) {
  const t = n*100000;
  const frames = [99,99,98,98,98,92,92].map((wear,i) => ({seq:i+1,at:t+i*1000,
    measured:t+[0,0,2008,2008,2008,5008,5008][i], trigger:'sim_refresh', received:t+i*1000+50,
    fuel:50-i,lap:[1,1,1,2,4,4,4][i],pit:[1,4,5].includes(i),wear:Array(4).fill(wear),
    sets:Array(4).fill(1),confirmation:i===4?{answer:'fuel',time:t+7000}:i===1?{answer:'fuel',time:t+2008}:null}));
  evidence(frames);
  const laps = [2,3,4].map(lap=>({lap,clean:lap!==2,started:t+lap*1000-1100,ended:t+lap*1000+50,received:t+lap*1000+80,temp:25,fuel:40,load:1}));
  laps[1].started=t+2060;
  laps[2].started=t+3060;
  return {session:String(n),group:1,kind:'race',frames,laps};
}
for (const [time,expected] of [[402007,1],[402008,1],[402009,0],[402050,0],[402051,0]]) {
  test(`start evidence cutoff at capture, confirmation ${time}`,()=>{
    const b=block(4);
    for (const f of b.frames) f.sets.fill(1);
    b.frames[1].confirmation={answer:'fuel',time};
    const w=replay([block(1),block(2),block(3),b]).race.wheels[0];
    assert.equal(w.intervals,4);
    assert.equal(w.scored,expected);
  });
}
test('confirmation after closure cannot retroactively enable a forecast',()=>{
  const b=block(4);
  for(const f of b.frames) f.sets.fill(1);
  b.frames[1].confirmation={answer:'fuel',time:410000};
  const w=replay([block(1),block(2),block(3),b]).race.wheels[0];
  assert.equal(w.intervals,4);
  assert.equal(w.scored,0);
});
test('synthetic entry to score, including same-frame clock order',()=>{
  const report=replay([1,2,3,4].map(block));
  assert.deepEqual(report.race.wheels,Array(4).fill({intervals:4,scored:1,errorSum:0,baselineSum:0}));
});
for(const [key,value] of [['group',2],['kind','practice'],['kind','offline testing']]) test(`isolate ${key} ${value}`,()=>{
  const report=replay([block(1),block(2),block(3),{...block(4),[key]:value}]);
  assert.equal(report.race.wheels[0].scored,0);
});
for(const mutate of [b=>b.frames[2].measured+=30,b=>b.frames[4].confirmation=null,b=>b.frames[4].confirmation.time+=610000,b=>b.laps[1].ended+=9000,b=>b.frames[5].seq+=2]) test(`reject ${mutate}`,()=>{
  const b=block(1);mutate(b);assert.deepEqual(replay([b]).race.wheels,[]);
});
