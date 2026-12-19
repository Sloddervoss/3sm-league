"""Run plugin host seams without SimHub: python3 tools/simhub-plugin/tests/visitguard.py"""
from pathlib import Path
import subprocess
import tempfile

here = Path(__file__).resolve().parent
plugin = here.parent / '3SM.EnduranceConnector'
tests = plugin.with_name(plugin.name + '.DiagnosticsTests')
source = (plugin / 'EnduranceConnectorPlugin.cs').read_text()
fixture = (tests / 'PitVisitDeliveryTests.cs').read_text()


def section(start, end, text=source):
    first = text.index(start)
    return text[first:text.index(end, first)]


# Compile the actual methods, including the first (synchronous) part of End.
# Only SDK logging/settings storage, endpoint and clocks are substituted.
parts = [
    section('private readonly object _visitGate', 'private string _visitVersion'),
    section('internal void UpdateSettings(', 'internal void ApplyDiagnosticsSettings('),
    section('private void RefreshVisitAuthority(', 'private void ObservePitTick('),
    section('private string SerializePermittedTelemetry(', 'private V3Tyre CaptureTyre('),
    section('private static string SerializeWithinBudget(', 'private static string UnprotectToken('),
    section('private static string Serialize(object', 'private static T Deserialize<T>('),
    section('private ObservationProducerIdentity CommitProspectiveObservation(', 'private void ObserveObservationReadiness(')
    .replace('Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData)', 'dir'),
    section('public void End(PluginManager', 'DisposeDiagnostics();').replace('PluginManager pluginManager', '') + '}',
    section('const string Device =', 'public static int Run(', fixture),
]
project = next(tests.glob('*.csproj')).read_text().replace('..\\3SM.EnduranceConnector\\', str(plugin) + '/')
project = project.replace('<OutputType>', '<StartupObject>EnduranceConnectorPlugin</StartupObject><OutputType>')
project = project.replace('</Project>', f'<ItemGroup><Compile Include="{tests}/*.cs" /></ItemGroup></Project>')
with tempfile.TemporaryDirectory() as work:
    folder = Path(work)
    (folder / 'visitguard.csproj').write_text(project)
    (folder / 'Program.cs').write_text((here / 'VisitGuard.cs').read_text().replace('// HOST METHODS', '\n'.join(parts)))
    subprocess.run(['dotnet', 'run', '--project', work, '-p:RestoreSources=' + work,
                    '-p:NuGetAudit=false', '-p:UseSharedCompilation=false'], check=True, cwd=work)
