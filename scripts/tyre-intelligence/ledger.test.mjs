import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { readForecasts, runSnapshot } from './ledger.mjs';

test('account expiry hides scores before purge and never extends the 30 day cap', t => {
  const db = open(t), groups = snapshot();
  groups.set(other, {...groups.get(scope), predictionDays:90});
  const sessions = new Map([...groups.keys()].map(k => [k,new Set([target.session])]));
  assert.deepEqual(runSnapshot(db,groups,now), counts(2));
  groups.set(scope,{samples:[close],targets:[],predictionDays:2});
  groups.set(other,{samples:[close],targets:[],predictionDays:90});
  assert.deepEqual(runSnapshot(db,groups,close.availableAt), counts(0,2));
  const read = time => [...readForecasts(db,groups,sessions,time)];
  const expiry = now + 2*86400000;
  assert.equal(read(expiry-1).length,2);
  assert.deepEqual(read(expiry),[{scope:other,pair:[0.75,0.25]}]);
  assert.equal(rows(db).length,2);
  assert.deepEqual(runSnapshot(db,groups,expiry),counts(0,0,1));
  assert.equal(rows(db)[0].scope,other);
  assert.deepEqual(runSnapshot(db,groups,now+30*86400000),counts(0,0,1));
});

const now = 1700000000000;
const scope = `offline testing:${'a'.repeat(64)}`;
const other = `practice:${'a'.repeat(64)}`;
const target = {session:'b'.repeat(64), wheel:0, start:now-5000, received:now-1000, startFuel:41.25};
const history = [1,2,3].map((rate, i) => ({
  session:String(i).repeat(64), wheel:0, start:now-90000, end:now-60000,
  availableAt:now-50000, rate, laps:i ? 3 : 8, trainOnly:true,
}));
const close = {...target, laps:4, rate:1.75, end:now+60000, availableAt:now+70000};
const snapshot = (samples=history, targets=[target]) => new Map([[scope,{samples,targets}]]);
const counts = (issued=0, scored=0, purged=0) => ({issued,scored,purged});
const rows = db => db.prepare('SELECT * FROM forecasts').all().map(row => ({...row}));
function open(t, path=':memory:') {
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  return db;
}

test('durable frozen prediction, delayed outcome and idempotent score versus baseline', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tyre-test-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const path = join(dir,'ledger.sqlite');
  const first = new DatabaseSync(path);
  try { assert.deepEqual(runSnapshot(first,snapshot(),now), counts(1)); }
  finally { first.close(); }
  const db = open(t,path);
  assert.deepEqual(runSnapshot(db,snapshot(history.map(s => ({...s,rate:4}))),now+1), counts());
  const frozen = {scope,session:target.session,wheel:0,start:target.start,issuedAt:now,forecast:1,baseline:2,error:null,baselineError:null};
  assert.deepEqual(rows(db), [frozen]);
  const closed = snapshot([close],[]);
  assert.deepEqual(runSnapshot(db,closed,close.availableAt-1), counts());
  assert.deepEqual(runSnapshot(db,closed,close.availableAt), counts(0,1));
  assert.deepEqual(runSnapshot(db,closed,close.availableAt), counts());
  assert.deepEqual(rows(db), [{...frozen,error:0.75,baselineError:0.25}]);
});

test('declines cold, stale, future, ambiguous and already closed starts', t => {
  const db = open(t);
  for (const change of [{start:now-30001},{received:now-30001},{start:now+1},{received:now+1},{received:null},{trainOnly:true}]) {
    assert.deepEqual(runSnapshot(db,snapshot(history,[{...target,...change}]),now), counts());
  }
  for (const input of [snapshot([]),snapshot(history,[target,target]),snapshot([...history,close]),snapshot(history,[])]) {
    assert.deepEqual(runSnapshot(db,input,now), counts());
  }
  assert.deepEqual(runSnapshot(db,snapshot(history,[{...target,start:now-30000,received:now}]),now), counts(1));
});

test('only unique matching evidence straddling issue may score; revoke on loss or conflict', t => {
  const db = open(t);
  runSnapshot(db,snapshot(),now);
  for (const samples of [[],[close,close],[close,{...close,rate:3}],[close,{...close,end:close.end+1}],
    [close,{...close,start:target.start-1}], ...[{trainOnly:true},{wheel:1},{session:'f'.repeat(64)},
      {start:target.start+1},{end:now},{availableAt:undefined},{availableAt:now},{rate:6},{laps:2}].map(change=>[{...close,...change}])]) {
    assert.deepEqual(runSnapshot(db,snapshot([close],[]),close.availableAt), counts(0,1));
    assert.deepEqual(runSnapshot(db,snapshot(samples,[]),close.availableAt), counts());
    assert.equal(rows(db)[0].error,null);
    assert.equal(rows(db)[0].baselineError,null);
  }
});

test('an endpoint can score one start and issue the next, independently by wheel', t => {
  const db = open(t);
  const pool = history.flatMap(row => [row,{...row,wheel:1}]);
  const targets = [target,{...target,wheel:1}];
  assert.deepEqual(runSnapshot(db,snapshot(pool,targets),now),counts(2));
  const next = {...target,start:close.end,received:close.availableAt};
  const input = snapshot([...pool,close],[next]);
  assert.deepEqual(runSnapshot(db,input,close.availableAt),counts(1,1));
  assert.deepEqual(runSnapshot(db,input,close.availableAt),counts());
  assert.deepEqual(rows(db).filter(row => row.error !== null).map(row => [row.wheel,row.start]),[[0,target.start]]);
});

test('scope isolation, withdrawal, expiry and empty full snapshot', t => {
  const db = open(t);
  const groups = snapshot();
  groups.set(other,groups.get(scope));
  assert.deepEqual(runSnapshot(db,groups,now), counts(2));
  assert.deepEqual(runSnapshot(db,snapshot([close],[]),close.availableAt), counts(0,1,1));
  assert.equal(rows(db)[0].scope,scope);
  const expiry = now + 30*86400000;
  assert.deepEqual(runSnapshot(db,snapshot([close],[]),expiry-1), counts());
  assert.deepEqual(runSnapshot(db,snapshot([close],[]),expiry), counts(0,0,1));
  runSnapshot(db,groups,expiry); // stale targets cannot be reissued
  assert.equal(rows(db).length,0);
  runSnapshot(db,snapshot(history,[{...target,start:expiry,received:expiry}]),expiry);
  assert.deepEqual(runSnapshot(db,new Map(),expiry), counts(0,0,1));
});

test('bad snapshot or failed write cannot partially purge the ledger', t => {
  const db = open(t);
  runSnapshot(db,snapshot(),now);
  const before = rows(db);
  for (const bad of [null,[],new Map([['race:1',{samples:[],targets:[]}]]),snapshot([{...close,session:'raw'}]),
    snapshot(history,[{...target,session:'B'.repeat(64)}])]) assert.throws(()=>runSnapshot(db,bad,now));
  assert.throws(()=>runSnapshot(db,new Map(),NaN));
  db.exec(`CREATE TRIGGER fail BEFORE INSERT ON forecasts BEGIN SELECT RAISE(ABORT,'blocked'); END`);
  assert.throws(()=>runSnapshot(db,new Map([[other,{samples:history,targets:[target]}]]),now),/blocked/);
  assert.deepEqual(rows(db),before);
  assert.deepEqual(runSnapshot(db,new Map(),now),counts(0,0,1));
});
