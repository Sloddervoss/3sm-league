"""Synthetic only. Reuse the repository's isolated PostgreSQL + Deno harness."""
import json
from functools import partial
from pathlib import Path
import subprocess as sp
import sys
import tempfile

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[1] / 'supabase/tests'))
import line_stale as lab
from line_stale import once, pg, query


def report(state, *cells):
    out = json.loads(query((HERE / 'coverage.sql').read_text()))
    print(out, flush=True)
    assert out == {'state': state, 'cells': sorted(cells)}


def batch(race, lap, variant='{}', owners='1,5'):
    query(f"""select fixture_line(i,{race},{lap},date_trunc('milliseconds',now()),90,'{variant}')
              from generate_series({owners}) i""")
    once()
    once()


def series(target, variants):
    start = query("select date_trunc('milliseconds',clock_timestamp())")
    for n in range(1, target + 1):
        goal = f"'{start}'::timestamptz+interval '{9*(n-1)} seconds'"
        query(f"select pg_sleep(greatest(0,extract(epoch from ({goal}-clock_timestamp()))))")
        variant = json.dumps(variants.get(n, {}))
        query(f"select fixture_line(i,7,{n},{goal},9,'{variant}') from generate_series(1,5) i")
        once()
        once()
        yield n


def shadow_probe(cells, mixed):
    # Real worker up to no-fit. Never relax training thresholds. Only the
    # subsequent storage-reader probe seeds issue/score fields synthetically.
    issue = 4 if mixed else 3
    target = issue + 2
    for n in series(target, {}):
        if mixed and n == 4:
            assert query("""select h.lap,h.frozen->>'reason',count(distinct h.owner_id)
              from pitwall_learning.line_shadow h join pitwall_learning.line_shadow p
              using(context_key,session_key) where p.observed='sim-uid7-s1' and p.lap=1
              and not (p.fact ?| array['startMl','endMl']) and p.revision=any(h.pins)
              and h.pace->'revisions' ? p.revision::text and h.confirmed_at is not null
              group by 1,2 order by 1""") == '3|inputs-unavailable|5\n4|no-fit|5'
            cells = [c for c in cells if c[1] != 'fuel_missing'] + [['line_race', 'fuel_missing', 'none', 10]]
            report('observed', *cells[1:], ['line_race', 'usable', 'inputs_unavailable', 15],
                   ['line_race', 'usable', 'no_fit', 5])
    more = [*cells[1:], ['line_race', 'usable', 'inputs_unavailable', 15]]
    report('observed', *more, ['line_race', 'usable', 'no_fit', 15])
    seed_score(issue, target)
    check_score(cells, mixed, issue, target, more)


def seed_score(issue, target):
    print('Synthetic storage-only score probe: no actual fit or issue')
    pg.sql(f"""
      UPDATE pitwall_learning.line_shadow SET frozen=(frozen-'reason')||'{{"status":"issued","prediction":3}}'
      WHERE observed='sim-uid7-s1' AND lap={issue};
      UPDATE pitwall_learning.line_shadow t SET
        attempt=jsonb_build_object('id',h.revision,'revision',t.revision,'targetLap',{target},
                                   'status','paired','baseline',3,'actual',3,'prediction',3),
        score_pins=h.pins||ARRAY[h.revision,m.revision,t.revision]
      FROM pitwall_learning.line_shadow h JOIN pitwall_learning.line_shadow m
        ON m.context_key=h.context_key AND m.session_key=h.session_key AND m.lap=h.lap+1
      WHERE t.context_key=h.context_key AND t.session_key=h.session_key AND t.lap={target}
        AND h.observed='sim-uid7-s1' AND h.lap={issue};
    """)


