"""Atomic local reliability ledger. The caller owns scheduling and delivery."""

import json
import sqlite3
from datetime import datetime

DAY = 86400
FRESH = 15 * 60
SOURCES = ('lan', 'public', 'external')


def _time(at):
    value = datetime.fromisoformat(at.replace('Z', '+00:00'))
    if value.tzinfo is None:
        raise ValueError('UTC offset required')
    return value.timestamp()


def _outbox(db):
    # Never reuse a delivered id: a late acknowledgement must be harmless.
    db.execute('''CREATE TABLE IF NOT EXISTS outbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT, cause TEXT,
        recovery INTEGER, at TEXT, created REAL)''')


def pending(db: sqlite3.Connection) -> list[dict]:
    _outbox(db)
    rows = db.execute('SELECT id, source, cause, recovery, at FROM outbox ORDER BY id')
    return [dict(id=i, source=s, cause=c, recovery=bool(r), at=t) for i, s, c, r, t in rows]


def ack(db: sqlite3.Connection, id: int) -> None:
    with db:
        _outbox(db)
        db.execute('DELETE FROM outbox WHERE id=?', (id,))


def _init(db):
    _outbox(db)
    db.execute('''CREATE TABLE IF NOT EXISTS observations (
        at REAL, source TEXT, ok INTEGER, ms REAL, PRIMARY KEY(at,source)) WITHOUT ROWID''')
    db.execute('''CREATE TABLE IF NOT EXISTS streaks (
        source TEXT PRIMARY KEY, bad INTEGER, good INTEGER, first_bad TEXT)''')
    db.execute('''CREATE TABLE IF NOT EXISTS incidents (
        source TEXT, cause TEXT, start TEXT, end TEXT, opened REAL, closed REAL)''')
    db.execute('''CREATE UNIQUE INDEX IF NOT EXISTS active_incident
                  ON incidents(source) WHERE closed IS NULL''')
    db.execute('''CREATE TABLE IF NOT EXISTS feed (
        id INTEGER PRIMARY KEY, since REAL, last REAL, payload TEXT)''')


def _advance(db, source, cause, at, now):
    """One actual verdict. None means healthy; no observation means no call."""
    bad, good, first = db.execute(
        'SELECT bad,good,first_bad FROM streaks WHERE source=?', (source,)
    ).fetchone() or (0, 0, None)
    if cause is None:
        bad, good, first = 0, good + 1, None
    else:
        bad, good, first = bad + 1, 0, first or at
    db.execute('INSERT OR REPLACE INTO streaks VALUES (?,?,?,?)', (source, bad, good, first))
    if bad != 3 and good != 2:
        return
    active = db.execute('SELECT cause FROM incidents WHERE source=? AND closed IS NULL',
                        (source,)).fetchone()
    if bad == 3 and not active:
        db.execute('INSERT INTO incidents(source,cause,start,opened) VALUES (?,?,?,?)',
                   (source, cause, first, now))
    elif good == 2 and active:
        cause = active[0]
        db.execute('UPDATE incidents SET end=?,closed=? WHERE source=? AND closed IS NULL',
                   (at, now, source))
    else:
        return
    db.execute('INSERT INTO outbox(source,cause,recovery,at,created) VALUES (?,?,?,?,?)',
               (source, cause, good == 2, at, now))


def _check(db, source, check, at, now, observed):
    # Window by measurement time, transition by local detection time. A delayed
    # remote recovery must not close a stale incident before it started.
    inserted = db.execute('INSERT OR IGNORE INTO observations VALUES (?,?,?,?)',
                          (observed, source, check['ok'], check['ms']))
    if not inserted.rowcount:
        return
    cause = None if check['ok'] else (check['error'] or 'unknown')
    _advance(db, source, cause, at, now)


def _external(db, sample, now, new_tick):
    if not sample.get('externalEnabled'):
        if new_tick:
            db.execute('DELETE FROM feed')
            db.execute("DELETE FROM streaks WHERE source='external'")
        return None
    since, last, payload = db.execute('SELECT since,last,payload FROM feed').fetchone() or (
        now, None, None)
    remote = sample.get('externalAt')
    check = sample.get('external')
    if new_tick:
        for item in sample.get('externalHistory', [{'at':remote,'check':check}]):
            remote, check = item['at'], item['check']
            if not remote or check is None:
                continue
            stamp = _time(remote)
            if stamp <= now and (last is None or stamp > last):
                last = stamp
                if now - stamp <= 31 * DAY:
                    _check(db, 'external', check, sample['at'], now, stamp)
                if now - stamp <= FRESH:
                    payload = json.dumps(check)
        if now - (since if last is None else last) > FRESH:
            # Missing telemetry is a feed incident, never an availability sample.
            _advance(db, 'external', 'stale', sample['at'], now)
            payload = None
        db.execute('INSERT OR REPLACE INTO feed VALUES (1,?,?,?)', (since, last, payload))
    return json.loads(payload) if payload else None


def _windows(db, now):
    windows = []
    for days in (1, 7, 30):
        values = {s: [] for s in SOURCES}
        successes = dict.fromkeys(SOURCES, 0)
        counts = dict.fromkeys(SOURCES, 0)
        for source, ok, ms in db.execute('SELECT source,ok,ms FROM observations WHERE at>?',
                                         (now - days * DAY,)):
            counts[source] += 1
            successes[source] += ok
            if ms is not None:
                values[source].append(ms)
        for source, timings in values.items():
            if not counts[source]:
                continue
            timings.sort()
            # Nearest rank over measured latencies only, including measured errors.
            p95 = timings[(95 * len(timings) - 1) // 100] if timings else None
            windows.append(dict(days=days, source=source, samples=counts[source],
                                ok=successes[source], p95Ms=p95))
    return windows


def tick(db: sqlite3.Connection, sample: dict) -> dict:
    at = sample['at']
    now = _time(at)
    with db:
        if not db.in_transaction:
            db.execute('BEGIN IMMEDIATE')
        _init(db)
        previous = db.execute('SELECT MAX(at) FROM observations').fetchone()[0]
        if previous is not None and now < previous:
            raise ValueError('out-of-order local sample')
        new_tick = previous != now
        if new_tick:
            cutoff = now - 31 * DAY
            db.execute('DELETE FROM observations WHERE at<?', (cutoff,))
            db.execute('DELETE FROM incidents WHERE closed<?', (cutoff,))
            db.execute('DELETE FROM outbox WHERE created<?', (cutoff,))
            for source in ('lan', 'public'):
                _check(db, source, sample[source], at, now, now)
            for source in ('tunnel', 'replica'):
                count = sample.get(source)
                if source == 'replica' and not sample.get('replicaEnabled', count is not None):
                    db.execute("DELETE FROM streaks WHERE source='replica'")
                    continue
                cause = 'unknown' if count is None else ('down' if count <= 0 else None)
                _advance(db, source, cause, at, now)
        external = _external(db, sample, now, new_tick)
        rows = db.execute('''SELECT start,end,source,cause FROM incidents
                             ORDER BY closed IS NULL DESC, opened DESC, source LIMIT 20''')
        incidents = [dict(start=a, end=b, source=s, cause=c) for a, b, s, c in rows]
        return dict(at=at, lan=sample['lan'], public=sample['public'], tunnel=sample['tunnel'],
                    external=external, replica=sample.get('replica'), windows=_windows(db, now),
                    incidents=incidents, simhub=sample.get('simhub', []),
                    simhubSince=sample.get('simhubSince'))
