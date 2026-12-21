using System;
using System.Collections.Generic;

namespace ThreeSM.EnduranceConnector
{
    /// <summary>Wat de meetlaag op dit moment doet, voor de statusregel in SimHub.</summary>
    public sealed class MeasurementPipelineStatus
    {
        public string SegmentId { get; set; }
        public string ObservedSessionId { get; set; }
        public long AcceptedSamples { get; set; }
        public long DuplicateSamples { get; set; }
        public long ThrottledSamples { get; set; }
        public int QueuedEvents { get; set; }
        public int QueuedLaps { get; set; }
        public int DroppedEvents { get; set; }
        public int DroppedLaps { get; set; }
        public string LastEnqueueProblem { get; set; }
        public string LastAnchorKind { get; set; }
        public int PitVisits { get; set; }
        public int CompletedLaps { get; set; }

        public string Summary
        {
            get
            {
                return "samples=" + AcceptedSamples + " dubbel=" + DuplicateSamples + " begrensd=" + ThrottledSamples
                    + " wachtrij=" + QueuedEvents + "e/" + QueuedLaps + "l"
                    + " verloren=" + (DroppedEvents + DroppedLaps) + " pit=" + PitVisits + " rondes=" + CompletedLaps
                    + (string.IsNullOrEmpty(LastEnqueueProblem) ? "" : " | " + LastEnqueueProblem);
            }
        }
    }

    /// <summary>
    /// De bedrading van de meetlaag. Deze klasse is de enige plek die weet in welke
    /// volgorde sampler, pitdetectie, ankerdetectie en outbox samenwerken, en hoe een
    /// pitbezoek aan een ronde wordt toegeschreven.
    ///
    /// Waarom apart en niet in de plugin: de plugin heeft SimHub nodig, deze klasse niet.
    /// Zo is de hele keten — inclusief sessiewissel zonder procesherstart en tanken op de
    /// finishlijn — te testen zonder sim.
    ///
    /// De plugin hoeft per tick maar één ding te doen: <see cref="Observe"/> met een
    /// <see cref="TelemetrySample"/>. Of dat lukt hangt niet af van HTTP of pairing; dat
    /// is de eis uit de brief (Fase 3: netwerkvertraging verandert de meetuitkomst niet).
    /// </summary>
    public sealed class MeasurementPipeline
    {
        private readonly MeasurementOutbox _outbox;
        private readonly MeasurementIdFactory _ids;
        private readonly TelemetrySampler _sampler;
        private readonly Func<LapAggregate, bool> _observationSink;
        private PitServiceTracker _pits;
        private PitVisit _pendingExit;
        private int? _pendingExitLap;
        private const int MaxExitRepeats = 16; // Same callback budget as PitVisitLearner.
        private int _exitRepeats;
        private TyreAnchorTracker _anchors;
        private string _segmentId;
        private string _observedSessionId;
        private string _lastEnqueueProblem;
        private string _lastAnchorKind;
        private int _completedLaps;
        private bool _ended;
        private string _captureBinding;
        private string _interruptedSession;
        private string _candidate;
        private DateTime _candidateSince;
        private string _partialLapSession;
        private int? _lap;
        private long? _tick;
        private double? _time;
        private DateTime _utc;
        private string _carId, _trackConfig;
        private int? _trackId, _sessionNumber, _sessionUniqueId;
        private string _driver;

        // Never flush an open local/previous epoch into a newly authorized queue.
        internal void DiscardSegment()
        {
            ClearIdentity();
            _sampler.Reset();
            _pendingExit = null;
            _pits = null;
            _anchors = null;
            _segmentId = _observedSessionId = _captureBinding = null;
            _ended = true;
        }

        public MeasurementPipeline(MeasurementOutbox outbox, MeasurementIdFactory ids)
            : this(outbox, ids, new SamplerOptions()) { }

        public MeasurementPipeline(MeasurementOutbox outbox, MeasurementIdFactory ids, SamplerOptions samplerOptions)
            : this(outbox, ids, samplerOptions, null) { }

        public MeasurementPipeline(MeasurementOutbox outbox, MeasurementIdFactory ids, SamplerOptions samplerOptions,
            Func<LapAggregate, bool> observationSink)
        {
            _observationSink = observationSink;
            if (outbox == null) throw new ArgumentNullException("outbox");
            if (ids == null) throw new ArgumentNullException("ids");
            _outbox = outbox;
            _ids = ids;
            _sampler = new TelemetrySampler(samplerOptions);
        }

