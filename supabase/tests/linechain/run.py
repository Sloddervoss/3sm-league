"""From repo root: PGBIN=/absolute/postgres/bin python3 supabase/tests/linechain/run.py.
Linux, libseccomp, cached Deno dependencies, .NET 8 SDK. Never uses an existing cluster.
Default: one lap per POST, draining between frames. --batch exercises the normal
three-lap limit, all Race claim permutations, split leases and delayed materialization.
--slow waits over ten seconds between first and last Race captures (also with --batch).
--stale holds only the final serialized Race POST past the receipt window.
"""
import ctypes as c
import errno
import os
from pathlib import Path
import socket
import subprocess as sp
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[3]
DB = 'pitwall_learning_p2_observation_s1'
BIN = Path(os.environ['PGBIN']).resolve()
TESTS = Path('supabase/tests')
PROJECT = Path('tools/simhub-plugin/3SM.EnduranceConnector.DiagnosticsTests')


def offline():
    lib = c.CDLL('libseccomp.so.2')
    lib.seccomp_init.restype = c.c_void_p
    ctx = c.c_void_p(lib.seccomp_init(0x7fff0000))  # ALLOW
    nr = lib.seccomp_syscall_resolve_name(b'socket')
    if not ctx or nr < 0:
        raise RuntimeError('seccomp unavailable')
    families = (socket.AF_INET, socket.AF_INET6)
    class Rule(c.Structure):
        _fields_ = [('arg', c.c_uint32), ('op', c.c_uint32),
                    ('value', c.c_uint64), ('unused', c.c_uint64)]

    for af in families:
        # struct scmp_arg_cmp: argument 0, SCMP_CMP_EQ, datum_a, datum_b
        cmp = c.byref(Rule(0, 4, af, 0))
        if lib.seccomp_rule_add_array(ctx, 0x50000 | errno.EPERM, nr, 1, cmp):
            raise RuntimeError('seccomp rule')
    if lib.seccomp_load(ctx):
        raise RuntimeError('seccomp load')
    for af in families:
        try:
            socket.socket(af).close()
        except PermissionError as exc:
            if exc.errno == errno.EPERM:
                continue
        raise RuntimeError('network not denied')
    print('IPv4 + IPv6 denied', flush=True)


def call(*args, **kw):
    return sp.run(args, check=True, text=True, **kw)


def sql(text):
    guard = """DO $$ BEGIN IF current_database() <> 'pitwall_learning_p2_observation_s1'
      OR current_setting('listen_addresses')<>'' OR inet_server_addr() IS NOT NULL
      THEN RAISE EXCEPTION 'fixture required'; END IF; END $$;\n"""
    call(BIN/'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', input=guard + text)


def migration(prefix):
    path, = Path('supabase/migrations').glob(str(prefix) + '_*.sql')
    return path.read_text()


def setup(data):
    call(BIN/'createdb', DB)
    baseline = (TESTS/'fixtures/pitwall-learning-p2-observation-baseline.sql').read_text()
    sql('BEGIN;\n' + baseline.replace('/work/data', str(data)) +
        (TESTS/'fixtures/plugin08_stub_schema.sql').read_text() + '\n'.join(
            f.read_text() for f in sorted(Path('supabase/migrations').glob('20261031*_plugin08*.sql'))
        ) + migration(20261111163052) + migration(20261112134500) + migration(20261114160000) + '\nCOMMIT;')
    sql('''ALTER TABLE simhub_devices ADD paired_at timestamptz, ADD expires_at timestamptz;
        CREATE TABLE simhub_device_health(device_id uuid,connector_version text,received_at timestamptz);''')
    for prefix in (20261114000945, 20261114101500, 20261115201044, 20261114181959,
                   20261114184221, 20261114232500, 20261122134500, 20261124213000, 20261124224500):
        print('apply', prefix, flush=True)
        sql(migration(prefix))
    # Only the server qualifier from race_only; the separate pit tables aren't installed.
    race = migration(20261125113000)
    start = race.index('CREATE OR REPLACE FUNCTION pitwall_learning.fuel_worker_server_source(')
    sql(race[start:race.index('$function$;', start) + len('$function$;')])
    policy, _ = migration(20261219030000).split('-- One effective floor')
    sql(policy + '\nCOMMIT;')
    sql('BEGIN; SET LOCAL ROLE supabase_admin;\n' + migration(20261219184500) + '\nCOMMIT;')
    sql(migration(20261219184600))
    sql(migration(20261219190500))
    sql((TESTS/'linechain/seed.sql').read_text())


def main(tmp):
    os.chdir(ROOT)
    for key in list(os.environ):
        if key.startswith(('PG', 'SUPABASE_', 'SIMHUB_', 'LINE_V1_', 'NORMAL_OBSERVATION_')):
            del os.environ[key]
    os.environ.update(PGHOST=str(tmp), PGUSER='postgres', PGDATABASE=DB, PSQL_BIN=str(BIN/'psql'),
                      DOTNET_CLI_TELEMETRY_OPTOUT='1', TMPDIR=str(tmp), DENO_NO_UPDATE_CHECK='1')
    data = tmp/'data'
    call(BIN/'initdb', '-U', 'postgres', '-D', data, '--no-locale', '-E', 'UTF8', '-A', 'trust', stdout=sp.DEVNULL)
    ctl = [BIN/'pg_ctl', '-D', data, '-w']
    call(*ctl, '-l', tmp/'postgres.log', '-o', f"-h '' -k {tmp} -F", 'start')
    try:
        setup(data)
        call('dotnet', 'build', PROJECT, '-c', 'Release', '--source', tmp, '--disable-build-servers',
             '-p:NuGetAudit=false', '--artifacts-path', tmp/'build')
        dll, = (tmp/'build/bin').glob('*/release/' + PROJECT.name + '.dll')
        batch = '1' if '--batch' in sys.argv else '0'
        cases = [(mode, batch, '') for mode in ('race', 'dry', 'practice', 'swap')]
        if batch == '1':
            cases.extend(('race', '1', order) for order in ('432', '423', '243', '234', '324', '342'))
            cases.extend(('race', '0', kind) for kind in ('backlog', 'mixed', 'late'))
        if '--slow' in sys.argv or '--stale' in sys.argv:
            if '--stale' in sys.argv and ('--slow' in sys.argv or batch == '1'):
                raise ValueError('--stale is a separate single-lap test')
            cases = [('race', batch, 'stale' if '--stale' in sys.argv else 'slow')]
        for mode, batch, scenario in cases:
            name = 'linechain_' + mode + scenario
            call(BIN/'createdb', '-T', DB, name)
            call('deno', 'run', '--cached-only', '--deny-net', '--no-lock', '--allow-env', '--allow-read',
                 '--allow-run=' + str(BIN/'psql') + ',deno,dotnet', TESTS/'linechain/edge.ts', dll, mode, batch,
                 scenario, env=dict(os.environ, PGDATABASE=name))
    finally:
        call(*ctl, '-m', 'fast', 'stop')


if __name__ == '__main__':
    offline()
    with tempfile.TemporaryDirectory(prefix='lc-') as folder:
        main(Path(folder).resolve())
