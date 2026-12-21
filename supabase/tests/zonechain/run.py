"""PGBIN=/absolute/postgres/bin python3 supabase/tests/zonechain/run.py
Linux/libseccomp, cached Deno deps, .NET 8, Node 22 with node:sqlite.
Only synthetic Race data, one disposable Unix-only database per case.
"""
import os
from pathlib import Path
import runpy
import subprocess as sp
import tempfile

HERE = Path(__file__).resolve().parent
os.chdir(HERE.parents[2])
bin_dir = Path(os.environ['PGBIN']).resolve()
for key in list(os.environ):
    if key.startswith(('PG', 'SUPABASE_', 'SIMHUB_', 'TYRE_', 'LINE_V1_', 'NORMAL_OBSERVATION_')):
        del os.environ[key]
os.environ.update(PGBIN=str(bin_dir), DOTNET_CLI_TELEMETRY_OPTOUT='1', DENO_NO_UPDATE_CHECK='1')
line = HERE.parent/'linechain'
lc = runpy.run_path(str(line/'run.py'))
lc['offline']()
call, db = lc['call'], lc['DB']


def build(tmp):
    project = lc['PROJECT']
    call('dotnet', 'build', project, '-c', 'Release', '--source', tmp, '--disable-build-servers',
         '-p:NuGetAudit=false', '-p:CustomAfterMicrosoftCommonTargets='+str(HERE/'probe.targets'),
         '--artifacts-path', tmp/'build')
    dll, = (tmp/'build/bin').glob('*/release/' + project.name + '.dll')
    # Reuse the SDK-to-psql adapter, not linechain's worker or scenarios.
    source = (line/'edge.ts').read_text()
    adapter = source[source.index('function query(statement:'):source.index('await import("../../functions')]
    adapter = adapter.replace('"simhub_line_v1_ready",', '"simhub_record_tyre_observations",')
    adapter = adapter.replace('SIMHUB_LINE_V1_ENABLED:', 'SIMHUB_WEAR_EVIDENCE_V1_ENABLED:')
    (tmp/'src').symlink_to(Path.cwd(), target_is_directory=True)
    (tmp/'edge.ts').write_text((HERE/'edge.ts.in').read_text().replace('// BRIDGE', adapter))
    call('deno', 'check', '--cached-only', '--no-lock', tmp/'edge.ts')
    return dll


with tempfile.TemporaryDirectory(prefix='zc-') as folder:
    tmp = Path(folder).resolve()
    data = tmp/'data'
    os.environ.update(PGHOST=str(tmp), PGDATABASE=db, PGUSER='postgres',
                      PSQL_BIN=str(bin_dir/'psql'), TMPDIR=str(tmp))
    dll = build(tmp)
    call(bin_dir/'initdb', '-U', 'postgres', '-D', data, '--no-locale', '-E', 'UTF8', '-A', 'trust', stdout=sp.DEVNULL)
    ctl = [bin_dir/'pg_ctl', '-D', data, '-w']
    call(*ctl, '-l', tmp/'pg.log', '-o', f"-h '' -k {tmp} -F", 'start')
    try:
        lc['setup'](data)
        grant = 'grant execute on function public.simhub_record_tyre_observations(text, jsonb) to service_role;'
        history = lc['migration'](20261104120000)
        lc['sql'](history[:history.index(grant)+len(grant)] + '\nCOMMIT;')
        for case in ('control', 'unknown', 'mask', 'noise', 'before', 'same', 'after', 'off'):
            name = 'zonetest_' + case
            call(bin_dir/'createdb', '-T', db, name)
            env = dict(os.environ, PGDATABASE=name)
            call('deno', 'run', '--cached-only', '--deny-net', '--no-lock', '--allow-env', '--allow-read',
                 '--allow-run='+str(bin_dir/'psql')+',dotnet', tmp/'edge.ts', case, dll, env=env)
            call('node', HERE/'worker.mjs', case, env=env)
    finally:
        call(*ctl, '-m', 'fast', 'stop')
print('PASS zonechain')