        public TelemetrySampler Sampler { get { return _sampler; } }
        public PitServiceTracker Pits { get { return _pits; } }
        public TyreAnchorTracker Anchors { get { return _anchors; } }
        public string SegmentId { get { return _segmentId; } }
        public string ObservedSessionId { get { return _observedSessionId; } }

        /// <summary>
        /// Begint een sessie. Een lopende sessie wordt eerst afgesloten, zodat een
        /// sessiewissel binnen dezelfde iRacing-run geen twee sessies door elkaar mengt.
        /// </summary>
        public void BeginSession(string observedSessionId)
        {
            StartSegment(observedSessionId, null);
        }

        private void StartSegment(string observedSessionId, string partialLapSession)
        {
            if (_segmentId != null && !_ended) CloseSegment("session_changed");
            if (partialLapSession == null) ClearIdentity();
            else
            {
                // Trackers restart, but keep the original identity and last known
                // lap/clock/context for vetoes only, even on an unindexed tick.
                _interruptedSession = _candidate = null;
                _partialLapSession = partialLapSession;
            }
            _ended = false;
            _captureBinding = _outbox.ActiveBinding;
            _lastAnchorKind = null;
            _segmentId = _ids.NewSegmentId();
            _observedSessionId = MeasurementIds.SanitizeObservedSessionId(observedSessionId);
            _pits = new PitServiceTracker(_segmentId);
            _pendingExit = null;
            _pendingExitLap = null;
            _anchors = new TyreAnchorTracker(_ids, _segmentId);
            _sampler.BeginSession(_segmentId, _observedSessionId);
        }

        /// <summary>Eén tick uit de SDK. Geen netwerk, geen pairing, geen verzendinterval.</summary>
        public void Observe(TelemetrySample sample)
        {
            if (sample == null || sample.ObservedAtUtc == default(DateTime))
            {
                _sampler.InterruptLine();
                _pits?.Interrupt();
                _pendingExit = null;
            }
            if (sample == null) return;
            sample.SegmentId = null; // Only an admitted tick can authorize visit capture.
            if (sample.ObservedAtUtc == default(DateTime)) return;
            var binding = _outbox.SampleBinding;
            if ((_segmentId != null || _interruptedSession != null) && _captureBinding != binding) DiscardSegment();
            if (binding == null) return;
            var previousUtc = _utc;
            if (!EnsureSession(sample)) return;

            if (_partialLapSession == null) _sampler.Offer(sample);
            var closed = _sampler.Drain();

            _pits.Update(sample);
            EnqueuePitEdges();
            var visits = _pits.DrainCompleted();

            // Een bezoek is vanaf de intrede bekend. De lopende ronde krijgt het ID meteen,
            // zodat een bezoek dat over de finishlijn loopt niet alleen bij de ronde van
            // vertrek hoort. De brandstofdelta volgt pas bij het uittik.
            var openVisit = _pits.Current;
            var openLap = _sampler.Current;
            if (openVisit != null && openLap != null && openLap.LapNumber == sample.LapNumber)
                openLap.NotePitVisit(openVisit.PitVisitId, null);

            var lastVisit = visits.Count > 0 ? visits[visits.Count - 1] : null;

            var pitVisitId = lastVisit != null
                ? lastVisit.PitVisitId
                : (_pits.Current != null ? _pits.Current.PitVisitId : null);

            // Neither PitSvFlags nor a net level change proves work on the tyres.
            _anchors.Observe(sample, pitVisitId, pitServiceCompleted: false);
            foreach (var anchor in _anchors.Drain())
            {
                string reason;
                if (!_outbox.Enqueue(anchor.Record, out reason)) _lastEnqueueProblem = "event_not_queued:" + reason;
                _lastAnchorKind = anchor.Kind;
                var current = _sampler.Current;
                if (current != null) current.NoteWearObservation(anchor.AnchorId);
            }

            // The raw exit may cross the line one tick before the rate-limited sampler.
            if (_pendingExit != null)
            {
                var evidence = _pendingExit.PendingLapEvidence;
                // Keep the original exit clocks: callbacks neither confirm nor renew the deadline.
                if (evidence != null && sample.SdkTick == evidence.SdkTick)
                {
                    if (++_exitRepeats > MaxExitRepeats || sample.ObservedAtUtc < previousUtc
                        || (sample.ObservedAtUtc - evidence.ObservedAtUtc).TotalSeconds > .25
                        || !SameExitTick(evidence, sample))
                        _pendingExit = null;
                }
                else if (sample.ResetOrTow == true || sample.LapNumber != _pendingExitLap
                    || (evidence != null && (sample.OnPitRoad != false || sample.ResetSourceLap != _pendingExitLap
                        || sample.ObservedAtUtc < previousUtc || !SameExitContext(evidence, sample)
                        || !PitServiceTracker.FreshStep(evidence, sample)))
                    || sample.ObservedAtUtc < _pendingExit.ExitedAtUtc
                    || (sample.ObservedAtUtc - _pendingExit.ExitedAtUtc.Value).TotalSeconds > PitServiceTracker.MaxEdgeTelemetryGapSeconds)
                    _pendingExit = null;
                else if (openLap != null && openLap.LapNumber == _pendingExitLap)
                {
                    openLap.NotePitExit(_pendingExit.PitVisitId, _pendingExit.Result.FuelAddedLitresObserved);
                    _pendingExit = null;
                }
                else _pendingExit.PendingLapEvidence = null; // confirmed, sampler still behind
            }
            AttributeVisits(visits, closed);

            foreach (var aggregate in closed) EnqueueSummary(aggregate);
            // Partial identity can label a summary, but cannot authorize visit capture.
            if (!StrongSession(_observedSessionId)) sample.SegmentId = null;
        }

