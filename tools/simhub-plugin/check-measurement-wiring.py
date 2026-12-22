#!/usr/bin/env python3
"""Statische controle op de bedrading van de meetlaag in de SimHub-plugin.

De plugin (`3SM.EnduranceConnector`) compileert alleen op een machine met SimHub,
dus op Linux is er geen compiler die "dit lid bestaat niet" kan zeggen. Dit script
doet die controle wel, op de bron:

  1. elk .cs-bestand in de pluginmap staat in 3SM.EnduranceConnector.csproj;
  2. elk SimHub-vrij meetlaagbestand is gelinkt in de DiagnosticsTests-csproj;
  3. elke aanroep op de vijf meetlaagvelden bestaat echt in de bijbehorende klasse;
  4. elk veld dat de plugin op een `TelemetrySample` zet, bestaat op dat type;
  5. de envelope draagt `schemaRevision` en `capabilities` als DataMember, en de
     plugin vult ze ook daadwerkelijk.

Exitcode 0 = alles PASS, 1 = minstens één FAIL. Alleen lezen, niets schrijven.
"""

import hashlib
import re
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

ROOT = Path(__file__).resolve().parent
PLUGIN = ROOT / "3SM.EnduranceConnector"
TESTS = ROOT / "3SM.EnduranceConnector.DiagnosticsTests"

# veld in de plugin -> bronbestand met de klasse waarvan de leden tellen
FIELD_SOURCES = {
    "_measurementOutbox": ("MeasurementOutbox.cs", "MeasurementOutbox"),
    "_observationHost": ("ObservationProducerHost.cs", "ObservationProducerHost"),
    "_measurementSender": ("MeasurementFrame.cs", "MeasurementSender"),
    "_controlClient": ("ConnectorControlClient.cs", "ConnectorControlClient"),
    "_sessionTime": ("SessionTelemetryReader.cs", "SessionTelemetryReader"),
}

# Alleen deze pluginbestanden worden niet gedeeld met DiagnosticsTests.
PLUGIN_ONLY = {
    'AssemblyInfo.cs', 'EnduranceConnectorPlugin.cs', 'OverlayPropertyPublisher.cs',
    'OverlayTemplateInstaller.cs', 'SettingsControl.cs', 'TelemetryContracts.cs',
    'Theme.cs', 'UiKit.cs',
}

passed = 0
failed = 0


def check(name, ok, evidence):
    global passed, failed
    if ok:
        passed += 1
        print("PASS " + name + " " + evidence)
    else:
        failed += 1
        print("FAIL " + name + " " + evidence)


def read(path):
    return path.read_text(encoding="utf-8")


def strip_comments(text):
    """Commentaar weg, zodat een lidnaam in een toelichting geen schijn-PASS geeft."""
    return re.sub(r'''@"(?:[^"]|"")*"|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|/\*.*?\*/|//[^\n]*''',
                  lambda m: ' ' if m[0].startswith('/') else '""', text, flags=re.S)


def class_body(text, class_name):
    """De tekst tussen de accolades van `class <naam>` (ruwe benadering, genoeg voor leden)."""
    match = re.search(r"\bclass\s+" + re.escape(class_name) + r"\b[^{]*\{", text)
    if not match:
        return None
    return block(text, match)


def block(text, match):
    depth = 0
    for index in range(match.end() - 1, len(text)):
        if text[index] == "{":
            depth += 1
        elif text[index] == "}":
            depth -= 1
            if depth == 0:
                return text[match.end():index]
    return None


def method(text, name, args=''):
    match = re.search(r'\b(?:private|internal|public)\s+[\w.<>?, ]+\s+' + name
                      + r'\(' + re.escape(args) + r'[^;{}]*?\)\s*\{', text)
    return ' '.join((block(text, match) or '').split()) if match else ''


def ordered(text, *parts):
    for part in parts:
        _, found, text = text.partition(part)
        if not found:
            return False
    return True


MEMBER_RE = re.compile(
    r"\b(public|internal)\s+(?:static\s+|sealed\s+|override\s+|readonly\s+)*"
    r"[A-Za-z_][\w<>\[\],\.\? ]*?\s+([A-Za-z_]\w*)\s*[\(\{;=]"
)


def members_of(body, internal=False):
    # Ignore nested types; internal is accessible only within this assembly.
    return {m[2] for m in MEMBER_RE.finditer(body)
            if (internal or m[1] == 'public') and body.count('{', 0, m.start()) == body.count('}', 0, m.start())}


def calls(source, field):
    return set(re.findall(r'\b' + field + r'\s*\??\.\s*(\w+)', source))


def source_files(project):
    return sorted(path.relative_to(project).as_posix() for path in project.rglob('*.cs')
                  if path.is_file() and path.relative_to(project).parts[0] not in ('bin', 'obj'))


def compile_items(tree, diagnostics=False):
    # Only unconditional items in the project namespace count, not e.g. a
    # disabled ItemGroup, a Target, or a commented-out/stale Include.
    namespace = '' if diagnostics else '{http://schemas.microsoft.com/developer/msbuild/2003}'
    items = tree.findall(f'./{namespace}ItemGroup/{namespace}Compile')
    attributes = {'Include', 'Link'} if diagnostics else {'Include'}
    if (len(items) != len(tree.findall('.//{*}Compile'))
            or any(set(item.attrib) != attributes for item in items)
            or any('Condition' in group.attrib and group.find(namespace + 'Compile') is not None
                   for group in tree.findall(namespace + 'ItemGroup'))):
        return []
    return items


def capture_admission(coordinator):
    # Resolve each overload independently; method() matches argument prefixes.
    source = ' '.join(coordinator.split())

    def body(signature):
        matches = list(re.finditer(r'\b' + re.escape(signature + ' {'), source))
        return (block(source, matches[0]) or '').strip() if len(matches) == 1 else ''

    entry = ('internal bool CaptureFromHost(ObservationProducerHost host, ObservationLedgerCandidate candidate, '
             'object consent, out ObservationLedgerCaptureResult result')
    local = ('private bool CaptureLocal(ObservationLedgerCandidate candidate, out ObservationLedgerCaptureResult result, '
             'Func<bool> eligible, ObservationProducerHost host, object consent, out bool pairingBusy)')
    # Only pairing can report a temporary denial, both before and after lazy init.
    admission = ('lock (_admission) { if (IsDisposed || !_bindingFence.IsCurrent(candidate.Binding)) return false; '
                 'if (_pairing) { pairingBusy = true; return false; } ')
    return (body(entry + ')') == 'return CaptureFromHost(host, candidate, consent, out result, out _);'
        and body(entry + ', out bool pairingBusy)') == (
            'if (host == null) throw new ArgumentNullException(""); '
            'return CaptureLocal(candidate, out result, null, host, consent, out pairingBusy);')
        and body(local) == (
            'result = null; pairingBusy = false; if (!_enabled || candidate == null || Monitor.IsEntered(_admission) '
            '|| !TryBeginOperation()) return false; var acquired = false; try { '
            'if (host == null && !(acquired = _lease.Wait(0))) return false; '
            'if (IsDisposed || !_bindingFence.IsCurrent(candidate.Binding) '
            '|| (host != null && !host.CaptureAllowed(this, candidate, consent)) '
            '|| (eligible != null && !eligible())) return false; '
            + admission + 'if (!EnsureLedgerLocal()) return false; } '
            'if (host != null && !host.CaptureAllowed(this, candidate, consent)) return false; '
            + admission + 'result = host == null ? _ledger.Capture(candidate) : _ledger.CaptureChecked(candidate, host, consent); '
            'return result != null; } } finally { if (acquired) ReleaseLease(); EndOperation(); }'))


