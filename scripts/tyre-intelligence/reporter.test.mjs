import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { chmodSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { apply, openPrivate } from './worker.mjs';
import { buildReport, runReporter } from './reporter.mjs';
import { evidence } from './zone-fixture.mjs';

const now = 1797300000000;
const seal = { startedAt:now-100, completeAt:now };
const snapshot = (rows, end=seal) => [...rows,end].map(r=>JSON.stringify(r)).join('\n');
function block(overrides={}) {
  const t = now-10000;
  const frames = [99,99,98,98,92].map((wear,i)=>({seq:i+1, at:t+i*1000,
    measured:t+[0,0,2008,2008,4000][i], received:t+i*1000+50, trigger:'sim_refresh',
    lap:[1,1,1,2,4][i], pit:i===1, fuel:50-i, wear:Array(4).fill(wear), sets:Array(4).fill(1)}));
  frames[1].confirmation = {answer:'fuel',time:t+2008};
  evidence(frames);
  const laps = [3,4].map(lap=>({lap,clean:true,started:t+lap*1000-900,ended:t+lap*1000-100,received:t+lap*1000-50}));
  return {generation:'7',predictionDays:1,car:' GT 3 ',trackId:42,kind:'race',group:'a'.repeat(64),session:'b'.repeat(64),current:false,frames,laps,...overrides};
}
function ledger(t) {
  const db = new DatabaseSync(':memory:');
  t.after(()=>db.close());
  apply(db,snapshot([]),now);
  const b = block();
  const add = db.prepare('INSERT INTO forecasts VALUES (?,?,?,?,?,?,?,?,?)');
  const insert = (scope,session,wheel,error,baselineError) => add.run(scope,session,wheel,now-7992,now-7000,1,0.5,error,baselineError);
  insert(`race:${b.group}`,b.session,0,1,1.5);
  insert(`race:${b.group}`,b.session,1,null,null);
  insert(`race:${b.group}`,'c'.repeat(64),2,1,1.5);
  insert(`practice:${b.group}`,b.session,2,1,1.5);
  db.exec('PRAGMA query_only=ON');
  return db;
}

test('only persisted pairs with current scoped evidence survive; never issue or mutate',t=>{
  const db = ledger(t);
  const report = rows => buildReport(db,snapshot(rows),now);
  const expected = {car:'GT 3',trackId:42,kind:'race',blocks:2,cleanLaps:4,wheelSamples:8,rejected:{},issued:2,scored:1,mae:1,baselineMae:1.5};
  assert.deepEqual(report([block(),block({group:'f'.repeat(64)})]),{generatedAt:new Date(seal.startedAt).toISOString(),rows:[expected]});
  const changed=block();
  changed.frames.at(-1).wear[0]=99;
  changed.frames.at(-1).zones[0].fill(99);
  assert.deepEqual(report([changed]).rows,[{...expected,blocks:1,cleanLaps:2,wheelSamples:3,rejected:{wear_increase:1},scored:0,mae:null,baselineMae:null}]);
  assert.deepEqual(report([]).rows,[]);
  assert.equal(report([block({kind:'offline testing'})]).rows[0].issued,0);
  assert.equal(report([block(),block()]).rows[0].scored,0);
});

test('reject incomplete, stale, unsafe or conflicting source before any publication',t=>{
  const db=ledger(t);
  for (const data of ['',JSON.stringify(block()),snapshot([], {...seal,completeAt:now-6000}),
    snapshot([block(),block({trackId:44})]),...['', 'a@b','a'.repeat(81),42].map(car=>snapshot([block({car})])),
    ...[0,2147483648,1.5,'42'].map(trackId=>snapshot([block({trackId})]))]) {
    assert.throws(()=>buildReport(db,data,now));
  }
});

test('private reader never creates state and SQLite rejects writes',t=>{
  const dir=mkdtempSync(join(tmpdir(),'tyre-report-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  assert.throws(()=>openPrivate(join(dir,'missing'),true));
  assert.equal(existsSync(join(dir,'missing')),false);
  assert.throws(()=>openPrivate(dir,true));
  const writer=openPrivate(dir);
  try { apply(writer,snapshot([]),now); } finally { writer.close(); }
  chmodSync(join(dir,'tyres.sqlite'),0o600);
  const reader=openPrivate(dir,true);
  try {
    assert.deepEqual(buildReport(reader,snapshot([]),now).rows,[]);
    assert.throws(()=>reader.exec('DELETE FROM forecasts'),/readonly/);
  } finally { reader.close(); }
});

test('row limit aborts the entire publication, never truncates',t=>{
  const db=ledger(t), calls=[];
  const rows=Array.from({length:1001},(_,i)=>block({trackId:i+1,group:i.toString(16).padStart(64,'0')}));
  assert.throws(()=>runReporter(db,'--publish',(_,source)=>{calls.push(source);return snapshot(rows);},()=>now));
  assert.deepEqual(calls,[true]);
});

test('paired means combine scopes without scoring a replay or averaging bucket means',t=>{
  const db=ledger(t), other=block({group:'f'.repeat(64)});
  db.exec('PRAGMA query_only=OFF');
  for (const wheel of [0,1]) db.prepare('INSERT INTO forecasts VALUES (?,?,?,?,?,?,?,?,?)')
    .run(`race:${other.group}`,other.session,wheel,now-7992,now-7000,2,2,0,0);
  db.exec('PRAGMA query_only=ON');
  const [row]=buildReport(db,snapshot([block(),other]),now).rows;
  assert.equal(row.scored,3);
  assert.equal(row.mae,1/3);
  assert.equal(row.baselineMae,0.5);
});

test('explicit publish alone sends one parameterized aggregate via stdin',t=>{
  const db=ledger(t), calls=[];
  const transport=(input,source)=>{calls.push(input);return source?snapshot([block()]):'';};
  for (const mode of [undefined,'--once','publish']) assert.throws(()=>runReporter(db,mode,transport,()=>now));
  assert.equal(calls.length,0);
  const result=runReporter(db,'--dry-run',transport,()=>now);
  assert.equal(calls.length,1);
  assert.match(calls[0],/BEGIN READ ONLY/);
  assert.match(calls[0],/account_policy/);
  assert.match(calls[0],/'trackId'/);
  assert.deepEqual(runReporter(db,'--publish',transport,()=>now),result);
  assert.equal(calls.length,3);
  assert.match(calls[2],/pitwall_learning\.replace_intelligence_v1\(\$1\)/);
  assert.match(calls[1],/SELECT generation::text FROM pitwall_learning.intelligence_v1/);
  assert.doesNotMatch(calls[0],/SELECT generation::text/);
  assert.deepEqual(JSON.parse(Buffer.from(calls[2].match(/payload ([a-f0-9]+)/)[1],'hex')),{...result,generation:'7'});
  for (const generation of [undefined,null,'8','-1']) {
    assert.throws(()=>runReporter(db,'--publish',()=>snapshot([block(),block({generation})]),()=>now));
  }
});
