// Operator only. Never expose the private stream or the ledger to dashboard clients.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { openPrivate, parseSnapshot } from './worker.mjs';
import { collect } from './replay.mjs';
import { readForecasts } from './ledger.mjs';

const reasons = new Set(['invalid_frame','discontinuity','missing_entry','missing_exit','missing_data',
  'counter_conflict','fuel_increase','wear_increase','stale_wear','unknown_pit','unproven_change',
  'too_short','implausible_rate','lap_coverage','timing']);
function check(ok) {
  if (!ok) throw Error('Invalid dashboard snapshot');
}
const count = n => Number.isInteger(n) && n >= 0 && n <= 2147483647;
const rate = n => Number.isFinite(n) && n >= 0 && n <= 5;

export function buildReport(db, output, now=Date.now(), publishing=false) {
  const { rows, seal } = parseSnapshot(output,now);
  const generation = rows.length ? rows[0].generation : null;
  if (publishing && rows.length) check(typeof generation === 'string' && /^(0|[1-9][0-9]{0,18})$/.test(generation)
    && rows.every(row=>row.generation === generation));
  const retention = new Map();
  // Use the beginning of the read transaction so a concurrent revocation cannot
  // be hidden by stamping the report with a later publication time.
  const { startedAt, completeAt } = seal;
  check(Number.isSafeInteger(startedAt) && startedAt > 0 && startedAt <= completeAt && completeAt-startedAt < 900000);
  const buckets = new Map(), scopes = new Map(), sessions = new Map(), groups = new Map();
  for (const block of rows) {
    const { trackId, kind, group, session } = block;
    check(typeof block.car === 'string' && count(trackId) && trackId > 0);
    const car = block.car.trim();
    check(/^[A-Za-z0-9_ .-]{1,80}$/.test(car) && ['race','practice','offline testing'].includes(kind));
    const key = JSON.stringify([car,trackId,kind]);
    if (!buckets.has(key)) {
      check(buckets.size < 1000);
      buckets.set(key,{car,trackId,kind,blocks:[],issued:0,scored:0,sum:0,baselineSum:0});
    }
    const bucket = buckets.get(key), scope = `${kind}:${group}`;
    const days = block.predictionDays;
    check(Number.isInteger(days) && days > 0 && days <= 30 && (!retention.has(scope) || retention.get(scope) === days));
    retention.set(scope,days);
    check(!scopes.has(scope) || scopes.get(scope) === bucket);
    scopes.set(scope,bucket);
    if (!sessions.has(scope)) sessions.set(scope,new Set());
    sessions.get(scope).add(session);
    bucket.blocks.push(block);
  }
  // collect retains independent private model groups; ignore replay estimates.
  for (const bucket of buckets.values()) {
    const result = collect(bucket.blocks);
    bucket.stats = result.report[bucket.kind];
    bucket.wheelSamples = 0;
    for (const [scope,group] of result.groups) {
      groups.set(scope,{...group,predictionDays:retention.get(scope)});
      bucket.wheelSamples += group.samples.length;
    }
  }
  for (const {scope,pair} of readForecasts(db,groups,sessions,startedAt)) {
    const bucket = scopes.get(scope);
    bucket.issued++;
    if (!pair) continue;
    check(pair.every(rate));
    bucket.scored++;
    bucket.sum += pair[0];
    bucket.baselineSum += pair[1];
  }
  const aggregates = [];
  for (const {car,trackId,kind,stats,wheelSamples,issued,scored,sum,baselineSum} of buckets.values()) {
    const {blocks,cleanLaps} = stats, rejected = {};
    check([blocks,cleanLaps,wheelSamples,issued,scored].every(count));
    for (const [reason,n] of Object.entries(stats.rejected)) {
      const code = reason === 'invalid_availability' ? 'timing' : reason;
      check(reasons.has(code) && count(n));
      rejected[code] = (rejected[code] ?? 0) + n;
      check(count(rejected[code]));
    }
    aggregates.push({car,trackId,kind,blocks,cleanLaps,wheelSamples,rejected,issued,scored,
      mae:scored ? sum/scored : null, baselineMae:scored ? baselineSum/scored : null});
  }
  return {generatedAt:new Date(startedAt).toISOString(), rows:aggregates,...(publishing ? {generation} : {})};
}

function psql(input,source) {
  const command = 'docker exec -i supabase-db psql -XqAt -U postgres -d postgres -v ON_ERROR_STOP=1';
  const result = spawnSync('ssh',['-o','BatchMode=yes','3sm-docker',command+(source?' -v tyre_worker=1':'')],
    {input,encoding:'utf8',timeout:25000,maxBuffer:64*1024*1024});
  check(!result.error && result.status===0);
  return result.stdout;
}

export function runReporter(db,mode,transport=psql,clock=Date.now) {
  check(mode==='--dry-run' || mode==='--publish');
  let sql = readFileSync(new URL('./source.sql',import.meta.url),'utf8');
  if (mode==='--publish') {
    // Same MVCC statement as the source permissions, never a later seal query.
    const marker = "SELECT json_build_object('group',encode(";
    check(sql.split(marker).length===2);
    sql = sql.replace(marker,"SELECT json_build_object('generation',(SELECT generation::text FROM pitwall_learning.intelligence_v1 WHERE singleton),'group',encode(");
  }
  const output = transport(sql,true);
  const report = buildReport(db,output,clock(),mode==='--publish');
  if (mode==='--publish') {
    // Only hex reaches the psql meta-command. No data on the command line.
    const hex = Buffer.from(JSON.stringify(report)).toString('hex');
    transport(`\\set payload ${hex}
SET statement_timeout = '15s';
PREPARE publish_dashboard(jsonb) AS SELECT pitwall_learning.replace_intelligence_v1($1);
EXECUTE publish_dashboard(convert_from(decode(:'payload','hex'),'UTF8')::jsonb);
`,false);
  }
  return {generatedAt:report.generatedAt,rows:report.rows};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [mode,dir] = process.argv.slice(2);
    check(process.argv.length===4 && dir && (mode==='--dry-run' || mode==='--publish'));
    const db = openPrivate(dir,true);
    try { console.log(JSON.stringify(runReporter(db,mode))); }
    finally { db.close(); }
  } catch {
    console.error('Tyre report failed: check mode, private ledger, source and clock.');
    process.exitCode = 1;
  }
}