        private static bool SameExitContext(TelemetrySample a, TelemetrySample b)
        {
            var x = a.ObservationLapContext;
            var y = b.ObservationLapContext;
            return a.SegmentId == b.SegmentId && a.ObservedSessionId == b.ObservedSessionId
                && a.CurrentDriverId == b.CurrentDriverId && a.CurrentDriverName == b.CurrentDriverName
                && (a.ObservationPairingBinding == b.ObservationPairingBinding
                    || ObservationBindingFence.SameBinding(a.ObservationPairingBinding, b.ObservationPairingBinding))
                && (x == y || (x != null && y != null && x.CarId == y.CarId && x.TrackId == y.TrackId
                    && x.TrackName == y.TrackName && x.TrackConfig == y.TrackConfig
                    && x.SessionUniqueId == y.SessionUniqueId && x.SessionNumber == y.SessionNumber));
        }

        private static bool SameExitTick(TelemetrySample a, TelemetrySample b)
        {
            var x = a.Line;
            var y = b.Line;
            return SameExitContext(a, b) && a.SessionTimeSeconds == b.SessionTimeSeconds
                && a.ObservationSchemaVersion == b.ObservationSchemaVersion && a.LineV1Enabled == b.LineV1Enabled
                && a.TrackTempC == b.TrackTempC && a.AirTempC == b.AirTempC
                && a.LatAccelG == b.LatAccelG && a.LongAccelG == b.LongAccelG
                && a.LapNumber == b.LapNumber && a.ResetSourceLap == b.ResetSourceLap
                && a.ResetSourceTime == b.ResetSourceTime && a.ResetOrTow == b.ResetOrTow
                && a.OnPitRoad == b.OnPitRoad && a.InPitStall == b.InPitStall && a.FuelLitres == b.FuelLitres
                && a.PitServiceFlagsRaw == b.PitServiceFlagsRaw && a.RequestedFuelLitres == b.RequestedFuelLitres
                && a.TyreSetsUsed == b.TyreSetsUsed && a.Wear?.IncompleteCorners == b.Wear?.IncompleteCorners
                && a.Wear?.FrontLeft == b.Wear?.FrontLeft && a.Wear?.FrontRight == b.Wear?.FrontRight
                && a.Wear?.RearLeft == b.Wear?.RearLeft && a.Wear?.RearRight == b.Wear?.RearRight
                && (x == y || (x != null && y != null && x.Distance == y.Distance && x.Player == y.Player
                    && x.SessionType == y.SessionType && x.Flags == y.Flags && x.Incidents == y.Incidents
                    && x.Traffic == y.Traffic && x.FieldLow == y.FieldLow && x.FieldHigh == y.FieldHigh
                    && x.Fuel == y.Fuel && x.Throttle == y.Throttle && x.Brake == y.Brake));
        }

        /// <summary>
        /// Sluit de sessie af: open pitbezoek, lopende ronde en de laatste ankers gaan
        /// er met een expliciete reden uit. Niets blijft ongemerkt hangen.
        /// </summary>
        public IList<LapAggregate> End(string reason)
        {
            var closed = CloseSegment(reason);
            ClearIdentity();
            return closed;
        }

