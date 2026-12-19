import { predict, score } from './estimator.mjs';

const maxDays = 30;
const day = 86400000;
// Legacy snapshots predate the account-specific field.
export function predictionLimit(days = maxDays) {
  if (!Number.isSafeInteger(days) || days < 1) throw new TypeError('Invalid prediction retention');
  return Math.min(days,maxDays);
}
const epoch = n => Number.isSafeInteger(n) && n >= 0;
const key = (row, time = row.start) => `${row.session}:${row.wheel}:${time}`;

function indexGroup(scope, {samples, targets, predictionDays}) {
  if (typeof scope !== 'string' || !/^(race|practice|offline testing):[a-f0-9]{64}$/.test(scope) ||
      !Array.isArray(samples) || !Array.isArray(targets)) throw new TypeError('Invalid snapshot scope');
  for (const rows of [samples, targets]) {
    for (const row of rows) {
      if (typeof row?.session !== 'string' || !/^[a-f0-9]{64}$/.test(row.session) ||
          !Number.isInteger(row.wheel) || row.wheel < 0 || row.wheel > 3 || !epoch(row.start)) {
        throw new TypeError('Invalid snapshot identity');
      }
    }
  }

  // collect supplies only the newest block. Two open anchors on one wheel
  // are ambiguous, even if they claim different sessions or start times.
  const open = new Map(), starts = new Map(), ends = new Map();
  for (const target of targets) {
    open.set(target.wheel, open.has(target.wheel) ? null : target);
    starts.set(key(target), null);
  }
  for (const sample of samples) {
    const start = key(sample), end = key(sample, sample.end);
    starts.set(start, starts.has(start) ? null : sample);
    ends.set(end, ends.has(end) ? null : sample);
    const target = open.get(sample.wheel);
    if (target?.session === sample.session && (sample.start >= target.start || sample.end > target.start)) {
      open.set(sample.wheel, null);
    }
  }
  return {samples, open, starts, ends, retention:predictionLimit(predictionDays)*day};
}

function outcome(group, prediction, now) {
  const sample = group.starts.get(key(prediction));
  if (!sample || group.ends.get(key(sample, sample.end)) !== sample || sample.trainOnly ||
      !epoch(sample.availableAt) || sample.availableAt > now || sample.end <= prediction.issuedAt ||
      !epoch(sample.measuredAt ?? sample.end) || (sample.measuredAt ?? sample.end) <= prediction.issuedAt ||
      prediction.start > prediction.issuedAt) return null;
  try {
    return score(prediction, sample);
  } catch (error) {
    // score is the estimator's validity gate. Bad evidence revokes a score.
    if (error instanceof TypeError) return null;
    throw error;
  }
}

// Revalidate stored score pairs without reconciling, issuing or persisting anything.
export function* readForecasts(db, groups, sessions, now) {
  const indexed = new Map();
  for (const [scope, group] of groups) indexed.set(scope, indexGroup(scope, group));
  for (const row of db.prepare('SELECT * FROM forecasts WHERE issuedAt > ? AND issuedAt <= ?').iterate(now-maxDays*day,now)) {
    const group = indexed.get(row.scope);
    if (!group || row.issuedAt <= now-group.retention || !sessions.get(row.scope)?.has(row.session)) continue;
    const result = outcome(group,row,now);
    const scored = result && row.error === result.error && row.baselineError === Math.abs(result.actual-row.baseline);
    yield {scope:row.scope, pair:scored ? [row.error,row.baselineError] : null};
  }
}

/** Reconcile a complete authorised snapshot, never a delta. Only errors are
 * mutable; purged counts deleted forecasts, not withdrawn measurements. */
export function runSnapshot(db, groups, now, skip, exclude, record) {
  if (!(groups instanceof Map) || !epoch(now)) throw new TypeError('Invalid snapshot');
  const indexed = new Map();
  for (const [scope, group] of groups) indexed.set(scope, indexGroup(scope, group));
  const counts = {issued:0, scored:0, purged:0};
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS forecasts (
      scope TEXT NOT NULL, session TEXT NOT NULL, wheel INTEGER NOT NULL, start INTEGER NOT NULL,
      issuedAt INTEGER NOT NULL, forecast REAL NOT NULL, baseline REAL NOT NULL,
      error REAL, baselineError REAL, PRIMARY KEY(scope, session, wheel, start)
    ) STRICT`);
    const remove = db.prepare('DELETE FROM forecasts WHERE rowid = ?');
    const update = db.prepare('UPDATE forecasts SET error = ?, baselineError = ? WHERE rowid = ?');
    // Read before inserting: this snapshot can never score a new prediction.
    for (const row of db.prepare('SELECT rowid, * FROM forecasts').all()) {
      const group = indexed.get(row.scope);
      if (!group || row.issuedAt <= now - group.retention) {
        counts.purged += remove.run(row.rowid).changes;
        continue;
      }
      const result = outcome(group, row, now);
      const error = result?.error ?? null;
      const baselineError = result ? Math.abs(result.actual - row.baseline) : null;
      if (row.error !== error || row.baselineError !== baselineError) {
        update.run(error, baselineError, row.rowid);
        if (result) {
          counts.scored++;
          record?.(row.scope,row.wheel,'scored');
        }
      }
    }

    const issue = db.prepare(`INSERT INTO forecasts
      (scope, session, wheel, start, issuedAt, forecast, baseline) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(scope, session, wheel, start) DO NOTHING`);
    const fresh = time => epoch(time) && time >= now - 30000 && time <= now;
    for (const [scope, {samples, open}] of indexed) {
      for (const target of open.values()) {
        if (!target || !fresh(target.start) || !fresh(target.received)) {
          skip?.(target ? 'stale_or_future' : 'ambiguous_target');
          continue;
        }
        const {session, wheel, start, forecast, baseline} = predict(samples, target, skip, exclude);
        if (forecast === null || baseline === null) continue;
        const {changes} = issue.run(scope, session, wheel, start, now, forecast, baseline);
        counts.issued += changes;
        if (changes) record?.(scope,wheel,'issued');
        if (!changes) skip?.('already_issued');
      }
    }
    db.exec('COMMIT');
    return counts;
  } catch (error) {
    // Older Node 22 builds lack isTransaction; SQLite may also auto-rollback.
    if (db.isTransaction !== false) db.exec('ROLLBACK');
    throw error;
  }
}
