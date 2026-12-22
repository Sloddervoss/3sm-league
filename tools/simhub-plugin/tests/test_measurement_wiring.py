"""Offline mutation tests: run the real CLI against disposable source copies."""
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MAIN = '3SM.EnduranceConnector'
UP = MAIN + '.Updater'
DIAG = MAIN + '.DiagnosticsTests'
PLUGIN = MAIN + '/EnduranceConnectorPlugin.cs'
HOST = MAIN + '/ObservationProducerHost.cs'
SEND = MAIN + '/ObservationSend.cs'
FRAME = MAIN + '/MeasurementFrame.cs'
OUTBOX = MAIN + '/MeasurementOutbox.cs'
PIPELINE = MAIN + '/MeasurementPipeline.cs'
LEDGER = MAIN + '/ObservationLedger.cs'
SCRIPT = 'check-measurement-wiring.py'


class Wiring(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        scratch = tempfile.TemporaryDirectory()
        cls.addClassCleanup(scratch.cleanup)
        cls.root = Path(scratch.name)
        for name in (MAIN, UP, DIAG, 'overlay'):
            shutil.copytree(ROOT / name, cls.root / name, ignore=shutil.ignore_patterns('bin', 'obj'))
        for name in (SCRIPT, 'release.sh'):
            shutil.copyfile(ROOT / name, cls.root / name)

    def gate(self, expected=None):
        proc = subprocess.run([sys.executable, SCRIPT], cwd=self.root, capture_output=True, text=True, timeout=15)
        self.assertEqual(proc.returncode, int(expected is not None), proc.stdout + proc.stderr)
        if expected:
            self.assertIn('FAIL ' + expected + ' ', proc.stdout, proc.stderr)
        else:
            self.assertIn('SUMMARY PASS=19 FAIL=0', proc.stdout)

    def test_baseline(self):
        self.gate()

    def test_mutations(self):
        self.gate()  # A red baseline can never count as a killed mutant.
        for check, file, before, after in [
            ('W03-_measurementOutbox', OUTBOX, 'internal bool PrepareFreshGeneration(', 'private bool PrepareFreshGeneration('),
            ('W03-_measurementOutbox', OUTBOX, 'internal WearLaunchGate WearLaunch', 'private WearLaunchGate WearLaunch'),
            ('W03-_observationHost', PLUGIN, 'host?.Snapshot()', 'host?.Unknown()'),
            ('W03-_observationHost', PLUGIN, 'var host = _observationHost;', 'var host = _observationHost; var copy = host;'),
            ('W03-_observationHost', PLUGIN, '_observationHost?.Snapshot()', '_observationHost?.Missing()'),
            ('W03-_measurementSender', PLUGIN, '_wearLaunch, _measurementSender,', '_wearLaunch, null,'),
            ('W03-_measurementSender', FRAME, 'sender.BuildBody(body,', 'sender.Unknown(body,'),
            ('W03-_measurementSender', FRAME, 'internal static Task<HttpResponseMessage> LaunchLegacyV3', 'private static Task<HttpResponseMessage> LaunchLegacyV3'),
            ('W06', PLUGIN, 'try { return SerializePermittedTelemetry(envelope, identity); }', 'try { return SerializeWithinBudget(envelope); }'),
            ('W06', PLUGIN, '}, endpoint, identity, attemptUtc,', '}, endpoint, null, attemptUtc,'),
            ('W06', FRAME, 'body = finalized;', 'body = buildCore();'),
            ('W06', PLUGIN, '_selfRating.Capture(RatingAuthority(producerIdentity)', '_selfRating.Capture(null'),
            ('W06', PLUGIN, 'ReadRatingSdk, _sendClock.ElapsedMilliseconds)', 'null, _sendClock.ElapsedMilliseconds)'),
            ('W06', PLUGIN, 'return _irSdk?.RatingSnapshot();', 'return null;'),
            ('W06', PLUGIN, '_selfRating.Append(normal,', '_selfRating.Append(body,'),
            ('W06', SEND, 'result.RatingAck = SelfRatingSync.ReadAck', 'result.RatingAck = Other.ReadAck'),
            ('W06', PLUGIN, 'var ack = MeasurementAckParser.Parse(responseBody, plan.Batch);', 'return; var ack = MeasurementAckParser.Parse(responseBody, plan.Batch);'),
            ('W08-host-callgraph', PLUGIN, 'if (_observationHost != null) _observationHost.Observe(', 'if (_observationHost == null) _observationHost.Observe('),
            ('W08-host-callgraph', PLUGIN, 'IrSdkImage.PopulateLineEvidence(sample,', 'IrSdkImage.PopulateLineEvidence(null,'),
            ('W15-host-readiness-predicate', HOST, '_fence.IsCurrent(id.Binding)\n                ? id.BindingKey : null;', '_fence.IsCurrent(id.Binding) ? null : null;'),
            ('W15-host-readiness-predicate', HOST, '_fence.SampleCurrent(id.Binding)\n                ? id.BindingKey : null;', '_fence.SampleCurrent(id.Binding) ? null : null;'),
            ('W15-host-readiness-predicate', HOST, '_fence.IsCurrent(id.Binding)', '_fence.SampleCurrent(id.Binding)'),
            ('W15-host-readiness-predicate', HOST, '_fence.SampleCurrent(id.Binding)', '_fence.IsCurrent(id.Binding)'),
            ('W15-host-readiness-predicate', HOST, '_central(id) && _fence.SampleCurrent', '_fence.SampleCurrent'),
            ('W15-host-readiness-predicate', HOST, 'CaptureSummary);\n            _legacy.Bind(ActiveBinding, SampleBinding);', 'CaptureSummary); _legacy.Bind(ActiveBinding);'),
            ('W15-host-readiness-predicate', HOST, '_identity = upgraded;\n                                _legacy.Bind(ActiveBinding, SampleBinding);', '_identity = upgraded; _legacy.Bind(SampleBinding, ActiveBinding);'),
            ('W15-host-readiness-predicate', HOST, '_identity = previous;\n                            _legacy.Bind(ActiveBinding, SampleBinding);', '_identity = previous; _legacy.Bind(ActiveBinding);'),
            ('W15-host-readiness-predicate', HOST, 'if (!_ended) _legacy.Bind(ActiveBinding, SampleBinding);', 'if (!_ended) _legacy.Bind(ActiveBinding);'),
            ('W08-host-callgraph', HOST, '_legacy.Bind(null);\n            Pipeline.DiscardSegment();', 'Pipeline.DiscardSegment();'),
            ('W15-host-readiness-predicate', HOST, '_legacy.Bind(null);\n                _operations++;', '_legacy.Bind(ActiveBinding); _operations++;'),
            ('W08-host-callgraph', HOST, 'if (SampleBinding() != null) return true;', 'if (ActiveBinding() != null) return true;'),
            ('W08-host-callgraph', HOST, '_readiness != null && SampleEligible()', '_readiness != null && Eligible()'),
            ('W08-host-callgraph', HOST, 'ObservationCaptureEnabled = SampleEligible();', 'ObservationCaptureEnabled = Eligible();'),
            ('W08-host-callgraph', HOST, 'if (!Eligible()) return false;', 'if (!SampleEligible()) return false;'),
            ('W08-host-callgraph', PIPELINE, 'var binding = _outbox.SampleBinding;', 'var binding = _outbox.ActiveBinding;'),
            ('W08-host-callgraph', PIPELINE, '_captureBinding = _outbox.ActiveBinding;', '_captureBinding = _outbox.SampleBinding;'),
            ('W08-host-callgraph', PIPELINE, '_captureBinding != _outbox.ActiveBinding', '_captureBinding != _outbox.SampleBinding'),
            ('W08-host-callgraph', OUTBOX, '_authority = authority;', '_authority = sampleAuthority;'),
            ('W08-host-callgraph', OUTBOX, 'authority == null ? null : sampleAuthority;', 'authority == null ? _sampleAuthority : sampleAuthority;'),
            ('W08-host-callgraph', OUTBOX, '(_sampleAuthority ?? _authority)', '(_authority ?? _sampleAuthority)'),
            ('W08-host-callgraph', OUTBOX, '_authority == null ? null : _authority();', '_sampleAuthority?.Invoke();'),
            ('W08-host-callgraph', OUTBOX, 'fence.TryExecuteIfCurrent(expected, feedback)', 'fence.SampleCurrent(expected)'),
            ('W08-host-callgraph', LEDGER, 'lock (_publication) { return SameBinding(_current, expected); }', 'lock (_gate) { return SameBinding(_current, expected); }'),
            ('W08-host-callgraph', LEDGER, 'lock (_gate) { return SameBinding(_current, expected); }', 'lock (_publication) { return SameBinding(_current, expected); }'),
            ('W08-host-callgraph', LEDGER, 'lock (_gate) { lock (_publication) { _current = next; } }', 'lock (_gate) { _current = next; }'),
            ('W08-host-callgraph', LEDGER, 'lock (_gate) { lock (_publication) { _current = next; } }', 'lock (_publication) { _current = next; }'),
            ('W08-host-callgraph', LEDGER, 'lock (_gate)\n            {\n                if (!SameBinding(_current, expected)) return false;', 'lock (_publication) { if (!SameBinding(_current, expected)) return false;'),
            ('W15-host-readiness-predicate', HOST, 'sample.LineV1Enabled = _lineAtFactoryStart != false && level == ObservationWireLevel.Line;', 'sample.LineV1Enabled = false;'),
            ('W06', FRAME, 'body = sender.BuildBody(', '// body = sender.BuildBody('),
            ('W06', FRAME, 'return MeasurementJson.InjectIntoFrame(coreBodyJson, members);', 'return coreBodyJson;'),
            ('W06', PLUGIN, 'var pending = MeasurementSender.LaunchLegacyV3(', 'AcknowledgeMeasurements(measurementPlan, responseBody); var pending = MeasurementSender.LaunchLegacyV3('),
            ('W06', FRAME, 'permit.TryStart(() => http.SendAsync', 'Bypass(() => http.SendAsync'),
            ('W06', PLUGIN, 'if (!response.IsSuccessStatusCode) throw new HttpRequestException("relay HTTP " + (int)response.StatusCode);\n                        // Alleen', 'if (false) throw new Exception();\n                        // Alleen'),
            ('W06', PLUGIN, 'responseBody = await response.Content.ReadAsStringAsync()', 'responseBody = ""; // await response.Content.ReadAsStringAsync()'),
            ('W06', PLUGIN, 'if (MeasurementAuthorityCurrent(identity)) AcknowledgeMeasurements', 'if (true) AcknowledgeMeasurements'),
            ('W06', PLUGIN, 'SameBinding(identity.Binding, Settings.ObservationBinding());', 'SameBinding(identity.Binding, identity.Binding);'),
            ('W06', PLUGIN, 'var ack = MeasurementAckParser.Parse(responseBody, plan.Batch);', '_measurementOutbox.ApplyAck(null, now); var ack = MeasurementAckParser.Parse(responseBody, plan.Batch);'),
            ('W08-host-callgraph', PLUGIN, '_measurementPipeline = _observationHost.Pipeline;', '_measurementPipeline = null;'),
            ('W08-host-callgraph', PLUGIN, 'if (!running && _gameWasRunning)', 'if (!running && _gameWasRunning && Volatile.Read(ref _pairingBusy) == 0)'),
            ('W08-host-callgraph', PLUGIN, 'if (_observationHost != null) _observationHost.EndSession(reason);', 'if (_observationHost == null) _observationHost.EndSession(reason);'),
            # A queued transition suspends only retry, not settlement or session closure.
            ('W08-host-callgraph', HOST, 'if (!_transitioning) RetryPending();', 'RetryPending();'),
            ('W08-host-callgraph', HOST, 'if (!_transitioning) RetryPending();', ''),
            ('W08-host-callgraph', HOST, 'if (!_transitioning) RetryPending();', 'if (_transitioning) return; RetryPending();'),
            ('W08-host-callgraph', HOST, 'if (!_transitioning) RetryPending();', 'if (!_transitioning) RetryPending(); else RevokeCapture();'),
            ('W08-host-callgraph', HOST, 'RetryPending();\n                SettleRevokedClaim();', 'SettleRevokedClaim();'),
            ('W08-host-callgraph', HOST, 'SettleRevokedClaim();\n                Pipeline.End(reason);', 'Pipeline.End(reason);'),
            ('W08-host-callgraph', HOST, 'Pipeline.End(reason);', ''),
            ('W08-host-callgraph', HOST, 'if (_pending != null || _captureBlocked)', 'if (_captureBlocked)'),
            ('W08-host-callgraph', HOST, 'RevokeCapture();\n            _legacy.Bind(null);', '_legacy.Bind(null);'),
            ('W08-host-callgraph', HOST, 'if (_pending != null) _captureBlocked = true;', ''),
            ('W08-host-callgraph', HOST, 'if (_intakeStopped || _ended || _transitioning)', 'if (_intakeStopped || _ended)'),
            ('W09-lease-boundary', SEND, 'task = commit(linked.Token);', 'ReleaseLease(); task = commit(linked.Token);'),
            ('W09-lease-boundary', SEND, 'ownershipHandedOff = true;', 'ownershipHandedOff = false;'),
            ('W09-lease-boundary', SEND, 'CompleteTransitionAfterTimeout(task, linked);', 'FinishPair();'),
            ('W09-lease-boundary', SEND, 'if (!ownershipHandedOff)\n', 'if (ownershipHandedOff)\n'),
            ('W09-lease-boundary', SEND, 'if (!ownershipHandedOff) EndOperation();', 'EndOperation();'),
            ('W09-lease-boundary', SEND, 'FinishPair();\n                    EndOperation();', 'EndOperation();'),
            ('W15-host-readiness-predicate', HOST, 'level = WireLevel();\n                        }', 'level = ObservationWireLevel.Line;\n                        }'),
            ('W15-host-readiness-predicate', HOST, 'return state.LineV1 ? ObservationWireLevel.Line : ObservationWireLevel.V2;', 'return ObservationWireLevel.Line;'),
            ('W15-host-readiness-predicate', HOST, 'if (!CanSend(expected) || token.IsCancellationRequested\n                                || !_optIn() || !_readiness.CanUpgrade(request, status, body))', 'if (!CanSend(expected) || token.IsCancellationRequested\n                                || !_optIn() || !_readiness.CanUpgrade(request, status, body)) {} else'),
            ('W15-host-readiness-predicate', HOST, 'if (!_legacy.PrepareFreshGeneration())', 'if (false)'),
            ('W15-host-readiness-predicate', HOST, 'return Task.FromResult(ObservationPairCommit.Failed("legacy_epoch_unproven"));', '{}'),
            ('W08-host-callgraph', PLUGIN, 'observed = BuildMeasurementSample(manager, data)', 'observed = null'),
            ('W08-host-callgraph', PLUGIN, '_observationHost.TransitionAsync(cancel =>', '_observationHost.Bypass(cancel =>'),
            ('W08-host-callgraph', PLUGIN, '_observationHost.TransitionAsync(async cancel =>', '_observationHost.Bypass(async cancel =>'),
            ('W08-host-callgraph', HOST, 'RetryPending();\n                Pipeline.Observe(sample);', 'Pipeline.Observe(sample); RetryPending();'),
            ('W08-host-callgraph', HOST, 'Coordinator.CaptureFromHost(this, candidate, consent, out result)', 'Coordinator.TryCapture(candidate, out result)'),
            ('W08-host-callgraph', HOST, 'Coordinator.CaptureFromHost(this, _pending, _pendingConsent, out result, out var pairingBusy)', 'Coordinator.CaptureFromHost(this, _pending, _consentEpoch, out result, out var pairingBusy)'),
            ('W08-host-callgraph', HOST, 'out result, out var pairingBusy)', 'out result)'),
            ('W08-host-callgraph', HOST, 'if (!pairingBusy || _retryDecision == null) _captureBlocked = true;', '_captureBlocked = true;'),
            ('W08-host-callgraph', HOST, 'if (!pairingBusy || _retryDecision == null)', 'if (!pairingBusy)'),
            ('W08-host-callgraph', HOST, 'if (!pairingBusy || _retryDecision == null)', 'if (_retryDecision == null)'),
            ('W08-host-callgraph', HOST, 'ObservationLedgerCaptureStatus.NotCommitted ? result : null;', 'ObservationLedgerCaptureStatus.RefusedQuota ? result : null;'),
            ('W08-host-callgraph', HOST, 'if (result.Status != ObservationLedgerCaptureStatus.NotCommitted)', 'if (false)'),
            ('W08-host-callgraph', HOST, '_captureBlocked = false;\n                LastCaptureDiagnostic = "capture_not_admitted";', '_captureBlocked = true;'),
            ('W08-host-callgraph', HOST, 'if (Eligible()) return ReferenceEquals(consent, _consentEpoch)', 'if (true) return ReferenceEquals(consent, _consentEpoch)'),
            ('W08-host-callgraph', SEND, 'CaptureFromHost(host, candidate, consent, out result, out _)', 'CaptureFromHost(host, candidate, null, out result, out _)'),
            ('W08-host-callgraph', SEND, 'object consent, out ObservationLedgerCaptureResult result)', 'object consent, out ObservationLedgerCaptureResult result, int unused = 0)'),
            ('W08-host-callgraph', SEND, 'object consent, out ObservationLedgerCaptureResult result, out bool pairingBusy)', 'object consent, out ObservationLedgerCaptureResult result, ref bool pairingBusy)'),
            ('W08-host-callgraph', SEND, 'CaptureLocal(candidate, out result, null, host, consent, out pairingBusy)', 'CaptureLocal(candidate, out result, null, null, null, out pairingBusy)'),
            ('W08-host-callgraph', SEND, 'null, host, consent, out pairingBusy);', 'null, host, consent, out _);'),
            ('W08-host-callgraph', SEND, 'pairingBusy = false;', 'pairingBusy = true;'),
            ('W08-host-callgraph', SEND, 'if (_pairing) { pairingBusy = true; return false; }\n                    if (!EnsureLedgerLocal())', 'if (_pairing) return false;\n                    if (!EnsureLedgerLocal())'),
            ('W08-host-callgraph', SEND, 'if (_pairing) { pairingBusy = true; return false; }\n                    // Store.Capture', 'if (_pairing) return false;\n                    // Store.Capture'),
            ('W08-host-callgraph', SEND, 'if (!EnsureLedgerLocal()) return false;', 'if (!EnsureLedgerLocal()) { pairingBusy = true; return false; }'),
            ('W08-host-callgraph', MAIN + '/ObservationSend.cs', '|| (host != null && !host.CaptureAllowed(this, candidate, consent))', ''),
            ('W08-host-callgraph', MAIN + '/ObservationSend.cs', 'if (host != null && !host.CaptureAllowed(this, candidate, consent)) return false;', ''),
            ('W08-host-callgraph', MAIN + '/ObservationSend.cs', '_ledger.CaptureChecked(candidate, host, consent)', '_ledger.Capture(candidate)'),
            ('W08-host-callgraph', MAIN + '/ObservationLedgerStore.cs', 'if (host != null && !host.CaptureStillReady(candidate, consent)) return null;', ''),
            ('W08-host-callgraph', HOST, '_readiness.AllowsCapture(_pendingEpoch, _pending.Binding, _pendingWire)', 'true'),
            ('W08-host-callgraph', HOST, 'if (_retryDecision != null) RevokeCapture();\n                return false;', 'return true;'),
            ('W08-host-callgraph', HOST, 'if (_retryDecision != null) RevokeCapture();\n            return false;', 'return true;'),
            ('W09-lease-boundary', MAIN + '/ObservationSend.cs', 'lock (_admission) _pairing = true;', 'commit(linked.Token); lock (_admission) _pairing = true;'),
            ('W09-lease-boundary', MAIN + '/ObservationSend.cs', 'task = commit(linked.Token);', 'task = commit(CancellationToken.None);'),
            ('W09-lease-boundary', MAIN + '/SettingsControl.cs', 'await _plugin.UnpairAsync()', '_plugin.UnpairAsync()'),
            ('W09-lease-boundary', PLUGIN, '_observationHost.Stop();', 'Task.WaitAll(); _observationHost.Stop();'),
            ('W09-lease-boundary', HOST, 'var result = await Coordinator.TransitionAsync(token =>', 'var result = await Bypass(token =>'),
            ('W09-lease-boundary', HOST, 'dispatch = token;\n                        lock (_launch)', 'dispatch = token;'),
            ('W09-lease-boundary', HOST, 'Task.Run(() => CommitIdentityAsync(commit, token, () =>', 'Task.Run(() => CommitIdentityAsync(commit, cancel, () =>'),
            ('W09-lease-boundary', HOST, 'Own(callback);', 'return callback; Own(callback);'),
            ('W09-lease-boundary', HOST, 'if (!tryStart())', 'if (false)'),
            ('W09-lease-boundary', HOST, 'var identity = await commit(cancel)', 'var identity = await commit(CancellationToken.None)'),
            ('W15-host-readiness-predicate', HOST, '_identity = new ObservationProducerIdentity(null, null);\n                    PublishReadinessIdentity(ObservationReadinessReasons.IdentityChanged);', 'PublishReadinessIdentity(ObservationReadinessReasons.IdentityChanged); _identity = new ObservationProducerIdentity(null, null);'),
            ('W15-host-readiness-predicate', HOST, '_identity = previous;', '_identity = null;'),
            ('W15-host-readiness-predicate', HOST, 'if (!_ended) _legacy.Bind(ActiveBinding, SampleBinding);\n                    PublishReadinessIdentity(ObservationReadinessReasons.IdentityChanged);', 'if (!_ended) _legacy.Bind(ActiveBinding, SampleBinding);'),
            ('W15-host-readiness-predicate', HOST, '|| !_readiness.TryCarryAfterUpgrade(request, upgraded)', '|| false'),
            ('W15-host-readiness-predicate', HOST, 'PublishReadinessIdentity(ObservationReadinessReasons.IdentityChanged);\n                                return Task.FromResult', 'return Task.FromResult'),
            ('W15-host-readiness-predicate', HOST, 'return CanSend(expected) && Eligible();', 'return CanSend(expected);'),
            ('W15-host-readiness-predicate', HOST, 'lock (_gate) if (!CanSend(expected) || cancel.IsCancellationRequested) return result;', ''),
            ('W15-host-readiness-predicate', HOST, 'send = legacySend();', 'send = Task.CompletedTask;'),
            ('W15-host-readiness-predicate', HOST, 'InvalidateReadinessLifetime(ObservationReadinessReasons.HostStopped);', ''),
            ('W10-legacy-frozen', PLUGIN, 'var visitRequest = BeginVisitRequest(identity?.Binding);', 'var visitRequest = BeginVisitRequest(null);'),
            ('W10-legacy-frozen', PLUGIN, 'var readinessRequest = BeginObservationReadiness(identity);', 'var readinessRequest = BeginObservationReadiness(null);'),
            ('W10-legacy-frozen', PLUGIN, 'var body = Serialize(envelope, typeof(TelemetryEnvelope));', 'var body = "";'),
            ('W11-source-inventory', 'release.sh', ',MeasurementSplit.cs,', ','),
            ('W11-source-inventory', 'release.sh', ',MeasurementSplit.cs,', ',MeasurementSplit.cs,MeasurementSplit.cs,'),
            ('W11-source-inventory', 'release.sh', ',MeasurementSplit.cs,', ',MeasurementSplit.cs,Extra.cs,'),
            ('W11-source-inventory', 'release.sh', 'ASSEMBLY=', 'OTHER='),
            ('W11-source-inventory', UP + '/' + UP + '.csproj', 'UpdaterStateStore.cs', 'Missing.cs'),
            ('W11-source-inventory', MAIN + '/' + MAIN + '.csproj', '<Compile Include="LineMeasurement.cs"', '<None Include="LineMeasurement.cs"'),
            ('W11-source-inventory', MAIN + '/' + MAIN + '.csproj', '<Compile Include="LineMeasurement.cs"', '<Compile Condition="false" Include="LineMeasurement.cs"'),
            ('W12-resource-inputs', MAIN + '/' + MAIN + '.csproj', '<EmbeddedResource Include="Assets\\plugin-icon-64.png"', '<EmbeddedResource Include="Assets\\plugin-icon.png"'),
            ('W02', DIAG + '/' + DIAG + '.csproj', '\\PitFactWire.cs"', '\\NotPitFactWire.cs"'),
            ('W14-readiness-seams', PLUGIN, 'new VisitTransport(this,', 'new OtherTransport(this,'),
            ('W14-readiness-seams', PLUGIN, 'await _inner.SendAsync(envelope, guard, cancel)', 'await _inner.SendAsync(envelope, null, cancel)'),
            ('W14-readiness-seams', PLUGIN, 'envelope.VisitConsent != _wearLaunch.VisitConsent', 'false'),
            ('W14-readiness-seams', MAIN + '/ObservationReadiness.cs', '_readiness.Publish(request, response.HttpStatus, response.Body);', 'return response;'),
            ('W14-readiness-seams', PLUGIN, 'null, _observationReadiness,', 'null, null,'),
            ('W14-readiness-seams', PLUGIN, '&& Settings.TyreTelemetryEnabled && Settings.UseCentralRelay ?', '&& Settings.UseCentralRelay ?'),
            ('W15-host-readiness-predicate', HOST, '&& ActiveBinding() != null\n                && _identity.Binding.IsComplete && _optIn() && ReceiverReady();', '&& ActiveBinding() != null && _identity.Binding.IsComplete && ReceiverReady();'),
            ('W15-host-readiness-predicate', HOST, '&& SampleBinding() != null\n                && _identity.Binding.IsComplete && _optIn() && ReceiverReady();', '&& SampleBinding() != null && _identity.Binding.IsComplete && ReceiverReady();'),
            ('W15-host-readiness-predicate', HOST, '&& SampleBinding() != null', '&& ActiveBinding() != null'),
            ('W15-host-readiness-predicate', HOST, 'mixed = Eligible();', 'mixed = SampleEligible();'),
            ('W15-host-readiness-predicate', HOST, '&& _central(expected);', ';'),
            ('W15-host-readiness-predicate', HOST, 'if (!_host.Eligible())', 'if (false)'),
            ('W15-host-readiness-predicate', HOST, 'Func<ObservationProducerIdentity, bool> central = null)', 'Func<ObservationProducerIdentity, bool> central)'),
            ('W15-host-readiness-predicate', HOST, 'sample.ObservationPairingBinding = SampleEligible() ? _identity.Binding : null;', 'sample.ObservationPairingBinding = _identity.Binding;'),
            ('W15-host-readiness-predicate', HOST, 'sample.ObservationPairingBinding = SampleEligible()', 'sample.ObservationPairingBinding = Eligible()'),
            ('W15-host-readiness-predicate', HOST, 'cache.IsReadyFor(identity.Binding, true)', 'true'),
            ('W15-host-readiness-predicate', PLUGIN, 'id => Settings != null && Settings.UseCentralRelay', 'id => Settings != null'),
        ]:
            with self.subTest(check=check, before=before):
                path = self.root / file
                source = path.read_text(encoding='utf-8')
                self.assertEqual(source.count(before), 1, before)
                try:
                    path.write_text(source.replace(before, after), encoding='utf-8')
                    self.gate(check)
                    print('REJECTED', check, before.splitlines()[0])
                finally:
                    path.write_text(source, encoding='utf-8')
        self.gate()


if __name__ == '__main__':
    unittest.main()
