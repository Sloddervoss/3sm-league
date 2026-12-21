"""Offline host test: python3 tools/simhub-plugin/tests/busyguard.py (no updater)."""
from pathlib import Path
import subprocess
import tempfile

here = Path(__file__).resolve().parent
plugin = here.parent / '3SM.EnduranceConnector'
tests = plugin.with_name(plugin.name + '.DiagnosticsTests')
source = (plugin / 'EnduranceConnectorPlugin.cs').read_text()


def section(start, end):
    first = source.index(start)
    return source[first:source.index(end, first)]


def line(key):
    result, = [s for s in source.splitlines() if key in s]
    return result


# Execute the timer callback and the minute branch, awaiting its worker in the test.
# Isolate the two later guards from process creation and WPF respectively.
parts = [
    line('private readonly AutoUpdateIdleGate'),
    section('private bool AutoUpdateOn()', 'private static string StagedDllFor('),
    section('private bool CanAutoRestart()', 'private async Task CheckForUpdateAsync(')
    .replace('DateTime.UtcNow', 'attemptUtc'),  # deterministic cooldown boundary
    'void Timer() {', line('TryAutoApplyUpdate(!CanAutoRestart(), true)'), '}',
    'void Tick(Data data) {', line('_idle.Observe('),
    section('var nowUnixMs = DateTime.UtcNow.Ticks', '// Houd de versie fris')
    .replace('_ = Task.Run(', 'worker = Task.Run('),
    '} worker.GetAwaiter().GetResult(); }',
    'bool BeforeStart(bool automatic) { string message = null;',
    section('if (automatic && !CanAutoRestart())', 'using (var updaterProcess'),
    'return message == null; }',
    'void BeforeClose(bool automatic) {',
    section('if (window == null) return;', 'if (!automatic) { window.Close();')
    .replace('if (window == null) return;', ''),
    'closeAllowed = true; }',
]
project = next(tests.glob('*.csproj')).read_text().replace('..\\3SM.EnduranceConnector\\', str(plugin) + '/')
project = project.replace('<OutputType>', '<StartupObject>BusyGuard</StartupObject><OutputType>')
project = project.replace('</Project>', f'<ItemGroup><Compile Include="{tests}/*.cs" /></ItemGroup></Project>')
with tempfile.TemporaryDirectory() as work:
    folder = Path(work)
    (folder / 'busyguard.csproj').write_text(project)
    (folder / 'Program.cs').write_text((here / 'BusyGuard.cs').read_text().replace('// HOST METHODS', '\n'.join(parts)))
    subprocess.run(['dotnet', 'run', '--project', work, '-p:RestoreSources=' + work,
                    '-p:NuGetAudit=false', '-p:UseSharedCompilation=false'], check=True, cwd=work)
