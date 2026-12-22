using System;
using System.Collections.Generic;
using System.Threading;
using System.Threading.Tasks;

namespace ThreeSM.EnduranceConnector
{
    /// <summary>One memory-only authorization snapshot. Driver identity is never an account.</summary>
    public sealed class ObservationProducerIdentity
    {
        public ObservationProducerIdentity(string token, ObservationPairingBinding binding)
        {
            Token = token;
            Binding = binding ?? new ObservationPairingBinding(null, null, 0, false);
            // Only immutable identity data. ActiveBinding still checks current authority
            // and the live fence every time, including calls under the outbox gate.
            HasAuthorization = !string.IsNullOrWhiteSpace(Token)
                && ObservationRules.IsUuid(Binding.CaptureDeviceId) && ObservationRules.IsUuid(Binding.CaptureOwnerUserId);
            BindingKey = MeasurementOutbox.BindingKey(Binding);
        }
        // Opaque per-pair scope: a short-lived grant must not retain an old token.
        internal readonly object RatingScope = new object();
        internal string Token { get; private set; }
        public ObservationPairingBinding Binding { get; private set; }
        public bool HasAuthorization { get; }
        internal string BindingKey { get; }
    }

    /// <summary>
    /// SDK-free producer owner used by the plugin, not a second sampling/send implementation.
    /// One coordinator, fence and lazy real store survive runtime kill/readiness changes.
    /// No storage is obtained by construction, pairing, disabled capture/send or disposal.
    /// </summary>
    public sealed class ObservationProducerHost : IDisposable
    {
        private readonly object _gate = new object();
        private readonly Func<bool> _optIn;
        private readonly Func<bool> _receiverReady;
        private readonly ObservationReadinessCache _readiness;
        // Scoped to the synchronous factory under _gate. A late grant cannot backfill this tick.
        private bool? _lineAtFactoryStart;
        private readonly Func<DateTime> _clock;
        private readonly MeasurementIdFactory _ids;
        private readonly SamplerOptions _samplerOptions = new SamplerOptions();
        private readonly CancellationTokenSource _shutdown = new CancellationTokenSource();
        private readonly HashSet<Task> _owned = new HashSet<Task>();
        private readonly TaskCompletionSource<bool> _settled = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        private volatile ObservationProducerIdentity _identity;
        private readonly MeasurementOutbox _legacy;
        private readonly ObservationBindingFence _fence;
        private readonly Func<ObservationProducerIdentity, bool> _central;
        private ObservationLedgerCandidate _pending;
        private ObservationLedgerCaptureResult _retryDecision;
        private object _pendingEpoch;
        private ObservationWireLevel _pendingWire;
        private object _consentEpoch = new object();
        private object _pendingConsent;
        // Launch -> host -> admission -> store -> fence. Never await inside a monitor.
        // Only synchronous invocation and registration, never transport completion.
        private readonly object _launch = new object();
        private bool _captureBlocked;
        private readonly WearLaunchGate _wearLaunch;
        private bool _intakeStopped;
        private bool _ended;
        private bool _transitioning;
        private int _operations;

        public ObservationProducerHost(MeasurementOutbox legacy, MeasurementIdFactory ids,
            ObservationProducerIdentity identity, Func<bool> optIn, Func<bool> receiverReady,
            Func<ObservationBindingFence, ObservationLedgerStore> storeProvider,
            IObservationSendTransport transport, Func<string> capabilities, MeasurementLimits limits,
            Func<DateTime> clock, ObservationSendOptions bounds = null,
            ObservationReadinessCache readiness = null, Func<ObservationProducerIdentity, bool> central = null)
        {
            if (storeProvider == null) throw new ArgumentNullException("storeProvider");
            _wearLaunch = legacy?.WearLaunch;
            _ids = ids ?? throw new ArgumentNullException("ids");
            _identity = identity ?? new ObservationProducerIdentity(null, null);
            _optIn = optIn ?? delegate { return false; };
            _receiverReady = receiverReady ?? delegate { return false; };
            _readiness = readiness;
            _clock = clock ?? delegate { return DateTime.UtcNow; };
            var fence = new ObservationBindingFence(_identity.Binding);
            _fence = fence;
            _legacy = legacy;
            _central = central ?? delegate { return true; };
            var options = (bounds ?? new ObservationSendOptions()).Normalized();
            // Immutable coordinator capability, NOT runtime activation. Host gates every operation.
            options.Enabled = true;
            Coordinator = ObservationSendCoordinator.CreateLazy(fence, () => storeProvider(fence),
                legacy, new OwnedTransport(this, transport), () => CurrentToken(), capabilities, options, limits);
            Pipeline = new MeasurementPipeline(legacy, ids, _samplerOptions, CaptureSummary);
            _legacy.Bind(ActiveBinding, SampleBinding);
            // Constructor-time identity is the first trusted binding; it arms nothing.
            PublishReadinessIdentity(ObservationReadinessReasons.IdentityChanged);
        }

