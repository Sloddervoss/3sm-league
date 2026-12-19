"""PGBIN=/absolute/postgres/bin python3 -B supabase/tests/line_stale.py"""
import json
import os
from pathlib import Path
import subprocess as sp
import tempfile
from linechain import run as pg


def query(sql):
    return pg.call(pg.BIN/'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', input=sql,
                   stdout=sp.PIPE).stdout.strip()


def once(retries=0):
    out = pg.call('deno', 'run', '--cached-only', '--deny-net', '--no-lock',
                  '--unstable-sloppy-imports', '--allow-env=PGUSER,PGHOST,PGDATABASE,PSQL_BIN',
                  '--allow-run=' + str(pg.BIN/'psql'), 'workers/pitwall-learning/main.ts', '--once',
                  env=dict(os.environ, PGUSER='pitwall_learning_worker'), stdout=sp.PIPE)
    print(out.stdout.strip(), flush=True)
    assert json.loads(out.stdout)['retries'] == retries


def exercise():
    # Positive control: the same three aligned laps normally issue features.
    for stale in (False, True):
        name = 'lineshadow_three_' + str(int(stale))
        pg.call(pg.BIN/'createdb', '-T', pg.DB, name)
        os.environ['PGDATABASE'] = name
        query((pg.TESTS/'pitwall-learning-line-shadow.sql').read_text())
        end = query("select date_trunc('milliseconds',now()-interval '12 seconds')")
        for lap in (1, 2, 3):
            query(f"select fixture_line(1,1,{lap},'{end}'::timestamptz-interval '{(3-lap)*2} seconds')")
            if not stale or lap < 3:
                query('update simhub_telemetry_latest set received_at=captured_at')
            once()
            once(int(stale and lap == 3))
        if stale:
            query("update simhub_telemetry_latest set received_at=now(),captured_at=now(),sequence=sequence+1; "
                  "update pitwall_learning.jobs set next_attempt_at=now() where status='pending'")
            once()
        result = query("select frozen is null,pace is null from pitwall_learning.line_shadow where lap=3 and confirmed_at is not null")
        print('third lap stale:', stale, 'no forecast or pace:', result, flush=True)
        assert result == ('t|t' if stale else 'f|f')

    for case in ('recover', 'exhaust', 'withdraw', 'revoke', 'changed', 'gap', 'denied', 'wrong', 'future',
                 'expire', 'replay', 'intent', 'transport', 'worker_age', 'late', 'differentid'):
        print(case, flush=True)
        name = 'lineshadow_' + case
        pg.call(pg.BIN/'createdb', '-T', pg.DB, name)
        os.environ['PGDATABASE'] = name
        query((pg.TESTS/'pitwall-learning-line-shadow.sql').read_text())
        assert query("""select not exists(select from unnest(array['anon','authenticated','service_role','pitwall_learning_worker']) r
            where has_table_privilege(r,'pitwall_learning.line_wait','select') or
            has_function_privilege(r,'pitwall_learning.line_match(pitwall_learning.line_shadow)','execute'))""") == 't'
        delay = 35 if case in ('withdraw', 'worker_age') else 12
        query(f"select fixture_line(1,1,1,date_trunc('milliseconds',now()-interval '{delay} seconds'))")
        frame = 'update simhub_telemetry_latest set '
        driver = "v3_normalized=jsonb_set(v3_normalized,'{identity,currentDriverId}','\"other\"')"
        if case in ('withdraw', 'worker_age'):
            query(frame + 'received_at=captured_at')
        if case == 'denied':
            query(frame + "v3_normalized=v3_normalized-'observationPolicyRequested'")
        if case == 'wrong':
            query(frame + driver)
        if case == 'future':
            query(frame + "captured_at=received_at+interval '2 seconds'")
        once()
        assert query('select count(*) from pitwall_learning.line_current') == '1'
        state = "select status,attempts from pitwall_learning.jobs where kind='source_validate'"
        empty = 'select count(*) from pitwall_learning.line_shadow'
        if case in ('denied', 'wrong', 'future'):
            once()
            assert query(state) == 'done|1' and query(empty) == '0'
            continue
        once(1)
        assert query(state) == 'pending|1' and query(empty) == '0'
        assert query("select next_attempt_at-updated_at=interval '5 seconds' from pitwall_learning.jobs where status='pending'") == 't'
        due = "update pitwall_learning.jobs set next_attempt_at=now() where status='pending'"
        if case == 'exhaust':
            query(due)
            once(1)
            assert query(state) == 'pending|2'
            query(due)
            once()
            assert query(state) == 'done|3'
        if case == 'withdraw':
            query('update pitwall_learning.account_policy set personal_fit_enabled=false; update pitwall_learning.account_policy set personal_fit_enabled=true')
        if case == 'revoke':
            query("update simhub_devices set revoked_at=now(),device_status='revoked'; update simhub_devices set revoked_at=null,device_status='active_unbound'")
        query(frame + 'received_at=now(),captured_at=now(),sequence=sequence+1')
        if case == 'changed':
            query(frame + driver)
        if case == 'differentid':
            query("update simhub_devices set connector_id='other'; " + frame + "connector_id='other'")
        if case == 'gap':
            query(frame + 'sequence=sequence+1')
        if case == 'expire':
            query('update pitwall_learning.line_wait set expires=now()')
        if case == 'replay':
            query(frame + 'sequence=sequence-1')
        if case == 'intent':
            query(frame + "v3_normalized=jsonb_set(v3_normalized,'{observationPolicyRequested}','false')")
        if case == 'transport':
            query(frame + "session_id='new',v3_normalized=jsonb_set(v3_normalized,'{transportSessionId}','\"new\"')")
        if case == 'late':
            query(frame + "v3_normalized=jsonb_set(v3_normalized,'{timing,completedLaps}','2')")
        if case == 'recover':
            query("select pg_sleep(greatest(0,extract(epoch from next_attempt_at-now()))) from pitwall_learning.jobs where status='pending'")
        else:
            query(due)
        once()
        if case != 'exhaust':
            assert query(state) == 'done|2'
        assert query('select count(*) from pitwall_learning.line_wait') == '0'
        if case in ('recover', 'worker_age'):
            assert query('select count(*) from pitwall_learning.line_shadow where sealed_at is not null and confirmed_at is not null and frozen is null and pace is null') == '1'
        else:
            assert query(empty) == '0'
        query(Path('supabase/rollbacks/20261219190500_line_shadow.sql').read_text())
        assert query("select to_regclass('pitwall_learning.jobs') is not null and to_regclass('pitwall_learning.line_shadow') is null and to_regclass('pitwall_learning.line_wait') is null") == 't'
    print('PASS stale line jobs')


def main(tmp):
    os.chdir(pg.ROOT)
    for key in list(os.environ):
        if key.startswith(('PG', 'SUPABASE_', 'SIMHUB_')):
            del os.environ[key]
    os.environ.update(PGHOST=str(tmp), PGUSER='postgres', PGDATABASE=pg.DB,
                      PSQL_BIN=str(pg.BIN/'psql'), DENO_NO_UPDATE_CHECK='1')
    data = tmp/'data'
    pg.call(pg.BIN/'initdb', '-U', 'postgres', '-D', data, '--no-locale', '-E', 'UTF8', '-A', 'trust', stdout=sp.DEVNULL)
    ctl = [pg.BIN/'pg_ctl', '-D', data, '-w']
    pg.call(*ctl, '-l', tmp/'postgres.log', '-o', f"-h '' -k {tmp} -F", 'start')
    try:
        pg.setup(data)
        exercise()
    finally:
        pg.call(*ctl, '-m', 'fast', 'stop')


if __name__ == '__main__':
    pg.offline()
    with tempfile.TemporaryDirectory(prefix='stale-') as folder:
        main(Path(folder).resolve())
