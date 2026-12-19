// Local operator only. A complete snapshot or no changes, never consume piped partial input.
import { spawnSync } from 'node:child_process';
import { readFileSync, mkdirSync, lstatSync, realpathSync, existsSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { collect } from './replay.mjs';
import { predictionLimit, runSnapshot } from './ledger.mjs';

const digest = /^[0-9a-f]{64}$/;
export function parseSnapshot(output, now) {
  const rows = output.trim().split('\n').map(line=>JSON.parse(line));
  const seal = rows.pop();
  if (!Number.isSafeInteger(seal?.completeAt) || !Number.isSafeInteger(now) || Math.abs(now-seal.completeAt)>5000) throw Error('Snapshot clock');
  const active = new Map(), limits = new Map();
  for (const row of rows) {
    if (typeof row.group !== 'string' || typeof row.session !== 'string' || !digest.test(row.group) || !digest.test(row.session) || !Array.isArray(row.frames) || !row.frames.length || typeof row.current !== 'boolean') throw Error('Snapshot scope');
    const key = `${row.kind}:${row.group}`;
    row.predictionDays = predictionLimit(row.predictionDays);
    if (limits.has(key) && limits.get(key)!==row.predictionDays) throw Error('Conflicting prediction retention');
    limits.set(key,row.predictionDays);
    if (row.current) active.set(key,active.has(key) ? null : row.session);
  }
  return { rows, seal, active, limits };
}

export function apply(db, output, now) {
  const { rows, seal, active, limits } = parseSnapshot(output, now);
  const { groups, report } = collect(rows);
  // Entire snapshot: rejected wheel events and pre-estimator wheel samples.
  // Forecast decisions instead cover four slots per group's newest block.
  // History exclusions are sample counts only for wheels reaching prediction.
  const excludedHistoryWheelSamples = {};
  const exclude = (reason,n) => { excludedHistoryWheelSamples[reason] = (excludedHistoryWheelSamples[reason] ?? 0) + n; };
  const diagnostics = {blocks:rows.length, wheelRejections:{}, wheelSamples:0, trainOnlyWheelSamples:0, excludedHistoryWheelSamples,
    shortAnchorPairs:{zeroLaps:0, oneLap:0, twoLaps:0}, skippedForecastWheels:{}};
  const {wheelRejections, shortAnchorPairs, skippedForecastWheels} = diagnostics;
  const skip = reason => { skippedForecastWheels[reason] = (skippedForecastWheels[reason] ?? 0) + 1; };
  for (const stats of Object.values(report)) {
    for (const [reason,n] of Object.entries(stats.rejected)) wheelRejections[reason] = (wheelRejections[reason] ?? 0) + n;
    for (const name of Object.keys(shortAnchorPairs)) shortAnchorPairs[name] += stats.shortAnchorPairs[name];
  }
  for (const [key,g] of groups) {
    g.predictionDays = limits.get(key);
    diagnostics.wheelSamples += g.samples.length;
    for (const sample of g.samples) if (sample.trainOnly) diagnostics.trainOnlyWheelSamples++;
    g.skipped.forEach(skip);
    g.targets = g.targets.filter(t=>{
      if (active.get(key)===t.session) return true;
      skip(active.get(key)===null ? 'ambiguous_current' : 'not_current');
      return false;
    });
  }
  // The host may lag the source. Never issue before the snapshot was sealed.
  // Expose aggregate evidence only. Historical replay estimates are not
  // ledger events: count actual inserts and newly scored pairs separately.
  const byKind = {};
  for (const [kind,stats] of Object.entries(report)) {
    byKind[kind] = stats.evidence.map((counts,w)=>({...counts,
      intervals:stats.wheels[w]?.intervals ?? 0,issued:0,scored:0}));
  }
  const record = (scope,wheel,event) => { byKind[scope.split(':')[0]][wheel][event]++; };
  return {...runSnapshot(db,groups,Math.max(now,seal.completeAt),skip,exclude,record),diagnostics,byKind};
}

export function openPrivate(dir, readOnly=false) {
  const base = resolve(dir);
  if (!readOnly && !existsSync(base)) mkdirSync(base,{mode:0o700});
  const file = join(base,'tyres.sqlite');
  if (realpathSync(base)!==base) throw Error('Indirect path');
  for (const path of [base,file]) {
    let st;
    try { st=lstatSync(path); } catch (e) { if (!readOnly && path===file && e.code==='ENOENT') continue; throw e; }
    if ((path===base ? !st.isDirectory() : !st.isFile() || st.nlink!==1) || st.uid!==process.getuid() || (st.mode & 0o077)!==0) throw Error('Private directory required');
  }
  if (readOnly) return new DatabaseSync(file,{readOnly:true});
  const db = new DatabaseSync(file);
  db.exec('PRAGMA secure_delete=ON; PRAGMA synchronous=FULL;');
  return db;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.umask(0o077);
  let db;
  try {
    const [, , mode,dir] = process.argv;
    if (!(mode==='--dry-run' && !dir || mode==='--once' && dir)) throw Error('Mode');
    const input=readFileSync(new URL('./source.sql',import.meta.url));
    const result=spawnSync('ssh',['-o','BatchMode=yes','3sm-docker',
      'docker exec -i supabase-db psql -XqAt -U postgres -d postgres -v ON_ERROR_STOP=1 -v tyre_worker=1'],
      {input,encoding:'utf8',timeout:25000,maxBuffer:64*1024*1024});
    if (result.error || result.status!==0) throw Error('Incomplete snapshot');
    db=mode==='--dry-run'?new DatabaseSync(':memory:'):openPrivate(dir);
    console.log(JSON.stringify({mode,...apply(db,result.stdout,Date.now())}));
  } catch {
    console.error('Tyre worker failed: check mode, private directory, source and clock. No telemetry logged.');process.exitCode=1;
  } finally { db?.close(); }
}
