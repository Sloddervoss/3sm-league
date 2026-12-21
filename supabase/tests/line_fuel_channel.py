"""PGBIN=/absolute/postgres/bin python3 -B supabase/tests/line_fuel_channel.py"""
import json
import os
from pathlib import Path
import subprocess as sp
import tempfile
from line_stale import once, pg, query

VERSION = '20261221121857'
GROUP = dict(sampleCount=2250, maxGapSeconds=0.04, validDurationSeconds=89.96)
TEMP = 'coverage_missing:temperature'
LOAD = 'coverage_missing:load'


def variant(*missing, **fuel):
    groups = {k: GROUP for k in ('temperature', 'load') if k not in missing}
    groups['fuel'] = GROUP | fuel
    return dict(complete=not missing, coverage=groups,
                invalid_reasons=['coverage_missing:' + k for k in missing])


def trial(name, middle, expected, outside=None):
    print('trial', name, flush=True)
    db = 'lineshadow_fuel'
    pg.call(pg.BIN/'createdb', '-T', pg.DB, db)
    os.environ['PGDATABASE'] = db
    query((pg.TESTS/'pitwall-learning-line-shadow.sql').read_text())
    # The latest matching frame delivers three contiguous laps together.
    values = [outside, middle, outside]
    query('begin; ' + ''.join(
        f"select fixture_line(1,1,{n},date_trunc('milliseconds',now())-interval '{(3-n)*90} seconds',"
        f"90,'{json.dumps(v or {})}'::jsonb);" for n, v in enumerate(values, 1)) + ' commit;')
    once()
    once()
    result = json.loads(query("""select json_agg(json_build_array(c.lap,s.lap,
        s.fact->'startMl',s.fact->'endMl',s.pace->'seconds',s.frozen#>'{features,baseline}',
        s.frozen#>'{features,forecast,baselineSamples}') order by l.lap_number)
        from simhub_lap_summaries l join pitwall_learning.source_revisions r on r.source_uid=l.summary_uid
        left join pitwall_learning.line_current c on c.revision=r.id
        left join pitwall_learning.line_shadow s on s.revision=r.id and s.sealed_at is not null"""))
    print(result, flush=True)
    assert len(result) == 3
    assert result[1][:2] == {'layout': [2, None], 'refuel': [None, None]}.get(name, [2, 2])
    assert result[1][2:4] == ([54000, 51000] if expected else [None, None])
    assert result[2][4] == (None if name in ('layout', 'refuel') else 90)
    assert result[2][5:] == ([3, [3, 3, 3]] if expected else [None, None])
    assert query('''select not advice_enabled and not exists(select from pitwall_learning.models)
        and not exists(select from pitwall_learning.deployments)
        and not exists(select from pitwall_learning.fuel_visibility where qualified_data is not null)
        from pitwall_learning.runtime_settings where id=1''') == 't'
    os.environ['PGDATABASE'] = pg.DB
    pg.call(pg.BIN/'dropdb', db)


def snapshot():
    for role in ('anon', 'authenticated', 'service_role', 'pitwall_learning_worker'):
        assert query(f"select has_table_privilege('{role}','pitwall_learning.line_current','SELECT')") == 'f'
    return query("""select oid,relowner,relacl,reloptions,pg_get_viewdef(oid)
        from pg_class where oid='pitwall_learning.line_current'::regclass""")