def sample_route():
    # Only the tick reads the short publication fence. Segment boundaries and
    # feedback still require exclusive authority; rebind publishes under both.
    pipeline = class_body(strip_comments(read(PLUGIN / 'MeasurementPipeline.cs')), 'MeasurementPipeline') or ''
    outbox = class_body(strip_comments(read(PLUGIN / 'MeasurementOutbox.cs')), 'MeasurementOutbox') or ''
    fence = class_body(strip_comments(read(PLUGIN / 'ObservationLedger.cs')), 'ObservationBindingFence') or ''
    compact = ' '.join(outbox.split())
    return (method(pipeline, 'Observe', 'TelemetrySample').startswith(
            'if (sample == null || sample.ObservedAtUtc == default(DateTime)) { _sampler.InterruptLine(); '
            '_pits?.Interrupt(); _pendingExit = null; } if (sample == null) return; sample.SegmentId = null; '
            'if (sample.ObservedAtUtc == default(DateTime)) return; var binding = _outbox.SampleBinding; '
            'if ((_segmentId != null || _interruptedSession != null) && _captureBinding != binding) DiscardSegment(); '
            'if (binding == null) return; var previousUtc = _utc; if (!EnsureSession(sample)) return; '
            'if (_partialLapSession == null) _sampler.Offer(sample);')
        and pipeline.count('SampleBinding') == 1
        and '_ended = false; _captureBinding = _outbox.ActiveBinding; _lastAnchorKind = null;' in method(pipeline, 'StartSegment')
        and method(pipeline, 'CloseSegment').startswith(
            'if (_captureBinding == null || _captureBinding != _outbox.ActiveBinding) { DiscardSegment(); return new LapAggregate[0]; }')
        and method(outbox, 'Bind', 'Func<string> authority, Func<string> sampleAuthority = null') == (
            'lock (_gate) { _authority = authority; _sampleAuthority = authority == null ? null : sampleAuthority; }')
        and 'internal string SampleBinding { get { lock (_gate) { return (_sampleAuthority ?? _authority)?.Invoke(); } } }' in compact
        and 'internal string ActiveBinding { get { lock (_gate) return _authority == null ? null : _authority(); } }' in compact
        and outbox.count('SampleBinding') == 1 and outbox.count('_sampleAuthority') == 3
        and method(outbox, 'TryApplyFeedback') == 'lock (_gate) return fence.TryExecuteIfCurrent(expected, feedback);'
        and 'private readonly object _gate = new object(); private readonly object _publication = new object();' in ' '.join(fence.split())
        and method(fence, 'SampleCurrent') == 'lock (_publication) { return SameBinding(_current, expected); }'
        and method(fence, 'IsCurrent') == 'lock (_gate) { return SameBinding(_current, expected); }'
        and method(fence, 'Rebind') == 'lock (_gate) { lock (_publication) { _current = next; } }'
        and method(fence, 'TryExecuteIfCurrent') == (
            'lock (_gate) { if (!SameBinding(_current, expected)) return false; action(); return true; }'))


def capture_route(host, coordinator, store):
    # Host capture no longer passes Eligible as a delegate to public TryCapture.
    # Follow the stamped candidate through both admission checks and the writer.
    # A queued transition can still abort before RevokeIntake. Only retry pauses;
    # the session closes and the next admitted tick uses the original candidate.
    return (method(host, 'EndSession') == (
            'lock (_gate) { if (_ended) return; if (!_transitioning) RetryPending(); '
            'SettleRevokedClaim(); Pipeline.End(reason); }')
        and method(host, 'RevokeIntake') == 'RevokeCapture(); _legacy.Bind(null); Pipeline.DiscardSegment();'
        and method(host, 'RevokeCapture') == '_consentEpoch = new object(); if (_pending != null) _captureBlocked = true;'
        and method(host, 'CanObserve') == (
            'if (_intakeStopped || _ended || _transitioning) return false; if (SampleBinding() != null) return true; '
            'if (_pending != null) RevokeCapture(); return false;')
        and method(host, 'Observe', 'Func<TelemetrySample>') == (
            'lock (_gate) { if (!CanObserve()) return; var previous = _lineAtFactoryStart; try { '
            '_lineAtFactoryStart = _readiness != null && SampleEligible() && WireLevel() == ObservationWireLevel.Line; '
            'Observe(freshSample()); } finally { _lineAtFactoryStart = previous; } }')
        and method(host, 'Observe', 'TelemetrySample') == (
            'lock (_gate) { if (!CanObserve()) return; _samplerOptions.ObservationCaptureEnabled = SampleEligible(); '
            'if (sample != null && sample.LineV1Enabled && (!_samplerOptions.ObservationCaptureEnabled '
            '|| WireLevel() != ObservationWireLevel.Line)) sample.LineV1Enabled = false; '
            'RetryPending(); Pipeline.Observe(sample); }')
        and ordered(method(host, 'CaptureSummary'),
                    'var consent = _consentEpoch; var epoch = _readiness?.CaptureEpoch;',
                    'if (!Eligible()) return false;',
                    'if (_pending != null || _captureBlocked) { LastCaptureDiagnostic = ""; return true; } var row = aggregate.ToObservationSummary(',
                    'var candidate = ObservationLedgerCandidate.TryCreate(row, aggregate.ObservationPairingBinding, _clock(), out diagnostic);',
                    '_pendingEpoch = epoch; if (_readiness != null) _pendingWire = ObservationWire.Required(candidate.RowJson); '
                    '_pendingConsent = consent; _pending = candidate; ObservationLedgerCaptureResult result; '
                    'if (!Coordinator.CaptureFromHost(this, candidate, consent, out result)) { '
                    '_pending = null; _captureBlocked = false; LastCaptureDiagnostic = ""; return true; } return ApplyCapture(result);')
        and method(host, 'ApplyCapture') == (
            '_retryDecision = result.Status == ObservationLedgerCaptureStatus.NotCommitted ? result : null; '
            'LastCaptureDiagnostic = result.Status.ToString(); if (result.Captured) { _pending = null; return true; } '
            'if (result.Status == ObservationLedgerCaptureStatus.RefusedQuota '
            '|| result.Status == ObservationLedgerCaptureStatus.RefusedBindingChanged) { _pending = null; return false; } '
            'if (result.Status != ObservationLedgerCaptureStatus.NotCommitted) _captureBlocked = true; return true;')
        and method(host, 'RetryPending') == (
            'if (_pending == null || _captureBlocked) return; ObservationLedgerCaptureResult result; '
            'if (!Coordinator.CaptureFromHost(this, _pending, _pendingConsent, out result, out var pairingBusy)) { '
            'if (!pairingBusy || _retryDecision == null) _captureBlocked = true; return; } '
            'if (!ApplyCapture(result) && _pending == null) LastCaptureDiagnostic = "";')
        and capture_admission(coordinator)
        and method(host, 'CaptureAllowed') == (
            'if (!Monitor.IsEntered(_gate) || !ReferenceEquals(Coordinator, owner) '
            '|| !ReferenceEquals(consent, _consentEpoch) || !ReferenceEquals(_pending, candidate) '
            '|| _captureBlocked) return false; try { if (Eligible()) return ReferenceEquals(consent, _consentEpoch) && !_ended; '
            'if (_retryDecision != null) RevokeCapture(); return false; } catch (Exception) { return false; }')
        and method(store, 'CaptureChecked').startswith(
            'if (candidate == null) throw new ArgumentNullException(""); lock (_gate) { '
            'if (host != null && !host.CaptureStillReady(candidate, consent)) return null;')
        and method(host, 'CaptureStillReady') == (
            'if (!Monitor.IsEntered(_gate) || !ReferenceEquals(_pending, candidate) '
            '|| !ReferenceEquals(_consentEpoch, consent) || _captureBlocked) return false; '
            'if (_readiness == null || _readiness.AllowsCapture(_pendingEpoch, _pending.Binding, _pendingWire)) return true; '
            'if (_retryDecision != null) RevokeCapture(); return false;'))