        internal ObservationSendCoordinator Coordinator { get; private set; }
        public MeasurementPipeline Pipeline { get; private set; }
        public string LastCaptureDiagnostic { get; private set; }
        public Task Settlement { get { return _settled.Task; } }
        public ObservationLedgerCandidate PendingCandidate { get { lock (_gate) return _pending; } }
        // Immutable snapshot; callers holding settings must not invert host -> settings.
        public ObservationProducerIdentity Snapshot() { return _identity; }

        // Lock order: host -> outbox -> fence. This authority also runs under
        // the outbox alone: never take the host/settings gate here or in _central.
        private string ActiveBinding()
        {
            var id = _identity;
            return id.HasAuthorization && _central(id) && _fence.IsCurrent(id.Binding)
                ? id.BindingKey : null;
        }

        private string SampleBinding()
        {
            var id = _identity;
            return id.HasAuthorization && _central(id) && _fence.SampleCurrent(id.Binding)
                ? id.BindingKey : null;
        }

        private void RevokeIntake()
        {
            RevokeCapture();
            _legacy.Bind(null);
            Pipeline.DiscardSegment();
        }

        private void RevokeCapture()
        {
            _consentEpoch = new object();
            if (_pending != null) _captureBlocked = true;
        }

        internal void ChangeSettings(Action change)
        {
            lock (_launch)
            lock (_gate)
            {
                var previous = _legacy.ActiveBinding;
                try { change(); }
                finally
                {
                    var changed = previous != _legacy.ActiveBinding;
                    if (changed) Pipeline.DiscardSegment();
                    if (changed || !_optIn() || ActiveBinding() == null) RevokeCapture();
                }
            }
        }
        // Only the exact identity used for an authenticated successful HTTP ingest may
        // trigger this prospective transition. No new Pair or network request is involved.
        public async Task ObserveIngestAsync(ObservationProducerIdentity expected,
            ObservationReadinessRequest request, int status, string body,
            Func<ObservationProducerIdentity, ObservationProducerIdentity> durableUpgrade,
            CancellationToken cancel)
        {
            lock (_gate)
            {
                if (!CanSend(expected) || _readiness == null || request == null
                    || !object.ReferenceEquals(request.Binding, expected.Binding) || !request.Authorized
                    || !_readiness.IsLatest(request)) return;
                // Direct ingress publishes here. On the plugin path the pre-ACK
                // observer already consumed this stamp, even on denial.
                _readiness.Publish(request, status, body);

                if (expected.Binding.IsComplete || !_optIn() || !_readiness.CanUpgrade(request, status, body)) return;
                _operations++;
            }
            try
            {
                using (var linked = CancellationTokenSource.CreateLinkedTokenSource(cancel, _shutdown.Token))
                {
                    await Coordinator.TransitionAsync(token =>
                    {
                        lock (_launch)
                        lock (_gate)
                        {
                            if (!CanSend(expected) || token.IsCancellationRequested
                                || !_optIn() || !_readiness.CanUpgrade(request, status, body))
                                return Task.FromResult(ObservationPairCommit.Failed("upgrade_stale"));
                            _transitioning = true;
                            try
                            {
                                if (!_legacy.PrepareFreshGeneration())
                                    return Task.FromResult(ObservationPairCommit.Failed("legacy_epoch_unproven"));
                                var upgraded = durableUpgrade(expected);
                                if (upgraded == null) return Task.FromResult(ObservationPairCommit.Failed("upgrade_refused"));
                                RevokeIntake();
                                _identity = upgraded;
                                _legacy.Bind(ActiveBinding, SampleBinding);
                                if (!string.Equals(expected.Token, upgraded.Token, StringComparison.Ordinal)
                                    || !_readiness.TryCarryAfterUpgrade(request, upgraded))
                                    PublishReadinessIdentity(ObservationReadinessReasons.IdentityChanged);
                                return Task.FromResult(ObservationPairCommit.CommittedWith(upgraded.Binding));
                            }
                            finally { _transitioning = false; }
                        }
                    }, linked.Token).ConfigureAwait(false);
                }
            }
            finally { lock (_gate) { _operations--; CompleteSettlement(); } }
        }
        private string CurrentToken() { lock (_gate) return _identity.Token; }

