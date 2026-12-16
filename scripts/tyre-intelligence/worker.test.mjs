import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { apply } from './worker.mjs';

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
  const frames=[80,80,98,98,98,92,92].map((wear,i)=>({seq:i+1,at:t+i*1000,
    measured:t+[0,0,2008,2008,2008,5008,5008][i],trigger:'sim_refresh',received:t+i*1000+50,
    fuel:50-i,lap:[1,1,1,2,4,4,4][i],pit:[1,4,5].includes(i),wear:Array(4).fill(wear),
    sets:Array(4).fill(i<2?1:2),confirmation:i===4?{answer:'fuel',time:t+7000}:null}));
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
