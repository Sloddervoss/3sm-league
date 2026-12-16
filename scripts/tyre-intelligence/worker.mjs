// Local operator only. A complete snapshot or no changes, never consume piped partial input.
import { spawnSync } from 'node:child_process';
import { readFileSync, mkdirSync, lstatSync, realpathSync, existsSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { collect } from './replay.mjs';
import { runSnapshot } from './ledger.mjs';

const digest = /^[0-9a-f]{64}$/;
export function apply(db, output, now) {
  const rows = output.trim().split('\n').map(line=>JSON.parse(line));
  const seal = rows.pop();
  if (!Number.isSafeInteger(seal?.completeAt) || !Number.isSafeInteger(now) || Math.abs(now-seal.completeAt)>5000) throw Error('Snapshot clock');
  const active = new Map();
  for (const row of rows) {
    if (!digest.test(row.group) || !digest.test(row.session) || !Array.isArray(row.frames) || !row.frames.length || typeof row.current !== 'boolean') throw Error('Snapshot scope');
    const key = `${row.kind}:${row.group}`;
    if (row.current) active.set(key,active.has(key) ? null : row.session);
  }
  const { groups } = collect(rows);
  for (const [key,g] of groups) g.targets = g.targets.filter(t=>active.get(key)===t.session);
  // The host may lag the source. Never issue before the snapshot was sealed.
  return runSnapshot(db,groups,Math.max(now,seal.completeAt));
}

function openPrivate(dir) {
  const base = resolve(dir);
  if (!existsSync(base)) mkdirSync(base,{mode:0o700});
  const file = join(base,'tyres.sqlite');
  if (realpathSync(base)!==base) throw Error('Indirect path');
  for (const path of [base,file]) {
    let st;
    try { st=lstatSync(path); } catch (e) { if (path===file && e.code==='ENOENT') continue; throw e; }
    if ((path===base ? !st.isDirectory() : !st.isFile() || st.nlink!==1) || st.uid!==process.getuid() || (st.mode & 0o077)!==0) throw Error('Private directory required');
  }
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