        private bool Eligible()
        {
            return !_ended && !_transitioning && ActiveBinding() != null
                && _identity.Binding.IsComplete && _optIn() && ReceiverReady();
        }

        private bool SampleEligible()
        {
            return !_ended && !_transitioning && SampleBinding() != null
                && _identity.Binding.IsComplete && _optIn() && ReceiverReady();
        }

        /// <summary>
        /// Binding-aware readiness predicate. Called with the host gate held; the
        /// cache lock is always taken below it (host gate -> cache), never above.
        /// Without an injected cache the historical provider stays authoritative.
        /// </summary>
        private bool ReceiverReady()
        {
            var cache = _readiness;
            if (cache == null) return _receiverReady();
            var identity = _identity;
            if (identity == null || !identity.HasAuthorization
                || identity.Binding == null || !identity.Binding.IsComplete) return false;
            try { return cache.IsReadyFor(identity.Binding, true); }
            catch (Exception) { return false; }
        }

        private void PublishReadinessIdentity(string reasonCode)
        {
            var cache = _readiness;
            if (cache == null) return;
            var identity = _identity;
            try
            {
                if (identity == null) cache.SetCurrentIdentity(null, false, reasonCode);
                else cache.SetCurrentIdentity(identity.Binding, identity.HasAuthorization, reasonCode);
            }
            catch (Exception)
            {
                // Readiness is an observer of the producer: it never alters it.
            }
        }

        private void InvalidateReadinessLifetime(string reasonCode)
        {
            var cache = _readiness;
            if (cache == null) return;
            try { cache.InvalidateLifetime(reasonCode); }
            catch (Exception) { }
        }

        // Only the fresh UTC once-per-tick caller is supported. No owner/context backfill.
        public void BindSample(TelemetrySample sample, ObservationLapContext sameTickContext)
        {
            if (sample == null) return;
            lock (_gate)
            {
                sample.ObservationPairingBinding = SampleEligible() ? _identity.Binding : null;
                sample.ObservationLapContext = sameTickContext;
                // Called inside the factory, before PopulateLineEvidence reads SDK channels.
                var level = sample.ObservationPairingBinding != null ? WireLevel() : ObservationWireLevel.V1;
                sample.ObservationSchemaVersion = level >= ObservationWireLevel.V2 ? 2 : 1;
                sample.LineV1Enabled = _lineAtFactoryStart != false && level == ObservationWireLevel.Line;
            }
        }

        private ObservationWireLevel WireLevel()
        {
            var state = _readiness?.Snapshot();
            if (state == null || !state.Ready || !state.SchemaV2
                || !ObservationBindingFence.SameBinding(state.Binding, _identity.Binding)) return ObservationWireLevel.V1;
            return state.LineV1 ? ObservationWireLevel.Line : ObservationWireLevel.V2;
        }

        private bool CanObserve()
        {
            if (_intakeStopped || _ended || _transitioning) return false;
            if (SampleBinding() != null) return true;
            if (_pending != null) RevokeCapture();
            return false;
        }