def leased_dispatch(host, coordinator):
    transition = method(host, 'TransitionAsync')
    commit = method(host, 'CommitIdentityAsync')
    lease = method(coordinator, 'TransitionAsync')
    late = method(coordinator, 'CompleteTransitionAfterTimeout')
    return (lease.count('commit(') == 1 and 'commit(' not in transition
        and lease.count('ReleaseLease(') == lease.count('FinishPair(') == 1
        and ordered(lease,
                    'var ownershipHandedOff = false;',
                    'acquired = await _lease.WaitAsync(_leaseWaitMilliseconds, cancellationToken).ConfigureAwait(false);',
                    'if (!acquired) return new ObservationPairTransitionResult( ObservationPairTransitionStatus.LeaseTimeout, false, null, ""); '
                    'if (IsDisposed) { ReleaseLease(); return new ObservationPairTransitionResult( ObservationPairTransitionStatus.Refused, false, null, ""); } '
                    'var linked = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken); linked.CancelAfter(_pairTransitionTimeoutMilliseconds); '
                    'try { Task<ObservationPairCommit> task; try { lock (_admission) _pairing = true; if (linked.IsCancellationRequested || IsDisposed) '
                    'return new ObservationPairTransitionResult(cancellationToken.IsCancellationRequested ? ObservationPairTransitionStatus.Canceled '
                    ': IsDisposed ? ObservationPairTransitionStatus.Refused : ObservationPairTransitionStatus.TimedOut, false, null, ""); '
                    'task = commit(linked.Token);',
                    'var winner = await Task.WhenAny(task, delay).ConfigureAwait(false); if (winner != task) { linked.Cancel(); '
                    'ownershipHandedOff = true; try { CompleteTransitionAfterTimeout(task, linked); } '
                    'catch (Exception) { ownershipHandedOff = false; throw; }')
        and lease.endswith('finally { if (!ownershipHandedOff) { linked.Dispose(); FinishPair(); } } } '
                           'finally { if (!ownershipHandedOff) EndOperation(); }')
        and late.startswith('task.ContinueWith(delegate(Task<ObservationPairCommit> completed) { try {')
        and late.endswith('finally { try { linked.Dispose(); } catch (ObjectDisposedException) { } FinishPair(); EndOperation(); } '
                          '}, CancellationToken.None, TaskContinuationOptions.ExecuteSynchronously, TaskScheduler.Default);')
        and method(coordinator, 'FinishPair').endswith('finally { ReleaseLease(); }')
        and transition.count('CommitIdentityAsync(') == commit.count('commit(') == 1
        and ordered(transition, 'using (var linked = CancellationTokenSource.CreateLinkedTokenSource(cancel, _shutdown.Token))',
                    'var result = await Coordinator.TransitionAsync(token => { dispatch = token; lock (_launch) lock (_gate) { '
                    'if (_ended || token.IsCancellationRequested) return Task.FromResult(ObservationPairCommit.Failed("")); '
                    'var callback = Task.Run(() => CommitIdentityAsync(commit, token, () => { '
                    'if (_ended || cancel.IsCancellationRequested || token.IsCancellationRequested) return false; '
                    'started = true; return true; })); _transitioning = true; Own(callback); return callback; } '
                    '}, linked.Token).ConfigureAwait(false);',
                    'lock (_gate) { if (started || !result.CallbackInvoked) return result;')
        and ordered(commit, 'try { lock (_gate) { if (_ended || cancel.IsCancellationRequested) return ObservationPairCommit.Failed("");',
                    'if (!tryStart()) {', 'return ObservationPairCommit.Failed(""); } } '
                    'var identity = await commit(cancel).ConfigureAwait(false);',
                    'finally { lock (_gate) _transitioning = false; }'))