def exercise():
    before = snapshot()
    temp = variant('temperature')
    trial('before', temp, False, temp)
    pg.sql(pg.migration(VERSION))
    after = snapshot()
    assert after != before and after.split('|', 4)[:4] == before.split('|', 4)[:4]
    pg.call(pg.BIN/'createdb', '-T', pg.DB, 'lineshadow_time')
    pg.call(pg.BIN/'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', '-d', 'lineshadow_time',
            '-f', pg.TESTS/'pitwall-learning-line-shadow.sql', '-f', pg.TESTS/'pitwall-learning-line-shadow-time.sql')
    pg.call(pg.BIN/'dropdb', 'lineshadow_time')
    trial('clean', variant(), True)
    for v in (temp, variant('load'), variant('load', 'temperature'), variant('temperature', 'load')):
        trial(str(v['invalid_reasons']), v, True, v)
    for missing in ((), ('temperature',)):
        label = 'partial' if missing else 'complete'
        # 2250 total ticks; equality is legal, one extra fuel tick is not.
        trial(label + ' equal count', variant(*missing), True)
        trial(label + ' excess count', variant(*missing, sampleCount=2251), False)
        boundary = dict(maxGapSeconds=1, validDurationSeconds=88.2)
        trial(label + ' 98% and 1s gap', variant(*missing, sampleCount=2206, **boundary), True)
        trial(label + ' nine intervals', variant(*missing, sampleCount=10, **boundary), False)
        # 2222 x 40.4999 ms rounds UP to 89.991 s while the gap rounds DOWN.
        trial(label + ' rounded sum', variant(*missing, sampleCount=2223, validDurationSeconds=89.991), True)
        # 2221 x 40.4998 ms rounds to 89.950 s with a reported 40 ms maximum.
        # Even allowing both roundings, 89.951 s would require reaching the excluded midpoint.
        for duration, ok in ((89.950, True), (89.951, False)):
            trial(f'{label} rounding {duration}', variant(*missing, sampleCount=2222,
                  validDurationSeconds=duration), ok)
        # Keep the lap-duration ceiling independent of the interval capacity test.
        trial(label + ' duration ceiling', variant(*missing, maxGapSeconds=0.05, validDurationSeconds=91), True)
        for change in (dict(maxGapSeconds=1.001), dict(validDurationSeconds=88.199),
                       dict(maxGapSeconds=0.05, validDurationSeconds=91.001)):
            trial(f'{label} {change}', variant(*missing, **change), False)
    trial('few', variant('temperature', sampleCount=9), False)
    trial('missing reason', dict(complete=False, coverage=temp['coverage']), False)
    trial('false claim', variant() | dict(complete=False, invalid_reasons=[TEMP]), False)
    trial('complete with reason', variant() | dict(invalid_reasons=[TEMP]), False)
    trial('absent fuel', temp | dict(coverage={'load': GROUP}), False)
    for reasons in ([], [TEMP, TEMP], [LOAD], [TEMP, LOAD], [TEMP, 'coverage_gap:fuel'],
                    [TEMP, 'coverage_duration:load'], [TEMP, 'coverage_samples:temperature']):
        trial(str(reasons), temp | dict(invalid_reasons=reasons), False)
    trial('undeclared missing', variant('temperature', 'load') | dict(invalid_reasons=[TEMP]), False)
    trial('undeclared load gap', temp | dict(coverage={'load': GROUP | dict(maxGapSeconds=4), 'fuel': GROUP}), False)
    trial('unknown', temp | dict(refuel=None), False)
    trial('absent anchors', temp | dict(noAnchors=True), False)
    trial('refuel', temp | dict(refuel=True), False)
    trial('layout', temp | dict(layout='other'), False)
    rollback, = Path('supabase/rollbacks').glob(VERSION + '_*.sql')
    pg.sql(rollback.read_text())
    assert snapshot() == before
    trial('restored', temp, False, temp)
    pg.sql(pg.migration(VERSION))
    assert snapshot() == after
    print('PASS line fuel: rollback, reapply, private ACL and worker')


def main(tmp):
    os.chdir(pg.ROOT)
    for key in list(os.environ):
        if key.startswith(('PG', 'SUPABASE_', 'SIMHUB_')):
            del os.environ[key]
    os.environ.update(PGHOST=str(tmp), PGUSER='postgres', PGDATABASE=pg.DB,
                      PSQL_BIN=str(pg.BIN/'psql'), DENO_NO_UPDATE_CHECK='1')
    data = tmp/'data'
    pg.call(pg.BIN/'initdb', '-U', 'postgres', '-D', data, '--no-locale', '-E', 'UTF8',
            '-A', 'trust', '--wal-segsize=1', stdout=sp.DEVNULL)
    ctl = [pg.BIN/'pg_ctl', '-D', data, '-w']
    pg.call(*ctl, '-l', tmp/'postgres.log', '-o',
            f"-h '' -k {tmp} -F -c min_wal_size=2MB -c max_wal_size=16MB", 'start')
    try:
        pg.setup(data)
        exercise()
    finally:
        pg.call(*ctl, '-m', 'fast', 'stop')


if __name__ == '__main__':
    pg.offline()
    with tempfile.TemporaryDirectory(prefix='fuel-') as folder:
        main(Path(folder).resolve())