        public void Observe(Func<TelemetrySample> freshSample)
        {
            lock (_gate)
            {
                if (!CanObserve()) return;
                var previous = _lineAtFactoryStart;
                try
                {
                    _lineAtFactoryStart = _readiness != null && SampleEligible() && WireLevel() == ObservationWireLevel.Line;
                    Observe(freshSample()); // same tick construction/binding/offer under one short gate
                }
                finally { _lineAtFactoryStart = previous; }
            }
        }

        public void Observe(TelemetrySample sample)
        {
            lock (_gate)
            {
                if (!CanObserve()) return;
                _samplerOptions.ObservationCaptureEnabled = SampleEligible();
                if (sample != null && sample.LineV1Enabled && (!_samplerOptions.ObservationCaptureEnabled
                    || WireLevel() != ObservationWireLevel.Line)) sample.LineV1Enabled = false;
                RetryPending();
                Pipeline.Observe(sample);
            }
        }

        public void EndSession(string reason)
        {
            lock (_gate)
            {
                if (_ended) return;
                // A queued transition can time out before RevokeIntake. Close the
                // session, but don't mistake this temporary pause for lost consent.
                if (!_transitioning) RetryPending();
                SettleRevokedClaim();
                Pipeline.End(reason);
            }
        }

        // true consumes this aggregate without a v1 row; false asks the pipeline to
        // create a FRESH legacy summary from its source aggregate/normal ID factory.
        private bool CaptureSummary(LapAggregate aggregate)
        {
            if (!Monitor.IsEntered(_gate)) return true;
            SettleRevokedClaim();
            var consent = _consentEpoch;
            var epoch = _readiness?.CaptureEpoch;
            var hasLine = aggregate.ObservationResult?.Observation?.LineV1 != null;
            if (!Eligible()) return false;
            if (aggregate.ObservationResult == null || !aggregate.ObservationResult.HasObservation) return false;
            if (aggregate.ObservationResult.Observation.Version == 2
                && !hasLine && WireLevel() < ObservationWireLevel.V2) return false;
            if (_pending != null || _captureBlocked)
            {
                LastCaptureDiagnostic = "capture_closed_unresolved";
                return true; // no unbounded queue and no uncertain observation downgrade
            }
            var row = aggregate.ToObservationSummary(_ids.NewSummaryUid(), _ids.NextSummaryLabel(aggregate.LapNumber));
            string diagnostic;
            var candidate = ObservationLedgerCandidate.TryCreate(row, aggregate.ObservationPairingBinding, _clock(), out diagnostic);
            if (candidate == null)
            {
                LastCaptureDiagnostic = diagnostic;
                return hasLine; // never convert rejected line evidence to a legacy learning source
            }
            _pendingEpoch = epoch;
            if (_readiness != null) _pendingWire = ObservationWire.Required(candidate.RowJson);
            _pendingConsent = consent;
            _pending = candidate;
            ObservationLedgerCaptureResult result;
            if (!Coordinator.CaptureFromHost(this, candidate, consent, out result))
            {
                // No store decision, hence no claim. Never retry under a later grant,
                // consume the source without converting it or blocking a fresh lap.
                _pending = null;
                _captureBlocked = false;
                LastCaptureDiagnostic = "capture_not_admitted";
                return true;
            }
            return ApplyCapture(result); // only definitive nonpublication can release the source aggregate
        }

        private bool ApplyCapture(ObservationLedgerCaptureResult result)
        {
            _retryDecision = result.Status == ObservationLedgerCaptureStatus.NotCommitted ? result : null;
            LastCaptureDiagnostic = result.Status.ToString(); // bounded category, never raw IO/credential text
            if (result.Captured)
            {
                _pending = null;
                return true;
            }
            // Only definitive nonpublication releases the provisional candidate. Never
            // strip its observation or reuse its UID/revision for the legacy fallback.
            if (result.Status == ObservationLedgerCaptureStatus.RefusedQuota
                || result.Status == ObservationLedgerCaptureStatus.RefusedBindingChanged)
            {
                _pending = null;
                return false;
            }
            if (result.Status != ObservationLedgerCaptureStatus.NotCommitted)
                _captureBlocked = true;
            return true;
        }