def check_score(cells, mixed, issue, target, more):
    more.append(['line_race', 'usable', 'no_fit', 10])
    assert query(f"""select count(*) from pitwall_learning.line_shadow h
      join pitwall_learning.line_shadow m using(context_key,session_key)
      join pitwall_learning.line_shadow t using(context_key,session_key)
      where h.lap={issue} and m.lap=h.lap+1 and t.lap={target} and pitwall_learning.line_timely(h,m,t)""") == '5'
    report('observed', *more, ['line_race', 'usable', 'issued_paired', 5])
    pg.sql(f"update pitwall_learning.line_shadow set attempt=attempt||jsonb_build_object('actual',9) where lap={target}")
    report('observed', *more, ['line_race', 'usable', 'issued_unpaired', 5])
    if mixed:
        # Move the permission floor past only the pace pin in this series.
        pg.sql("""insert into pitwall_learning.line_cutoff(device,since_at)
                  select device,started from pitwall_learning.line_shadow
                  where observed='sim-uid7-s1' and lap=1""")
        report('observed', ['line_race', 'usable', 'inputs_unavailable', 5],
               ['line_race', 'usable', 'none', 20])
        return
    # Competing hashes invalidate inputs immediately, before maintenance.
    pg.sql("""INSERT INTO pitwall_learning.source_revisions(source_kind,device_id,source_uid,record_revision,
      content_hash,source_received_at,owner_user_id,owner_basis,account_policy_version,payload,quality_reasons)
      SELECT source_kind,device_id,source_uid,record_revision,repeat('b',32),source_received_at,owner_user_id,
        owner_basis,account_policy_version,payload,quality_reasons FROM pitwall_learning.source_revisions
      WHERE payload->>'observed_session_id'='sim-uid7-s1' AND payload->>'lap_number'='1';""")
    # Lap 2 has no feature window and pins only itself; 3..5 lose lap 1.
    report('observed', *cells[1:], ['line_race', 'usable', 'inputs_unavailable', 10],
           ['line_race', 'usable', 'none', 15])


def upgrade_probe():
    coverage = {key: {'sampleCount': 10 if key == 'fuel' else 225,
                      'maxGapSeconds': 0.04, 'validDurationSeconds': 8.96}
                for key in ('temperature', 'load', 'fuel')}
    missing = ['line_race', 'fuel_missing', 'none', 5]
    for n in series(6, {2: {'coverage': coverage}}):
        if n == 4:
            report('observed', missing, ['line_race', 'usable', 'inputs_unavailable', 10],
                   ['line_race', 'usable', 'no_fit', 5])
    report('observed', missing, ['line_race', 'usable', 'inputs_unavailable', 10],
           ['line_race', 'usable', 'no_fit', 15])
    pg.sql(pg.migration(20261221121857))
    # Lap 2 still supports pace but no longer supports fuel. Lap 3 has no
    # feature window; all three later decisions depended on lap 2 for fuel.
    assert query("""select count(distinct h.owner_id) from pitwall_learning.line_shadow h
      join pitwall_learning.line_shadow p on p.revision=any(h.pins)
      join pitwall_learning.line_current c on c.revision=p.revision
      where h.lap=4 and p.lap=2 and p.fact ? 'startMl' and not (c.base ? 'startMl')
        and h.pace->'revisions' ? p.revision::text
        and h.frozen#>'{features,revisions}' ? p.revision::text""") == '5'
    kept = [missing, ['line_race', 'fuel_channel_rejected', 'none', 5],
            ['line_race', 'usable', 'inputs_unavailable', 5]]
    lost = ['line_race', 'usable', 'none', 15]
    report('observed', *kept, lost)
    seed_score(4, 6)
    report('observed', *kept, lost)
    # Storage-only: move the rejected revision from features to the model,
    # then replace it with a current fuel fact. General pace pins never change.
    pg.sql("""update pitwall_learning.line_shadow set frozen=
      jsonb_set(frozen,'{features,revisions}',(frozen#>'{features,revisions}')-0)
      || jsonb_build_object('model',jsonb_build_object('revisions',
         jsonb_build_array(frozen#>'{features,revisions,0}'))) where lap=4""")
    report('observed', *kept, lost)
    pg.sql("""update pitwall_learning.line_shadow set frozen=jsonb_set(frozen,
      '{model,revisions,0}',frozen#>'{features,revisions,0}') where lap=4""")
    report('observed', *kept, ['line_race', 'usable', 'none', 10],
           ['line_race', 'usable', 'issued_paired', 5])
    print('PASS fuel pin migration')