        private IList<LapAggregate> CloseSegment(string reason)
        {
            if (_captureBinding == null || _captureBinding != _outbox.ActiveBinding)
            {
                DiscardSegment();
                return new LapAggregate[0];
            }
            var code = string.IsNullOrEmpty(reason) ? "session_end" : reason;
            var visits = _pits == null ? new PitVisit[0] : _pits.Close(code);
            EnqueuePitEdges();
            AttributeVisits(visits, new LapAggregate[0]);

            foreach (var anchor in _anchors == null ? new TyreAnchor[0] : _anchors.Drain())
            {
                string problem;
                if (!_outbox.Enqueue(anchor.Record, out problem)) _lastEnqueueProblem = "event_not_queued:" + problem;
                var current = _sampler.Current;
                if (current != null) current.NoteWearObservation(anchor.AnchorId);
            }

            var closed = _sampler.Close(code);
            foreach (var aggregate in closed) EnqueueSummary(aggregate);
            _ended = true; // Keep final status readable, but never reuse this segment.
            return closed;
        }

        public MeasurementPipelineStatus Status()
        {
            return new MeasurementPipelineStatus
            {
                SegmentId = _segmentId,
                ObservedSessionId = _observedSessionId,
                AcceptedSamples = _sampler.AcceptedCount,
                DuplicateSamples = _sampler.DuplicateTickCount,
                ThrottledSamples = _sampler.ThrottledCount,
                QueuedEvents = _outbox.EventCount,
                QueuedLaps = _outbox.LapCount,
                DroppedEvents = _outbox.DroppedEvents,
                DroppedLaps = _outbox.DroppedLaps,
                LastEnqueueProblem = _lastEnqueueProblem,
                LastAnchorKind = _lastAnchorKind,
                PitVisits = _pits == null ? 0 : _pits.VisitCount,
                CompletedLaps = _completedLaps
            };
        }

        private void ClearIdentity()
        {
            _interruptedSession = _candidate = _driver = null;
            _carId = _trackConfig = null;
            _trackId = _sessionNumber = _sessionUniqueId = null;
            _lap = null;
            _partialLapSession = null;
            _tick = null;
            _time = null;
            _utc = default(DateTime);
        }

        // BuildObservedSessionId emits sim-{sub|event|uid}N-sK. Only loss of
        // components is ambiguous; a contradictory component is a hard boundary.
        private static bool StrongSession(string session)
        {
            return session != null && (session.StartsWith("sim-sub", StringComparison.Ordinal)
                || session.StartsWith("sim-event", StringComparison.Ordinal)
                || session.StartsWith("sim-uid", StringComparison.Ordinal))
                && session.LastIndexOf("-s", StringComparison.Ordinal) > 4;
        }

        private static bool MissingPart(string session, string observed)
        {
            if (!StrongSession(session)) return false;
            int split = session.LastIndexOf("-s", StringComparison.Ordinal);
            if (observed == null || observed == session.Substring(0, split)
                || observed == "sim" + session.Substring(split)) return true;

            // The SDK exposes only the first available key (sub > event > uid).
            // A downgrade cannot prove continuity, nor does it prove a new run.
            // A different number or a different key of the same kind still can.
            int suffix = observed.LastIndexOf("-s", StringComparison.Ordinal);
            if (suffix > 4 && observed.Substring(suffix) != session.Substring(split)) return false;
            bool sub = session.StartsWith("sim-sub", StringComparison.Ordinal);
            return (sub && observed.StartsWith("sim-event", StringComparison.Ordinal))
                || ((sub || session.StartsWith("sim-event", StringComparison.Ordinal))
                    && observed.StartsWith("sim-uid", StringComparison.Ordinal));
        }

        private static string FallbackKey(string id, string prefix)
        {
            if (id == null || !id.StartsWith(prefix, StringComparison.Ordinal)) return null;
            int suffix = id.LastIndexOf("-s", StringComparison.Ordinal);
            return suffix > 4 ? id.Substring(0, suffix) : id;
        }

        private static bool FallbackChanged(string previous, string current)
        {
            return Changed(FallbackKey(previous, "sim-event"), FallbackKey(current, "sim-event"))
                || Changed(FallbackKey(previous, "sim-uid"), FallbackKey(current, "sim-uid"));
        }