        internal bool CaptureAllowed(ObservationSendCoordinator owner, ObservationLedgerCandidate candidate, object consent)
        {
            // Even the sample factory runs under this monitor. Only the host and
            // its sealed coordinator see the private consent stamp, never callbacks.
            if (!Monitor.IsEntered(_gate) || !ReferenceEquals(Coordinator, owner)
                || !ReferenceEquals(consent, _consentEpoch) || !ReferenceEquals(_pending, candidate)
                || _captureBlocked) return false;
            // Run settings providers outside admission and store. Failure here
            // precedes the store decision, so an unclaimed candidate cannot linger.
            try
            {
                if (Eligible()) return ReferenceEquals(consent, _consentEpoch) && !_ended;
                if (_retryDecision != null) RevokeCapture();
                return false;
            }
            catch (Exception) { return false; }
        }

        internal bool CaptureStillReady(ObservationLedgerCandidate candidate, object consent)
        {
            // Leaf check under the writer: readiness can change without the host.
            if (!Monitor.IsEntered(_gate) || !ReferenceEquals(_pending, candidate)
                || !ReferenceEquals(_consentEpoch, consent) || _captureBlocked) return false;
            if (_readiness == null || _readiness.AllowsCapture(_pendingEpoch, _pending.Binding, _pendingWire)) return true;
            if (_retryDecision != null) RevokeCapture();
            return false;
        }

        // A revocation may run reentrantly during publication. Never release in
        // the revoker or on a transient admission failure. At a summary/lifetime
        // boundary only the last definite nonpublication can be settled.
        private void SettleRevokedClaim()
        {
            if (_retryDecision == null || _pending == null || ReferenceEquals(_pendingConsent, _consentEpoch)) return;
            Task<bool> deferred;
            if (Coordinator.RetireRevokedClaim(_pending, _retryDecision, _intakeStopped, out deferred))
                ClearRetiredClaim();
            else if (deferred != null) Own(FinishRetirementAsync(deferred, _pending, _retryDecision));
        }

        private async Task FinishRetirementAsync(Task<bool> deferred, ObservationLedgerCandidate candidate,
            ObservationLedgerCaptureResult decision)
        {
            if (!await deferred.ConfigureAwait(false)) return;
            lock (_gate)
                if (ReferenceEquals(_pending, candidate) && ReferenceEquals(_retryDecision, decision)) ClearRetiredClaim();
        }

        private void ClearRetiredClaim()
        {
            _pending = null;
            _retryDecision = null;
            _captureBlocked = false;
            LastCaptureDiagnostic = "revoked_not_committed";
        }

        private void RetryPending()
        {
            if (_pending == null || _captureBlocked) return;
            ObservationLedgerCaptureResult result;
            if (!Coordinator.CaptureFromHost(this, _pending, _pendingConsent, out result, out var pairingBusy))
            {
                // Pair may still cancel before revoking intake. Keep only a definite
                // NotCommitted retry; the next tick must pass every grant check again.
                if (!pairingBusy || _retryDecision == null) _captureBlocked = true;
                return;
            }
            // This exact candidate already belongs to the OBS lane. A later refusal
            // has no retained source aggregate and cannot generate a legacy row.
            if (!ApplyCapture(result) && _pending == null)
                LastCaptureDiagnostic = "pending_definitively_refused_no_legacy_copy";
        }