def main():
    csproj = read(PLUGIN / "3SM.EnduranceConnector.csproj")
    tests_csproj = read(TESTS / "3SM.EnduranceConnector.DiagnosticsTests.csproj")
    plugin_source = strip_comments(read(PLUGIN / "EnduranceConnectorPlugin.cs"))

    # 1. Elk bronbestand van de plugin staat in de csproj.
    sources = source_files(PLUGIN)
    tree = ET.fromstring(csproj)
    compile_names = [e.get('Include') for e in compile_items(tree)]
    missing = sorted(set(sources).difference(compile_names))
    check("W01", len(compile_names) == len(sources) and not missing,
          "alle " + str(len(sources)) + " .cs-bestanden staan in de plugin-csproj"
          + ("" if not missing else " — ontbreekt: " + ", ".join(missing)))

    # 2. De meetlaag is in de test-csproj gelinkt (anders test Beest iets anders dan de plugin).
    expected = {(f'..\\{PLUGIN.name}\\{name}', name) for name in set(sources) - PLUGIN_ONLY}
    links = [(e.get('Include'), e.get('Link')) for e in compile_items(ET.fromstring(tests_csproj), diagnostics=True)]
    check('W02', len(links) == len(expected) and set(links) == expected,
          f'{len(expected)} exacte DiagnosticsTests-links; afwijkingen: {expected ^ set(links)}')

    # Only follow the exact UpdateSettings local and the LaunchLegacyV3 argument.
    init = method(plugin_source, 'InitMeasurementLayer')
    legacy = method(plugin_source, 'SendLegacyV3Async')
    frame = strip_comments(read(PLUGIN / 'MeasurementFrame.cs'))
    launch = method(frame, 'LaunchLegacyV3')
    for field, (file_name, class_name) in FIELD_SOURCES.items():
        source = strip_comments(read(PLUGIN / file_name))
        body = class_body(source, class_name)
        if body is None:
            check("W03-" + field, False, "klasse " + class_name + " niet gevonden in " + file_name)
            continue
        declared = members_of(body, internal=True)
        used = calls(plugin_source, field)
        copied = re.findall(r"(?<![=!<>])=\s*(?:this\.)?" + field + r"\s*;", plugin_source)
        valid = bool(re.search(r'\b' + class_name + r'\s+' + field + r'\b', plugin_source))
        if field == '_measurementOutbox':
            valid &= {'PrepareFreshGeneration', 'WearLaunch', 'WearSharingEnabled'} <= used
        if field == '_observationHost':
            alias = method(plugin_source, 'UpdateSettings')
            used |= calls(alias, 'host')
            valid &= len(copied) == 1 and alias == (
                'if (update == null) return; var host = _observationHost; '
                'if (host == null) Apply(); else host.ChangeSettings(Apply); '
                'void Apply() => ApplyVisitSettings(host?.Snapshot(), update);')
            if valid:
                copied.clear()
        if field == '_measurementSender':
            used |= calls(launch, 'sender') | calls(plugin_source, 'MeasurementSender')
            valid &= ('_measurementSender = new MeasurementSender(_measurementOutbox, _http,' in init
                      and 'MeasurementSender.LaunchLegacyV3(_http, request, _wearLaunch, _measurementSender,' in legacy
                      and 'internal static Task<HttpResponseMessage> LaunchLegacyV3(HttpClient http, HttpRequestMessage request, WearLaunchGate gate, MeasurementSender sender,' in ' '.join(body.split())
                      and 'sender.BuildBody(' in launch and not re.search(r'=\s*sender\s*;', launch))
        unknown = sorted(used - declared)
        check("W03-" + field, valid and not unknown and used and not copied,
              class_name + ": " + (", ".join(sorted(used)) if used else "geen aanroepen")
              + ("" if not unknown else " — bestaat niet: " + ", ".join(unknown))
              + ("" if not copied else " — veld wordt gekopieerd in een lokaal ("
                 + str(len(copied)) + "x); de controle kan dat niet volgen"))

    # 4. Elk veld dat de plugin op een TelemetrySample zet, bestaat op dat type.
    sample_source = strip_comments(read(PLUGIN / "LapAccumulator.cs"))
    sample_body = class_body(sample_source, "TelemetrySample") or ""
    sample_members = members_of(sample_body)
    initializer = re.search(r"new\s+TelemetrySample\s*\{(.*?)\n\s*\};", plugin_source, flags=re.S)
    if initializer is None:
        check("W04", False, "geen `new TelemetrySample { … }` in de plugin gevonden")
    else:
        assigned = sorted(set(re.findall(r"^\s*([A-Za-z_]\w*)\s*=(?![=>])[^\n]*,$", initializer.group(1), flags=re.M)))
        unknown = [name for name in assigned if name not in sample_members]
        check("W04", not unknown,
              "TelemetrySample-velden: " + ", ".join(assigned)
              + ("" if not unknown else " — bestaat niet: " + ", ".join(unknown)))

    # 5. De envelope draagt de meetserie, en de plugin vult hem.
    contracts = read(PLUGIN / "TelemetryContractsV3.cs")
    envelope = class_body(contracts, "TelemetryEnvelopeV3") or ""
    has_members = ('[DataMember(Name = "schemaRevision"' in envelope
                   and '[DataMember(Name = "capabilities"' in envelope)
    filled = ("SchemaRevision = MeasurementContract.SchemaRevision" in plugin_source
              and "Capabilities = V3Capabilities.From(ConnectorCapabilities.Implemented())" in plugin_source)
    check("W05", has_members and filled,
          "schemaRevision en capabilities staan als additief lid in de envelope en worden gevuld")

    # 6. De meetserie gaat mee in de POST, en het ACK alleen na een geslaagde response.
    send = method(plugin_source, 'SendV3Async')
    ack = method(plugin_source, 'AcknowledgeMeasurements')
    authority = method(plugin_source, 'MeasurementAuthorityCurrent')
    # Keep critical expressions contiguous: ordered fragments alone allow
    # early returns, body replacement or a different serializer in between.
    mixed = send.startswith(
        'try { if (_observationHost == null) { await SendLegacyV3Async(envelope, endpoint, token, identity, cancellationToken).ConfigureAwait(false); return; } '
        'var pace = envelope.PaceCapture; var attemptUtc = DateTime.UtcNow; '
        'var result = await _observationHost.SendAsync(() => { envelope.PaceCapture = null; '
        'try { return SerializePermittedTelemetry(envelope, identity); } finally { envelope.PaceCapture = pace; } '
        '}, endpoint, identity, attemptUtc, body => FinalizeV3(body, pace, envelope, identity), '
        '() => SendLegacyV3Async(envelope, endpoint, token, identity, cancellationToken), cancellationToken, '
        '() => WearEvidenceValid(envelope, identity)).ConfigureAwait(false);')
    sends = (
        mixed and method(plugin_source, 'FinalizeV3') == (
            'var normal = PitwallWire.AppendWithinBudget(PaceCaptureBuffer.AppendWithinBudget(body, pace), envelope.StopEvidence, MaxPayloadBytes); '
            'return envelope.RatingOffer == null ? normal : _selfRating.Append(normal, envelope.RatingOffer, RatingAuthority(identity), _sessionId, _sendClock.ElapsedMilliseconds);')
        and 'envelope.RatingOffer = _selfRating.Capture(RatingAuthority(producerIdentity), envelope,' in method(plugin_source, 'DataUpdate')
        and 'ReadRatingSdk, _sendClock.ElapsedMilliseconds)' in method(plugin_source, 'DataUpdate')
        and 'return _irSdk?.RatingSnapshot();' in method(plugin_source, 'ReadRatingSdk')
        and 'result.RatingAck = SelfRatingSync.ReadAck(response.HttpStatus, response.Body);' in strip_comments(read(PLUGIN / 'ObservationSend.cs'))
        and '_selfRating.Complete(envelope.RatingOffer, RatingAuthority(identity), _sessionId, result.RatingAck,' in send
        and send.endswith('finally { Volatile.Write(ref _sendBusy, 0); }')
        and ordered(method(frame, 'BuildBody'), 'plan = Plan(coreBodyBytes, nowUtc);',
                    'if (!plan.HasMeasurements) return null;', 'return MeasurementJson.InjectIntoFrame(coreBodyJson, members);')
        and launch.startswith(
            'for (var attempt = 0; attempt < 2; attempt++) { var permit = gate.Snapshot(wearValid); plan = null; var body = buildCore(); '
            'if (sender != null) body = sender.BuildBody(body, Encoding.UTF8.GetByteCount(body), attemptUtc, out plan) ?? body; '
            'var finalized = finalizeBody(body); if (Encoding.UTF8.GetByteCount(finalized) <= MeasurementFramePlanner.MaxFrameBodyBytes) body = finalized; '
            'if (Encoding.UTF8.GetByteCount(body) > maxBytes) throw new InvalidOperationException(""); '
            'request.Content = new StringContent(body, Encoding.UTF8, ""); '
            'var pending = permit.TryStart(() => http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cancellationToken)); '
            'if (pending != null) return CompleteLegacyAsync(pending, cancellationToken);')
        and ordered(legacy, 'var pending = MeasurementSender.LaunchLegacyV3(_http, request, _wearLaunch, _measurementSender,',
                    '() => SerializePermittedTelemetry(envelope, identity)', 'out measurementPlan, () => WearEvidenceValid(envelope, identity)',
                    'using (var response = await pending.ConfigureAwait(false))',
                    'if (!response.IsSuccessStatusCode) throw new HttpRequestException(',
                    'responseBody = await response.Content.ReadAsStringAsync().ConfigureAwait(false);',
                    'lock (_settingsGate) if (MeasurementAuthorityCurrent(identity)) AcknowledgeMeasurements(measurementPlan, responseBody);',
                    'catch (OperationCanceledException)',
                    'lock (_settingsGate) if (MeasurementAuthorityCurrent(identity)) MarkMeasurementAttempt(measurementPlan);')
        and authority == ('return identity != null && identity.HasAuthorization && identity.Binding.IsComplete '
                          '&& string.Equals(identity.Token, _deviceToken, StringComparison.Ordinal) '
                          '&& ObservationBindingFence.SameBinding(identity.Binding, Settings.ObservationBinding());')
        and ack.startswith('if (plan == null || !plan.HasMeasurements || _measurementOutbox == null) return; '
                           'try { var now = DateTime.UtcNow; var ack = MeasurementAckParser.Parse(responseBody, plan.Batch); '
                           'var outcome = _measurementOutbox.ApplyAck(ack, now);')
        and '_measurementOutbox.MarkAttempt(remaining, now, !stored);' in ack
        and len(re.findall(r'\bAcknowledgeMeasurements\s*\(', plugin_source)) == 2
        and len(re.findall(r'_measurementOutbox\s*\??\.\s*ApplyAck\s*\(', plugin_source)) == 1)
    check('W06', sends, 'LaunchLegacyV3 → BuildBody → gated HTTP → success/body → authority → parse/apply ACK')

    # 7. Observeren gebeurt vóór de pairing- en intervalpoort.
    try:
        observe_at = plugin_source.index("ObserveMeasurements(pluginManager, data, running, isInCar);")
        gate_at = plugin_source.index("if (central && !IsPaired)")
    except ValueError:
        observe_at = gate_at = -1
    check("W07", observe_at > 0 and gate_at > observe_at,
          "het monster wordt vóór de pairing-poort aangeboden (teken " + str(observe_at) + " < " + str(gate_at) + ")")

    # S2D source-only checks. These are not SDK/plugin execution evidence.
    raw_plugin = read(PLUGIN / "EnduranceConnectorPlugin.cs")
    host = strip_comments(read(PLUGIN / 'ObservationProducerHost.cs'))
    coordinator = class_body(strip_comments(read(PLUGIN / 'ObservationSend.cs')), 'ObservationSendCoordinator') or ''
    store = strip_comments(read(PLUGIN / 'ObservationLedgerStore.cs'))
    tick = method(plugin_source, 'DataUpdate')
    check('W08-host-callgraph', 'InitMeasurementLayer();' in method(plugin_source, 'Init')
        and ordered(init, '_observationHost = new ObservationProducerHost(',
                    'ObservationBindingFence.SameBinding(id.Binding, Settings.ObservationBinding())); _measurementPipeline = _observationHost.Pipeline;')
        and ordered(tick, 'Interlocked.Exchange(ref _sequence, -1); } if (!running && _gameWasRunning) { '
                    '_stintClock.Stop(); EndMeasurementSession(""); }', '_gameWasRunning = running;',
                    'ObserveMeasurements(pluginManager, data, running, isInCar);',
                    'await SendV3Async(envelope, endpoint, token, producerIdentity, _shutdown.Token)')
        and ('try { TelemetrySample observed = null; if (_observationHost != null) '
             '_observationHost.Observe(() => observed = BuildMeasurementSample(manager, data));') in method(plugin_source, 'ObserveMeasurements')
        and ordered(method(plugin_source, 'BuildMeasurementSample'),
                    'if (_observationHost != null) _observationHost.BindSample(sample, new ObservationLapContext(',
                    'if (sample.LineV1Enabled) { IrSdkImage.PopulateLineEvidence(sample, sdk, ReadSessionType(snapshot.SessionTypeName, channels),',
                    '} return sample;')
        and method(plugin_source, 'EndMeasurementSession').startswith(
            'if (_measurementPipeline == null) return; try { if (_observationHost != null) _observationHost.EndSession(reason);')
        and 'await _observationHost.SendAsync(' in send
        and 'await PairWithHostAsync(code, _shutdown.Token)' in method(plugin_source, 'PairAsync')
        and ordered(method(plugin_source, 'PairWithHostAsync'), 'await _observationHost.TransitionAsync(', 'await PairCoreAsync(code, cancel)')
        and ordered(method(plugin_source, 'UnpairAsync'), 'await _observationHost.TransitionAsync(', 'if (!UnpairCore())')
        and ordered(method(plugin_source, 'End'), '_observationHost.Stop()', '_observationHost.Settlement')
        and 'Pipeline = new MeasurementPipeline(legacy, ids, _samplerOptions, CaptureSummary)' in host
        and sample_route()
        and capture_route(host, coordinator, store),
        "static real Init/sample/End/send/Pair/Unpair/shutdown -> shared host -> real pipeline/capture seam")
    check("W09-lease-boundary", leased_dispatch(host, coordinator)
        and "await _plugin.UnpairAsync()" in strip_comments(read(PLUGIN / "SettingsControl.cs"))
        and "Task.WaitAll" not in raw_plugin,
        "static callback execution below the existing coordinator lease; awaited UI Unpair; nonblocking SDK End")

    # 198f572a already moved BuildBody into LaunchLegacyV3, added rejection
    # tracking and prospective upgrade, and switched the bridge to headers-read.
    # Compare against that accepted baseline, not the pre-launch S2E1 layout.
    def method_body(name):
        match = re.search(r"private async Task " + name + r"\(", raw_plugin)
        if match is None:
            return ""
        start = raw_plugin.index("{", match.start())
        depth, end = 1, start + 1
        while depth and end < len(raw_plugin):
            depth += (raw_plugin[end] == "{") - (raw_plugin[end] == "}")
            end += 1
        return raw_plugin[start:end]

    # Invert ONLY the reviewed rating and visit observers, wear validation and authorization
    # changes. The additional full pin rejects relocation of these statements.
    # Runtime counterparts: DiagnosticsTests OH60/OH61 (disabled bytes + ACK).
    changes = [
        ('body => FinalizeV3(body, pace, envelope, identity)', 'body => PitwallWire.AppendWithinBudget(PaceCaptureBuffer.AppendWithinBudget(body, pace),\n                            envelope.StopEvidence, MaxPayloadBytes)'),
        ('                        if (envelope.RatingOffer != null && !cancellationToken.IsCancellationRequested)\n                            _selfRating.Complete(envelope.RatingOffer, RatingAuthority(identity), _sessionId,\n                                SelfRatingSync.ReadAck(readinessHttpStatus, responseBody), _sendClock.ElapsedMilliseconds);\n', ''),
        ('            var visitRequest = BeginVisitRequest(identity?.Binding);\n', ''),
        ('SerializePermittedTelemetry(envelope, identity)', 'SerializePermittedTelemetry(envelope)'),
        ('out measurementPlan,\n                        () => WearEvidenceValid(envelope, identity));', 'out measurementPlan);'),
        ('                        ObserveVisitResponse(visitRequest, cancellationToken.IsCancellationRequested ? 0 : readinessHttpStatus, responseBody);\n', ''),
        ('            finally { if (readinessHttpStatus == 0) ObserveVisitResponse(visitRequest, 0, null); }\n', ''),
    ]
    for action in ('AcknowledgeMeasurements(measurementPlan, responseBody);', 'MarkMeasurementAttempt(measurementPlan);'):
        changes.append(('lock (_settingsGate)\n                    if (MeasurementAuthorityCurrent(identity)) ' + action, action))
    legacy_body = method_body("SendLegacyV3Async")
    reconstructed = legacy_body
    inserted_once = True
    for statement, previous in changes:
        if legacy_body.count(statement) != 1:
            inserted_once = False
        reconstructed = reconstructed.replace(statement, previous)
    check("W10-legacy-frozen", inserted_once
        and hashlib.sha256(reconstructed.encode()).hexdigest()
        == "4546795813ddf0fbee89958a70b38fc74716dce0fd63e511611d07a5a44b4123"
        and hashlib.sha256(legacy_body.encode()).hexdigest()
        == "15c56502351761a4cb1f414d06ae59eb029773b89318b4aee0af20165ae8e8b1"
        and hashlib.sha256(method_body("SendAsync").encode()).hexdigest()
        == "a7f3d09c5e8fcb00a4b805b94f54ad2dfc2f435c4b155486099ab4caee8fd303",
        'legacy body pinned; reversing rating/visit/wear/authority edits recovers 198f572a; bridge unchanged')

    release = (ROOT / 'release.sh').read_bytes().decode('utf-8')
    updater = ROOT / (PLUGIN.name + '.Updater')
    updater_tree = ET.fromstring(read(updater / (updater.name + '.csproj')))
    updater_sources = source_files(updater)
    linked = f'..\\{PLUGIN.name}\\UpdaterStateStore.cs'

    def scp_matches(project, names):
        lists = re.findall(r'/' + re.escape(project.name) + r'/\{([^}]+)\}', release)
        return len(lists) == 1 and sorted(lists[0].split(',')) == sorted(names + [project.name + '.csproj'])

    # Exact inverse of the additions to the 198f572a SCP list; nothing
    # outside those positions (including the updater command) may change.
    previous_release = release
    additions_present = True
    for anchor, additions in [('MeasurementOutbox.cs', 'MeasurementSplit.cs'),
                              ('TelemetrySampler.cs', 'LineMeasurement.cs'),
                              ('RawChannelReader.cs', 'SelfRatingSync.cs'),
                              ('PitVisitLearner.cs', 'PitGateTracker.cs,PitFactWire.cs,PitVisitDelivery.cs,PitVisitDeliveryWire.cs')]:
        additions_present &= previous_release.count(f',{anchor},{additions},') == 1
        previous_release = previous_release.replace(f',{anchor},{additions},', f',{anchor},', 1)

    ns = {"m": "http://schemas.microsoft.com/developer/msbuild/2003"}
    check('W11-source-inventory', additions_present and len(compile_names) == len(sources) and not missing
        and sorted(e.get('Include') for e in compile_items(updater_tree)) == sorted(updater_sources + [linked])
        and 'UpdaterStateStore.cs' in sources and scp_matches(PLUGIN, sources) and scp_matches(updater, updater_sources)
        and hashlib.sha256(previous_release.encode()).hexdigest() == 'cec31222a6f280e21aede3cb52b02840084ef85344f59d89fcea2609736a6eeb',
        f'exact source/Compile/SCP lists ({len(sources)} plugin, {len(updater_sources)} updater + store); 198f572a script outside additions (NOT executed)')
    resources = [e.attrib["Include"].replace("\\", "/") for e in tree.findall(".//m:EmbeddedResource", ns)]
    inputs = [name for name in resources if "$(Configuration)" not in name]
    required = {'Assets/plugin-icon.png', 'Assets/plugin-icon-64.png', 'Assets/wordmark.png',
                '../3SM.EnduranceConnector.Updater/bin/$(Configuration)/3SM.EnduranceConnector.Updater.exe'}
    required.update('../overlay/3SM Endurance Overlay.djson' + suffix for suffix in ('', '.metadata', '.ressources'))
    check("W12-resource-inputs", sorted(resources) == sorted(required)
        and all((PLUGIN / name).is_file() for name in inputs)
        and '/overlay' in release and '/3SM.EnduranceConnector/Assets/*' in release
        and '/3SM.EnduranceConnector.Updater/{AssemblyInfo.cs,Program.cs,3SM.EnduranceConnector.Updater.csproj}' in release,
        "all six static embedded inputs and updater source COPY tokens present; generated updater EXE/full SDK build separate OPEN gate")

    pair = raw_plugin[raw_plugin.index("private async Task<bool> PairCoreAsync("):raw_plugin.index("public Task<bool> UnpairAsync(")]
    check("W13-real-pair-commit", "lock (_settingsGate)" in pair
        and pair.index("!result.Paired") < pair.index("!IsDeviceToken(result.DeviceToken)")
        < pair.index("!IsGuid(result.DeviceId)") < pair.index("_deviceToken = Settings.CommitNewPair(")
        and "result.DeviceToken, _deviceToken, ProtectToken," in pair
        and '() => this.SaveCommonSettings("ConnectorSettings", Settings)' in pair
        and "Settings.InvalidateObservationGeneration();" in raw_plugin
        and 'Compile Include="..\\3SM.EnduranceConnector\\ConnectorSettings.cs"' in tests_csproj,
        "static validated Pair under settings gate calls SAME linked production protect/save commit; host lease checked by W08/W09/runtime")

    readiness = strip_comments(read(PLUGIN / 'ObservationReadiness.cs'))
    observer = class_body(readiness, 'ObservationReadinessTransportObserver') or ''
    visit = class_body(plugin_source, 'VisitTransport') or ''
    serialize = method(plugin_source, 'SerializePermittedTelemetry')
    check("W14-readiness-seams",
        mixed and ordered(init, '_measurementOutbox.WearLaunch = _wearLaunch;',
                '_measurementOutbox.WearSharingEnabled = () => Settings != null && Settings.TyreTelemetryEnabled;',
                '_observationReadiness = new ObservationReadinessCache(() => _readinessClock.ElapsedMilliseconds);',
                '_observationReadiness.WearConsent = () => Settings != null && Settings.ObservationOptIn && Settings.TyreTelemetryEnabled && Settings.UseCentralRelay ? _wearLaunch.ConsentEpoch : null;',
                '_observationHost = new ObservationProducerHost(_measurementOutbox, new MeasurementIdFactory(),',
                'new VisitTransport(this, new ObservationReadinessTransportObserver( new HttpObservationSendTransport(_http, 16384), _observationReadiness)),',
                'null, _observationReadiness, id =>')
        and plugin_source.count('new ObservationReadinessCache(') == 1
        and '_inner = inner;' in visit and '_inner = inner;' in observer and '_readiness = readiness;' in observer
        and 'await _inner.SendAsync(envelope, guard, cancel)' in method(visit, 'SendAsync')
        and ordered(method(observer, 'SendAsync'), '_readiness.BeginRequest(envelope.Binding,',
                    'await _inner.SendAsync(envelope, bindingGuard, cancellationToken)',
                    '_readiness.Publish(request, response.HttpStatus, response.Body);')
        and ordered(legacy, 'var readinessRequest = BeginObservationReadiness(identity);',
                    'ObserveObservationReadiness(readinessRequest, (int)response.StatusCode, responseBody);',
                    'FailObservationReadiness(readinessRequest, ObservationReadinessReasons.TransportFailure);')
        and ordered(method(plugin_source, 'BeginObservationReadiness'), 'var cache = _observationReadiness;', 'cache.BeginRequest(identity)')
        and ordered(method(plugin_source, 'ObserveObservationReadiness'), 'var cache = _observationReadiness;', 'cache.Publish(request, httpStatus, responseBody)')
        and ordered(method(plugin_source, 'FailObservationReadiness'), 'var cache = _observationReadiness;', 'cache.Fail(request, reasonCode)')
        and ordered(serialize, 'if (Settings == null || !Settings.ObservationOptIn || !Settings.UseCentralRelay || envelope.VisitConsent != _wearLaunch.VisitConsent) envelope.PitVisits = null;',
                    'if (Settings == null || !Settings.TyreTelemetryEnabled) TyrePublishGate.RemoveWear(envelope);',
                    'else if (!WearEvidenceValid(envelope, identity)) envelope.Tyres.WearEvidenceV1 = null;', 'return SerializeWithinBudget(envelope);')
        and '_observationReadiness?.WearGrantFor(identity?.Binding)' in method(plugin_source, 'WearEvidenceValid')
        and "public const long TtlMilliseconds = 60000;" in readiness
        and "class ObservationReadinessTransportObserver" in readiness
        and "MeasurementJson.DeserializeDictionary" in readiness
        and "TcpClient" not in readiness and "File." not in readiness
        and "new HttpClientHandler" not in readiness,
        "one memory-only cache feeds the legacy 202 observer and the mixed transport decorator; no POST/disk/timer/global handler")

    # Revocation moved into the leased worker. Check all three publications
    # independently: revoke before dispatch, restore only before start, commit.
    publish = 'PublishReadinessIdentity(ObservationReadinessReasons.IdentityChanged);'
    check("W15-host-readiness-predicate",
        ordered(init, 'new ObservationProducerIdentity(_deviceToken, Settings.ObservationBinding()), () => Settings.ObservationOptIn,',
                'null, _observationReadiness, id => Settings != null && Settings.UseCentralRelay '
                '&& string.Equals(id.Token, _deviceToken, StringComparison.Ordinal) '
                '&& ObservationBindingFence.SameBinding(id.Binding, Settings.ObservationBinding()));')
        and ordered(' '.join(host.split()), 'public ObservationProducerHost(',
                    'ObservationReadinessCache readiness = null, Func<ObservationProducerIdentity, bool> central = null)',
                    '_optIn = optIn ?? delegate { return false; };', '_readiness = readiness;',
                    'var fence = new ObservationBindingFence(_identity.Binding); _fence = fence; _legacy = legacy; '
                    '_central = central ?? delegate { return true; };',
                    'Coordinator = ObservationSendCoordinator.CreateLazy(fence, () => storeProvider(fence), '
                    'legacy, new OwnedTransport(this, transport), () => CurrentToken(), capabilities, options, limits); '
                    'Pipeline = new MeasurementPipeline(legacy, ids, _samplerOptions, CaptureSummary); '
                    '_legacy.Bind(ActiveBinding, SampleBinding); ' + publish)
        and len(re.findall(r'\b_legacy\s*\.\s*Bind\s*\(', host)) == 6  # four registrations, RevokeIntake and Stop
        and method(host, 'ActiveBinding') == ('var id = _identity; return id.HasAuthorization && _central(id) '
                                           '&& _fence.IsCurrent(id.Binding) ? id.BindingKey : null;')
        and method(host, 'SampleBinding') == ('var id = _identity; return id.HasAuthorization && _central(id) '
                                              '&& _fence.SampleCurrent(id.Binding) ? id.BindingKey : null;')
        and method(host, 'Eligible') == ('return !_ended && !_transitioning && ActiveBinding() != null '
                                         '&& _identity.Binding.IsComplete && _optIn() && ReceiverReady();')
        and method(host, 'SampleEligible') == ('return !_ended && !_transitioning && SampleBinding() != null '
                                               '&& _identity.Binding.IsComplete && _optIn() && ReceiverReady();')
        and method(host, 'ReceiverReady') == (
            'var cache = _readiness; if (cache == null) return _receiverReady(); var identity = _identity; '
            'if (identity == null || !identity.HasAuthorization || identity.Binding == null || !identity.Binding.IsComplete) return false; '
            'try { return cache.IsReadyFor(identity.Binding, true); } catch (Exception) { return false; }')
        and method(host, 'CanSend') == ('return !_ended && !_transitioning && expected != null && expected.HasAuthorization '
                                        '&& object.ReferenceEquals(expected, _identity) && _central(expected);')
        and method(host, 'WireLevel') == (
            'var state = _readiness?.Snapshot(); if (state == null || !state.Ready || !state.SchemaV2 '
            '|| !ObservationBindingFence.SameBinding(state.Binding, _identity.Binding)) return ObservationWireLevel.V1; '
            'return state.LineV1 ? ObservationWireLevel.Line : ObservationWireLevel.V2;')
        and method(host, 'BindSample') == (
            'if (sample == null) return; lock (_gate) { sample.ObservationPairingBinding = SampleEligible() ? _identity.Binding : null; '
            'sample.ObservationLapContext = sameTickContext; var level = sample.ObservationPairingBinding != null ? WireLevel() : ObservationWireLevel.V1; '
            'sample.ObservationSchemaVersion = level >= ObservationWireLevel.V2 ? 2 : 1; '
            'sample.LineV1Enabled = _lineAtFactoryStart != false && level == ObservationWireLevel.Line; }')
        and method(class_body(host, 'OwnedTransport') or '', 'SendAsync') == (
            'lock (_host._launch) { lock (_host._gate) { '
            'if (!ObservationBindingFence.SameBinding(envelope.Binding, _host._identity.Binding) || envelope.Token != _host._identity.Token) '
            'return Task.FromResult(ObservationTransportResponse.BindingChanged()); '
            'if (!_host.Eligible()) return Task.FromResult(ObservationTransportResponse.PermissionChanged()); '
            'var level = _host.WireLevel(); foreach (var row in envelope.Rows) '
            'if (row.Lane == ObservationAckLane.Observation && ObservationWire.Required(row.RowJson) > level) '
            'return Task.FromResult(ObservationTransportResponse.PermissionChanged()); } '
            'var task = _inner.SendAsync(envelope, guard, cancel); _host.Own(task); return task; }')
        and ordered(method(host, 'SendAsync', 'Func<string>'),
                    'lock (_gate) { if (!CanSend(expected)) return null; mixed = Eligible(); }',
                    'if (mixed) { for (var attempt = 0; attempt < 2; attempt++) { var permit = _wearLaunch?.Snapshot(wearValid); '
                    'ObservationWireLevel level; lock (_gate) { if (!CanSend(expected) || cancel.IsCancellationRequested) return result; '
                    'level = WireLevel(); } var core = buildCore(); try { result = await Coordinator.SendOnceAsync(core, endpoint, nowUtc, cancel, '
                    '() => { lock (_gate) return CanSend(expected) && Eligible(); }, finalizeBody, permit, level).ConfigureAwait(false);',
                    'if (!result.SafeToBypass && result.Status != ObservationSendStatus.LeaseTimeout) return result; } '
                    'Task send; lock (_launch) { lock (_gate) if (!CanSend(expected) || cancel.IsCancellationRequested) return result; '
                    'send = legacySend(); Own(send); } await send.ConfigureAwait(false);')
        and ordered(method(host, 'TransitionAsync'), 'await Coordinator.TransitionAsync(token => {',
                    'var callback = Task.Run(() => CommitIdentityAsync(commit, token, () => {',
                    '_transitioning = true; Own(callback); return callback;')
        and method(host, 'CommitIdentityAsync') == (
                    'try { lock (_gate) { if (_ended || cancel.IsCancellationRequested) return ObservationPairCommit.Failed(""); '
                    'var previous = _identity; RevokeIntake(); _identity = new ObservationProducerIdentity(null, null); ' + publish + ' '
                    'if (!tryStart()) { if (!_ended) { _identity = previous; _legacy.Bind(ActiveBinding, SampleBinding); ' + publish +
                    ' } return ObservationPairCommit.Failed(""); } } var identity = await commit(cancel).ConfigureAwait(false); '
                    'if (identity == null) return ObservationPairCommit.Failed(""); lock (_gate) { '
                    '_identity = identity; if (!_ended) _legacy.Bind(ActiveBinding, SampleBinding); ' + publish +
                    ' } return ObservationPairCommit.CommittedWith(identity.Binding); } finally { lock (_gate) _transitioning = false; }')
        and ordered(method(host, 'ObserveIngestAsync'),
                    'await Coordinator.TransitionAsync(token => { lock (_launch) lock (_gate) { '
                    'if (!CanSend(expected) || token.IsCancellationRequested || !_optIn() || !_readiness.CanUpgrade(request, status, body)) '
                    'return Task.FromResult(ObservationPairCommit.Failed("")); _transitioning = true; try { '
                    'if (!_legacy.PrepareFreshGeneration()) return Task.FromResult(ObservationPairCommit.Failed("")); '
                    'var upgraded = durableUpgrade(expected); if (upgraded == null) return Task.FromResult(ObservationPairCommit.Failed("")); '
                    'RevokeIntake(); _identity = upgraded; _legacy.Bind(ActiveBinding, SampleBinding); '
                    'if (!string.Equals(expected.Token, upgraded.Token, StringComparison.Ordinal) '
                    '|| !_readiness.TryCarryAfterUpgrade(request, upgraded)) ' + publish +
                    ' return Task.FromResult(ObservationPairCommit.CommittedWith(upgraded.Binding));')
        and 'cache.SetCurrentIdentity(identity.Binding, identity.HasAuthorization, reasonCode)' in method(host, 'PublishReadinessIdentity')
        and method(host, 'Stop').startswith(
            'lock (_launch) lock (_gate) { if (_ended) return; _intakeStopped = true; '
            'InvalidateReadinessLifetime(ObservationReadinessReasons.HostStopped); RevokeCapture(); '
            'SettleRevokedClaim(); Pipeline.End(""); _legacy.Bind(null); _operations++; _ended = true;')
        and 'cache.InvalidateLifetime(reasonCode)' in method(host, 'InvalidateReadinessLifetime')
        and "lock (_settingsGate)" not in readiness
        and "IObservationSendTransport" in readiness,
        "binding-aware provider replaces the constant false; host gate -> cache lock only; old host API preserved")

    print("SUMMARY PASS=" + str(passed) + " FAIL=" + str(failed))
    return 0 if failed == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