def exercise(mixed, upgrade=False):
    if not upgrade:
        pg.sql(pg.migration(20261221121857))
    # Use the standard duplicate-delivery fixture with five independent owners,
    # a real v2-only route and separate incomplete and practice controls.
    seed = (pg.TESTS / 'pitwall-learning-line-shadow.sql').read_text()
    seed = seed[seed.index('CREATE OR REPLACE FUNCTION public.fixture_line'):]
    fuel = 'race<>4 AND NOT (race=7 AND n=1)' if mixed else 'race<>4'
    seed = seed.replace('fuel boolean:=i=1', 'fuel boolean:=' + fuel)
    seed = seed.replace('WHEN i=3', 'WHEN race=6')
    seed = seed.replace(" row_data:=jsonb_set(row_data,'{observation}',o)",
                        " IF race=2 THEN o:=o-'lineV1'; END IF;\n row_data:=jsonb_set(row_data,'{observation}',o)")
    seed = seed.replace("interval '1 hour'", "interval '4 days'")
    seed = seed.replace('personal_fit_enabled,created_at', 'personal_fit_enabled,retention_forecast_days,created_at')
    seed = seed.replace('VALUES(u,true,true,a-', 'VALUES(u,true,true,1,a-')
    if upgrade:  # This isolated series starts at race 7; create its five accounts there.
        seed = seed.replace('IF n=1 AND race=1 THEN', 'IF n=1 AND race=7 THEN')
    pg.sql(seed)
    pg.sql("update pitwall_learning.runtime_settings set fuel_collection_started_at=now()-interval '5 days'")
    if upgrade:
        return upgrade_probe()
    report('no_data')
    batch(1, 1, owners='1,1')
    report('suppressed')
    batch(1, 1, owners='2,5')
    line = ['line_race', 'usable', 'inputs_unavailable', 5]
    report('observed', line)
    query("select fixture_line(i,8,1,date_trunc('milliseconds',now()-interval '2 days'),90) from generate_series(1,5) i")
    once()
    once()
    assert query("select count(*) from pitwall_learning.source_revisions where payload->>'observed_session_id'='sim-uid8-s1'") == '5'
    report('observed', line)  # shorter forecast retention, without a purge
    batch(2, 1)
    v2 = ['v2', 'usable', 'not_line', 5]
    report('observed', line, v2)
    batch(3, 1, '{"refuel":true}', owners='1,1')
    report('partial', line, v2)
    batch(3, 1, '{"refuel":true}', owners='2,5')
    batch(4, 1)
    thin = {'sampleCount': 10, 'maxGapSeconds': 1, 'validDurationSeconds': 89.96}
    good = {'sampleCount': 2250, 'maxGapSeconds': 0.04, 'validDurationSeconds': 89.96}
    batch(9, 1, json.dumps({'coverage': {'temperature': good, 'load': good, 'fuel': thin}}))
    batch(5, 1, '{"noAnchors":true}')
    batch(6, 1)
    cells = [line, v2, ['line_race', 'safety_veto', 'none', 5],
             ['line_race', 'fuel_missing', 'none', 5],
             ['line_race', 'fuel_channel_rejected', 'none', 5],
             ['line_race', 'anchors_missing', 'none', 5],
             ['line_practice', 'usable', 'none', 5]]
    report('observed', *cells)
    for role in ('anon', 'authenticated', 'service_role', 'pitwall_learning_worker'):
        result = sp.run([pg.BIN/'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1'], text=True,
                        input=f'set role {role};\n' + (HERE/'coverage.sql').read_text(), capture_output=True)
        assert result.returncode and not result.stdout and 'permission denied' in result.stderr
    print('PASS private ACL')
    shadow_probe(cells, mixed)
    pg.sql('update pitwall_learning.runtime_settings set observation_enabled=false')
    report('disabled')
    pg.sql('update pitwall_learning.runtime_settings set observation_enabled=true')
    pg.sql("update pitwall_learning.account_policy set personal_fit_enabled=false where owner_user_id=md5('line-owner1')::uuid")
    report('suppressed')
    pg.sql('update pitwall_learning.account_policy set personal_fit_enabled=false')
    report('no_data')
    pg.sql('update pitwall_learning.account_policy set personal_fit_enabled=true')
    report('no_data')

    print('PASS synthetic fuel intake')


if __name__ == '__main__':
    if not __debug__:
        raise RuntimeError('Assertions required')
    pg.offline()
    for mixed_series, upgrade in ((True, True), (True, False), (False, False)):
        print('Pace-only first lap:', mixed_series, 'upgrade:', upgrade)
        lab.exercise = partial(exercise, mixed_series, upgrade)
        with tempfile.TemporaryDirectory(prefix='fuel-') as tmp:
            lab.main(Path(tmp).resolve())