        public async Task<ObservationPairTransitionResult> TransitionAsync(
            Func<CancellationToken, Task<ObservationProducerIdentity>> commit, CancellationToken cancel)
        {
            if (commit == null) throw new ArgumentNullException("commit");
            lock (_gate) { if (_ended) throw new ObjectDisposedException("ObservationProducerHost"); _operations++; }
            try
            {
                using (var linked = CancellationTokenSource.CreateLinkedTokenSource(cancel, _shutdown.Token))
                {
                    var started = false;
                    var dispatch = CancellationToken.None;
                    var result = await Coordinator.TransitionAsync(token =>
                    {
                        dispatch = token;
                        lock (_launch)
                        lock (_gate)
                        {
                            if (_ended || token.IsCancellationRequested) return Task.FromResult(ObservationPairCommit.Failed("stopped"));
                            // Reserve the launch boundary; no send can cross it while queued.
                            var callback = Task.Run(() => CommitIdentityAsync(commit, token, () =>
                            {
                                if (_ended || cancel.IsCancellationRequested || token.IsCancellationRequested) return false;
                                started = true;
                                return true;
                            }));
                            _transitioning = true;
                            Own(callback);
                            return callback;
                        }
                    }, linked.Token).ConfigureAwait(false);
                    // The coordinator invoked our wrapper, not necessarily the plugin.
                    // On timeout the worker token is already canceled. The same gate at
                    // dispatch means a false result can never be followed by a late start.
                    lock (_gate)
                    {
                        if (started || !result.CallbackInvoked) return result;
                        var status = cancel.IsCancellationRequested || linked.IsCancellationRequested || _ended
                            ? ObservationPairTransitionStatus.Canceled
                            : dispatch.IsCancellationRequested ? ObservationPairTransitionStatus.TimedOut : result.Status;
                        return new ObservationPairTransitionResult(status, false, null, "pair_not_started");
                    }
                }
            }
            finally { lock (_gate) { _operations--; CompleteSettlement(); } }
        }

        private async Task<ObservationPairCommit> CommitIdentityAsync(
            Func<CancellationToken, Task<ObservationProducerIdentity>> commit, CancellationToken cancel, Func<bool> tryStart)
        {
            try
            {
                lock (_gate)
                {
                    if (_ended || cancel.IsCancellationRequested) return ObservationPairCommit.Failed("stopped");
                    var previous = _identity;
                    RevokeIntake();
                    _identity = new ObservationProducerIdentity(null, null);
                    PublishReadinessIdentity(ObservationReadinessReasons.IdentityChanged);
                    if (!tryStart())
                    {
                        // Only before dispatch is the old identity still proven. Do not
                        // restore a grant, a discarded segment or a revoked capture.
                        if (!_ended)
                        {
                            _identity = previous;
                            _legacy.Bind(ActiveBinding, SampleBinding);
                            PublishReadinessIdentity(ObservationReadinessReasons.IdentityChanged);
                        }
                        return ObservationPairCommit.Failed("stopped");
                    }
                }
                var identity = await commit(cancel).ConfigureAwait(false);
                if (identity == null) return ObservationPairCommit.Failed("identity_unproven");
                lock (_gate)
                {
                    _identity = identity;
                    if (!_ended) _legacy.Bind(ActiveBinding, SampleBinding);
                    PublishReadinessIdentity(ObservationReadinessReasons.IdentityChanged);
                }
                return ObservationPairCommit.CommittedWith(identity.Binding);
            }
            finally { lock (_gate) _transitioning = false; }
        }

        /// <summary>One mixed attempt or one old branch, never a second POST after transport
        /// invocation. The legacy callback must synchronously invoke HTTP before its first
        /// await (the plugin's old branch does); snapshot validation and invocation are atomic
        /// relative to the first pairing callback side effect.</summary>
        public async Task<ObservationSendAttemptResult> SendAsync(Func<string> buildCore, Uri endpoint,
            ObservationProducerIdentity expected, DateTime nowUtc, Func<string, string> finalizeBody,
            Func<Task> legacySend, CancellationToken cancel, Func<bool> wearValid = null)
        {
            lock (_gate) { if (_ended) return null; _operations++; }
            try
            {
                bool mixed;
                lock (_gate)
                {
                    if (!CanSend(expected)) return null;
                    mixed = Eligible();
                }
                ObservationSendAttemptResult result = null;
                if (mixed)
                {
                    // A veto at HTTP launch has sent nothing. Rebuild core and offered
                    // rows together once; on continued churn use the guarded legacy path.
                    for (var attempt = 0; attempt < 2; attempt++)
                    {
                        var permit = _wearLaunch?.Snapshot(wearValid);
                        ObservationWireLevel level;
                        lock (_gate)
                        {
                            if (!CanSend(expected) || cancel.IsCancellationRequested) return result;
                            level = WireLevel();
                        }
                        var core = buildCore();
                        try
                        {
                            result = await Coordinator.SendOnceAsync(core, endpoint, nowUtc, cancel,
                                () => { lock (_gate) return CanSend(expected) && Eligible(); }, finalizeBody, permit, level).ConfigureAwait(false);
                        }
                        catch (ObjectDisposedException) when (_shutdown.IsCancellationRequested) { return result; }
                        if (result.Status != ObservationSendStatus.PermissionChanged) break;
                    }
                    if (!result.SafeToBypass && result.Status != ObservationSendStatus.LeaseTimeout) return result;
                }
                Task send;
                lock (_launch)
                {
                    lock (_gate) if (!CanSend(expected) || cancel.IsCancellationRequested) return result;
                    // No await under this Monitor. Pair's first callback must take this same
                    // launch gate before any HTTP/DPAPI/save/clear. An old frame can launch
                    // before that boundary, never under a newer token/account afterwards.
                    send = legacySend();
                    Own(send);
                }
                await send.ConfigureAwait(false);
                return null; // old branch owns ACK/attempt/diagnostics
            }
            finally { lock (_gate) { _operations--; CompleteSettlement(); } }
        }