        private bool Conflict(TelemetrySample sample)
        {
            var c = sample.ObservationLapContext;
            return sample.SdkTick < _tick || sample.SessionTimeSeconds < _time
                || sample.LapNumber < _lap || sample.ObservedAtUtc < _utc
                || (_driver != null && sample.CurrentDriverId != null && sample.CurrentDriverId != _driver)
                || (c != null && (Changed(_carId, c.CarId) || Changed(_trackConfig, c.TrackConfig)
                    || Changed(_trackId, c.TrackId) || Changed(_sessionNumber, c.SessionNumber)
                    || Changed(_sessionUniqueId, c.SessionUniqueId)));
        }

        private static bool Changed<T>(T previous, T current)
        {
            return previous != null && current != null && !EqualityComparer<T>.Default.Equals(previous, current);
        }

        private bool EnsureSession(TelemetrySample sample)
        {
            var observed = MeasurementIds.SanitizeObservedSessionId(sample.ObservedSessionId);
            var session = _interruptedSession ?? _observedSessionId;
            bool missing = observed != session && MissingPart(session, observed);
            // Normal intra-lap driver/context changes belong to the accumulator;
            // only use them as a veto when handling an identity interruption.
            bool conflict = (missing || _interruptedSession != null || _partialLapSession != null) && Conflict(sample);
            bool repeatedFallback = missing && _interruptedSession != null && observed == _candidate
                && StrongSession(observed);
            if (missing && _interruptedSession != null && observed != _candidate)
            {
                conflict |= FallbackChanged(_candidate, observed);
            }
            if (sample.LapNumber > _lap) _partialLapSession = null;
            // A stronger key returning after a sustained downgrade is not
            // proof of a new run, even across a second interruption.
            bool recovery = !conflict && _partialLapSession != null && observed != session
                && (observed == _partialLapSession || MissingPart(_partialLapSession, observed))
                && !FallbackChanged(session, observed);
            if (!_ended && _interruptedSession == null && missing && !conflict)
            {
                // Discard the damaged lap, including its observation and tracker
                // baselines. Do not flush a fragment on each identity flicker.
                _interruptedSession = session;
                _candidate = observed;
                _candidateSince = sample.ObservedAtUtc;
                _sampler.Reset();
                _pits = null;
                _anchors = null;
                _segmentId = _observedSessionId = null;
            }
            bool waiting = false;
            if (_interruptedSession != null)
            {
                if (_candidate != observed)
                {
                    _candidate = observed;
                    _candidateSince = sample.ObservedAtUtc;
                }
                // One second of stable identity lets trackers restart mid-lap.
                // Never integrate a partial tail as a complete lap.
                // A full fallback seen on both sides of the line can start a
                // fresh lap there, not a continuation of the discarded lap.
                bool boundary = (observed == session || repeatedFallback) && sample.LapNumber > _lap;
                waiting = !conflict && (missing || observed == session) && !boundary
                    && (sample.ObservedAtUtc - _candidateSince).TotalSeconds < 1;
                if (!waiting)
                {
                    bool partial = !boundary && !conflict && (missing || observed == session || recovery);
                    StartSegment(observed, partial ? (_partialLapSession ?? session) : null);
                }
            }
            else if (_segmentId == null || _ended || observed != _observedSessionId || conflict)
            {
                StartSegment(observed, recovery ? _partialLapSession : null);
            }

            _tick = sample.SdkTick ?? _tick;
            _time = sample.SessionTimeSeconds ?? _time;
            _lap = sample.LapNumber ?? _lap;
            _utc = sample.ObservedAtUtc;
            _driver = sample.CurrentDriverId ?? _driver;
            // Keep last known evidence for conflict checks only. A partial tick
            // must not erase a veto or backfill any field of the actual sample.
            var context = sample.ObservationLapContext;
            if (context != null)
            {
                _carId = context.CarId ?? _carId;
                _trackConfig = context.TrackConfig ?? _trackConfig;
                _trackId = context.TrackId ?? _trackId;
                _sessionNumber = context.SessionNumber ?? _sessionNumber;
                _sessionUniqueId = context.SessionUniqueId ?? _sessionUniqueId;
            }
            if (waiting) return false;
            sample.SegmentId = _segmentId;
            sample.ObservedSessionId = _observedSessionId;
            return true;
        }