        private bool CanSend(ObservationProducerIdentity expected)
        {
            return !_ended && !_transitioning && expected != null && expected.HasAuthorization
                && object.ReferenceEquals(expected, _identity) && _central(expected);
        }

        private void Own(Task task)
        {
            if (task == null) return;
            lock (_gate) _owned.Add(task);
            task.ContinueWith(completed =>
            {
                var ignored = completed.Exception;
                lock (_gate) { _owned.Remove(task); CompleteSettlement(); }
            }, CancellationToken.None, TaskContinuationOptions.ExecuteSynchronously, TaskScheduler.Default);
        }

        public void Stop()
        {
            lock (_launch)
            lock (_gate)
            {
                if (_ended) return;
                _intakeStopped = true;
                // Stop/End invalidates readiness by lifetime before any next HTTP.
                InvalidateReadinessLifetime(ObservationReadinessReasons.HostStopped);
                RevokeCapture();
                SettleRevokedClaim();
                Pipeline.End("plugin_stop"); // same post-pit sink, BEFORE closing capture
                _legacy.Bind(null);
                _operations++; // Stop itself owns the source through cancellation/disposal.
                _ended = true;
                Own(Coordinator.Settlement);
            }
            try { _shutdown.Cancel(); }
            catch (AggregateException) { /* bounded cancellation outcome; no raw callback text */ }
            finally
            {
                Coordinator.Dispose(); // accepted coordinator retains late callback ownership
                lock (_gate) { _operations--; CompleteSettlement(); }
            }
        }

        private void CompleteSettlement()
        {
            if (_ended && _operations == 0 && _owned.Count == 0 && _settled.TrySetResult(true))
                _shutdown.Dispose();
        }

        public void Dispose() { Stop(); }

        private sealed class OwnedTransport : IObservationSendTransport
        {
            private readonly ObservationProducerHost _host;
            private readonly IObservationSendTransport _inner;
            public OwnedTransport(ObservationProducerHost host, IObservationSendTransport inner)
            { _host = host; _inner = inner ?? throw new ArgumentNullException("transport"); }
            public Task<ObservationTransportResponse> SendAsync(SendEnvelope envelope, Func<bool> guard, CancellationToken cancel)
            {
                lock (_host._launch)
                {
                    lock (_host._gate)
                    {
                        if (!ObservationBindingFence.SameBinding(envelope.Binding, _host._identity.Binding)
                            || envelope.Token != _host._identity.Token)
                            return Task.FromResult(ObservationTransportResponse.BindingChanged());
                        if (!_host.Eligible()) return Task.FromResult(ObservationTransportResponse.PermissionChanged());
                        var level = _host.WireLevel();
                        foreach (var row in envelope.Rows)
                            if (row.Lane == ObservationAckLane.Observation && ObservationWire.Required(row.RowJson) > level)
                                return Task.FromResult(ObservationTransportResponse.PermissionChanged());
                    }
                    var task = _inner.SendAsync(envelope, guard, cancel);
                    _host.Own(task);
                    return task;
                }
            }
        }
    }
}