        /// <summary>
        /// Wijs elk afgerond pitbezoek toe aan de ronde(n) die het raakt. De brandstof-
        /// delta gaat naar de ronde waarin hij is waargenomen (het uittik), ook als het
        /// bezoek op de vorige ronde begon: tanken op de finishlijn is één meting, geen
        /// twee.
        /// </summary>
        private void AttributeVisits(IList<PitVisit> visits, IList<LapAggregate> closed)
        {
            if (visits == null || visits.Count == 0) return;
            foreach (var visit in visits)
            {
                var current = _sampler.Current;
                if (closed != null)
                {
                    foreach (var aggregate in closed)
                    {
                        if (!Touches(aggregate.LapNumber, visit)) continue;
                        aggregate.NotePitVisit(visit.PitVisitId, null);
                    }
                }
                if (current == null) continue;
                if (!visit.ExplicitExit)
                {
                    // Closing a segment is not another departure on this lap.
                    if (Touches(current.LapNumber, visit)) current.NotePitVisit(visit.PitVisitId, null);
                    continue;
                }
                var target = visit.PendingLapEvidence == null ? visit.ExitLap : visit.ExitLap + 1;
                if (current.LapNumber == target)
                    current.NotePitExit(visit.PitVisitId, visit.Result.FuelAddedLitresObserved);
                else
                {
                    if (Touches(current.LapNumber, visit)) current.NotePitVisit(visit.PitVisitId, null);
                    if (target == current.LapNumber + 1)
                    {
                        _pendingExit = visit;
                        _exitRepeats = 0;
                        _pendingExitLap = target;
                    }
                }
            }
        }

        private static bool Touches(int lapNumber, PitVisit visit)
        {
            if (!visit.EnterLap.HasValue && !visit.ExitLap.HasValue) return false;
            if (visit.EnterLap.HasValue && visit.ExitLap.HasValue)
            {
                var low = Math.Min(visit.EnterLap.Value, visit.ExitLap.Value);
                var high = Math.Max(visit.EnterLap.Value, visit.ExitLap.Value);
                return lapNumber >= low && lapNumber <= high;
            }
            return lapNumber == (visit.EnterLap ?? visit.ExitLap).Value;
        }

        private void EnqueuePitEdges()
        {
            if (_pits == null) return;
            foreach (var edge in _pits.DrainEdges())
            {
                var note = edge.ProblemNote();
                var record = new MeasurementEventRecord
                {
                    EventUid = _ids.NewEventUid(),
                    EventId = _ids.NextEventLabel(),
                    Kind = edge.Kind,
                    SegmentId = edge.SegmentId,
                    PitVisitId = edge.PitVisitId,
                    ObservedSessionId = edge.ObservedSessionId,
                    ObservedAtUtc = edge.ObservedAtUtc,
                    SessionTimeSeconds = edge.SessionTimeSeconds,
                    SdkTick = edge.SdkTick,
                    Confidence = edge.Valid ? 1.0 : 0.0,
                    Evidence = new TyreEvidence("ir_sdk_onpitroad", new[] { "OnPitRoad" }, note)
                };
                string reason;
                if (!_outbox.Enqueue(record, out reason)) _lastEnqueueProblem = "pit_edge_not_queued:" + reason;
            }
        }

        private void EnqueueSummary(LapAggregate aggregate)
        {
            if (aggregate == null) return;
            if (aggregate.PitVisitIds != null && aggregate.PitVisitIds.Length > 0)
                aggregate.PitLap = true;
            if (aggregate.PitLap == true || aggregate.FuelAddedLitresObserved > 0)
                aggregate.ObservationResult = aggregate.ObservationResult?.WithLine(aggregate, null);
            // Observe and End arrive here only AFTER pit attribution. A consumed
            // observation never also enters the version-1 legacy outbox.
            if (_observationSink != null && _observationSink(aggregate))
            {
                _completedLaps++;
                return;
            }
            // T13-S2B: de gewone rij gebruikt de bij StartLap bevroren sessie.
            // Alleen handmatig gebouwde legacy-aggregaatfixtures vallen terug op
            // de aangeleverde sessie. Er wordt hier nooit een observation gezet.
            var observedSessionId = aggregate.HasFrozenObservedSession
                ? aggregate.FrozenObservedSessionId
                : _observedSessionId;
            var record = aggregate.ToSummary(_ids.NewSummaryUid(), _ids.NextSummaryLabel(aggregate.LapNumber), observedSessionId);
            string reason;
            if (!_outbox.EnqueueLap(record, out reason)) _lastEnqueueProblem = "lap_not_queued:" + reason;
            _completedLaps++;
        }
    }
}
