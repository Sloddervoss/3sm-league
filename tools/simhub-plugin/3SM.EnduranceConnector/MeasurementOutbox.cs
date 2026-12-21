using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.Serialization;
using System.Runtime.Serialization.Json;
using System.Text;
using System.Globalization;
using System.Linq;

namespace ThreeSM.EnduranceConnector
{
    /// <summary>Welke reeks een wachtrij-item hoort bij.</summary>
    public enum OutboxSeries
    {
        Events = 0,
        Laps = 1
    }

    /// <summary>
    /// Eén wachtrij-item: de geserialiseerde rij plus de administratie die nodig is om
    /// hem na een herstart opnieuw aan te bieden. <see cref="Uid"/> is de identiteit;
    /// <see cref="RowJson"/> is de inhoud zoals hij over de draad gaat.
    /// </summary>
    public sealed class OutboxEntry
    {
        public string Uid { get; set; }
        public OutboxSeries Series { get; set; }
        public int RecordRevision { get; set; }
        public string RowJson { get; set; }
        public DateTime EnqueuedAtUtc { get; set; }
        public int Attempts { get; set; }
        public DateTime? NextAttemptUtc { get; set; }
        internal bool RequiresWear { get; set; }
        internal string BindingKey { get; set; }

        // Per enqueue incarnation, never persisted. A replay after eviction, rebind
        // or restart must not act on a new entry even if the bytes are identical.
        internal readonly object Incarnation = new object();
        internal OutboxEntry Freeze() { return (OutboxEntry)MemberwiseClone(); }

        public bool Due(DateTime nowUtc)
        {
            return !NextAttemptUtc.HasValue || NextAttemptUtc.Value <= nowUtc;
        }
    }

    /// <summary>Grenzen en tempo van de wachtrij. Bewust klein: dit is geen archief.</summary>
    public sealed class OutboxLimits
    {
        public int MaxEvents = 64;
        public int MaxLaps = 32;
        public double BackoffBaseSeconds = 2.0;
        public double BackoffMaxSeconds = 60.0;
        /// <summary>Hoeveel pogingen één rij mag kosten voordat hij met reden vervalt. 0 = onbeperkt.</summary>
        public int MaxAttemptsPerEntry = 0;
        /// <summary>Bovengrens aan de hele bewaarde wachtrij in bytes (compacte JSON).</summary>
        public int MaxStoredBytes = 512 * 1024;
    }

    /// <summary>Uitslag van één ACK-antwoord, per reeks, zoals de Edge hem stuurt.</summary>
    public sealed class AckId
    {
        internal int? Index;
        internal bool InvalidIndex;
        public string Uid { get; set; }
        /// <summary>De revisie die de server bevestigde; null = oudere server zonder revisie.</summary>
        public int? RecordRevision { get; set; }
    }

    public sealed class AckRejection
    {
        internal bool Invalid;
        internal int? Revision;
        public string Uid { get; set; }
        public int? Index { get; set; }
        public string Reason { get; set; }
        public string Stage { get; set; }
    }

    public sealed class AckSeriesReport
    {
        public int Received { get; set; }
        internal bool OverBudget { get; set; }
        public List<AckId> Accepted { get; set; }
        public List<AckId> Duplicates { get; set; }
        public List<AckId> Superseded { get; set; }
        public List<AckRejection> Rejected { get; set; }
        public string BlockError { get; set; }
        public bool Stored { get; set; }

        public AckSeriesReport()
        {
            Accepted = new List<AckId>();
            Duplicates = new List<AckId>();
            Superseded = new List<AckId>();
            Rejected = new List<AckRejection>();
        }
    }

    public sealed class MeasurementAckReport
    {
        public AckSeriesReport Events { get; set; }
        public AckSeriesReport Laps { get; set; }
        /// <summary>De reeksen die in dit frame zijn aangeboden; bepaalt de indexvertaling.</summary>
        public OutboxBatch Batch { get; set; }

        public MeasurementAckReport()
        {
            Events = new AckSeriesReport();
            Laps = new AckSeriesReport();
        }
    }

    /// <summary>Eén verzonden batch: de items in payloadvolgorde.</summary>
    public sealed class OutboxBatch
    {
        internal SplitSchedule Schedule;
        internal bool Selected;
        internal bool MixedFeedback;
        internal bool ObservationWaiting;
        public List<OutboxEntry> Events { get; set; }
        public List<OutboxEntry> Laps { get; set; }

        public OutboxBatch()
        {
            Events = new List<OutboxEntry>();
            Laps = new List<OutboxEntry>();
        }

        public bool IsEmpty { get { return Events.Count == 0 && Laps.Count == 0; } }
    }

    /// <summary>Wat een ACK-verwerking heeft gedaan. Nooit stilzwijgend leeg.</summary>
    public sealed class AckOutcome
    {
        public int ConfirmedEvents { get; set; }
        public int ConfirmedLaps { get; set; }
        public int DuplicateEvents { get; set; }
        public int DuplicateLaps { get; set; }
        public int SupersededEvents { get; set; }
        public int SupersededLaps { get; set; }
        public int RejectedEvents { get; set; }
        public int RejectedLaps { get; set; }
        public int KeptForNewerRevision { get; set; }
        public bool Stored { get; set; }
        public string BlockError { get; set; }
        public string LastRejectionReason { get; set; }

        public int Removed { get { return ConfirmedEvents + ConfirmedLaps + DuplicateEvents + DuplicateLaps + SupersededEvents + SupersededLaps + RejectedEvents + RejectedLaps; } }
        public int Delivered { get { return Removed - RejectedEvents - RejectedLaps; } }
    }

    [DataContract]
    internal sealed class OutboxEntryDto
    {
        [DataMember(Name = "uid", Order = 1)] public string Uid { get; set; }
        [DataMember(Name = "series", Order = 2)] public int Series { get; set; }
        [DataMember(Name = "recordRevision", Order = 3)] public int RecordRevision { get; set; }
        [DataMember(Name = "row", Order = 4)] public string Row { get; set; }
        [DataMember(Name = "enqueuedAt", Order = 5)] public string EnqueuedAt { get; set; }
        [DataMember(Name = "attempts", Order = 6)] public int Attempts { get; set; }
        [DataMember(Name = "nextAttempt", Order = 7, EmitDefaultValue = false)] public string NextAttempt { get; set; }
        [DataMember(Name = "permission", Order = 8)] public string Permission { get; set; }
    }

    [DataContract]
    internal sealed class OutboxFileDto
    {
        [DataMember(Name = "version", Order = 1)] public int Version { get; set; }
        [DataMember(Name = "droppedEvents", Order = 2)] public int DroppedEvents { get; set; }
        [DataMember(Name = "droppedLaps", Order = 3)] public int DroppedLaps { get; set; }
        [DataMember(Name = "rejectedEvents", Order = 4)] public int RejectedEvents { get; set; }
        [DataMember(Name = "rejectedLaps", Order = 5)] public int RejectedLaps { get; set; }
        [DataMember(Name = "lastDropReason", Order = 6, EmitDefaultValue = false)] public string LastDropReason { get; set; }
        [DataMember(Name = "events", Order = 7)] public OutboxEntryDto[] Events { get; set; }
        [DataMember(Name = "laps", Order = 8)] public OutboxEntryDto[] Laps { get; set; }
        [DataMember(Name = "captureBinding", Order = 9)] public string Binding { get; set; }
        [DataMember(Name = "schedule", Order = 10, EmitDefaultValue = false)] public SplitSchedule Schedule { get; set; }
    }

    /// <summary>
    /// De begrensde, persistente wachtrij voor meetgebeurtenissen en rondeaggregaten.
    ///
    /// De regels die dit bestand afdwingt:
    ///   1. Een rij verdwijnt pas als de server hem PER RIJ heeft bevestigd
    ///      (accepted, duplicates of superseded met dezelfde of hogere revisie).
    ///      Een HTTP 202 zonder dat bewijs ruimt niets op.
    ///   2. <c>stored:false</c> betekent: niets opruimen, reden bewaren, later opnieuw.
    ///   3. Elke rij houdt zijn UUID, ook na een herstart. De wachtrij staat op schijf
    ///      en wordt bij het laden weer opgebouwd.
    ///   4. Overloop weigert de nieuwe rij met reden; geen verdringing van onbevestigde rijen.
    ///      Er verdwijnt nooit iets zonder dat het geteld en benoemd is.
    ///   5. Herverzenden gebeurt met backoff, niet in een strakke lus.
    /// </summary>
    public sealed class MeasurementOutbox
    {
        private const int FileVersion = 2;
        // One binding per atomic snapshot. Never infer it from the login at Load.
        private string _storedBinding;
        // Display only. Never consult the host/fence or wait on store I/O from Status.
        private volatile string _statusBinding;
        private volatile string _publishedLapBinding;
        private volatile string _startupNotice = string.Empty;
        internal Action RequestStatusRefresh { private get; set; }

        internal string StatusSuffix
        {
            get
            {
                var binding = _statusBinding;
                return binding != null && binding == _publishedLapBinding
                    ? _startupNotice + " · Rondegegevens lokaal in wachtrij" : _startupNotice;
            }
        }

        internal void ResetStatusBinding(string binding, bool samePairing = false)
        {
            if (!samePairing) _startupNotice = string.Empty;
            _statusBinding = binding;
            RefreshStatus();
        }

        private void RefreshStatus()
        {
            // Only post an invalidation, never call UI observers under the store lock.
            try { RequestStatusRefresh?.Invoke(); }
            catch (Exception) { /* A closed dispatcher must not change a successful commit. */ }
        }

        private void PublishLapStatus()
        {
            var binding = _laps.Count == 0 ? null : _storedBinding;
            if (_publishedLapBinding == binding) return;
            _publishedLapBinding = binding;
            RefreshStatus();
        }

        private SplitSchedule _schedule;
        private Func<string> _authority;
        private bool _loadBlocked;
        private byte[] _published;
        private static readonly UTF8Encoding Utf8 = new UTF8Encoding(false, true);

        internal static string BindingKey(ObservationPairingBinding binding)
        {
            if (binding == null || !binding.IsComplete || binding.PairingGeneration > 9007199254740991L) return null;
            return binding.CaptureDeviceId.ToLowerInvariant() + "/" + binding.CaptureOwnerUserId.ToLowerInvariant()
                + "/" + binding.PairingGeneration.ToString(CultureInfo.InvariantCulture);
        }

        private Func<string> _sampleAuthority;
        internal void Bind(Func<string> authority, Func<string> sampleAuthority = null)
        {
            lock (_gate)
            {
                _authority = authority;
                _sampleAuthority = authority == null ? null : sampleAuthority;
            }
        }

        internal string SampleBinding
        {
            get { lock (_gate) { return (_sampleAuthority ?? _authority)?.Invoke(); } }
        }

        // ActiveBinding already enters the fence under _gate. Take the same order
        // for send feedback, holding both through persistence and rollback. Only
        // re-enter this outbox from feedback; take ledger snapshots beforehand.
        internal bool TryApplyFeedback(ObservationBindingFence fence, ObservationPairingBinding expected, Action feedback)
        {
            lock (_gate) return fence.TryExecuteIfCurrent(expected, feedback);
        }

        internal string ActiveBinding
        {
            get { lock (_gate) return _authority == null ? null : _authority(); }
        }

        private bool Current()
        {
            return !_loadBlocked && _storedBinding != null && _storedBinding == ActiveBinding;
        }

        // A prospective upgrade can allocate generation 1 again after loss of
        // settings. Never let a coincident key revive a pre-upgrade snapshot.
        internal bool PrepareFreshGeneration()
        {
            lock (_gate)
            {
                if (_loadBlocked) return false;
                if (_events.Count + _laps.Count == 0) return true;
                var prior = new Checkpoint(this);
                RetireRows();
                if (SaveLocked(true)) return true;
                prior.Restore();
                return false;
            }
        }

        private void RetireRows()
        {
            _schedule = null;
            if (_events.Count + _laps.Count > 0) LastDropReason = "binding_changed";
            DroppedEvents += _events.Count;
            DroppedLaps += _laps.Count;
            _events.Clear();
            _laps.Clear();
        }
        private readonly object _gate = new object();
        private readonly List<OutboxEntry> _events = new List<OutboxEntry>();
        private readonly List<OutboxEntry> _laps = new List<OutboxEntry>();
        private readonly string _path;
        private readonly OutboxLimits _limits;

        public MeasurementOutbox(string path) : this(path, new OutboxLimits()) { }

        public MeasurementOutbox(string path, OutboxLimits limits)
        {
            if (string.IsNullOrEmpty(path)) throw new ArgumentException("pad ontbreekt", "path");
            _path = path;
            _limits = limits ?? new OutboxLimits();
        }

        public int EventCount { get { lock (_gate) return _events.Count; } }
        public int LapCount { get { lock (_gate) return _laps.Count; } }
        public int DroppedEvents { get; private set; }
        public int DroppedLaps { get; private set; }
        public int RejectedEvents { get; private set; }
        public int RejectedLaps { get; private set; }
        /// <summary>Rijen die al bij het aanbieden zijn geweigerd (contractfout), met reden.</summary>
        public int RefusedEvents { get; private set; }
        public int RefusedLaps { get; private set; }
        public string LastRefusalReason { get; private set; }
        public string LastDropReason { get; private set; }
        public string LastBlockError { get; private set; }
        public string LastPersistenceError { get; private set; }
        public DateTime? LastConfirmedUtc { get; private set; }
        public string Path { get { return _path; } }

        // ------------------------------------------------------------- toevoegen

        /// <summary>
        /// Zet een meetgebeurtenis in de wachtrij. De rij wordt eerst gevalideerd: een
        /// rij die de Edge zeker weigert hoort hier niet in en wordt geteld als verlies.
        /// </summary>
        public bool Enqueue(MeasurementEventRecord record, out string reason)
        {
            if (record == null) { reason = "record_null"; return false; }
            var problems = record.Validate();
            if (problems.Count > 0)
            {
                // Expliciet verlies met reden: deze rij zou de Edge zeker weigeren.
                reason = problems[0];
                lock (_gate) { RefusedEvents++; LastRefusalReason = reason; }
                return false;
            }
            var entry = new OutboxEntry
            {
                Uid = record.EventUid,
                RequiresWear = record.WearBefore != null || record.WearAfter != null,
                Series = OutboxSeries.Events,
                RecordRevision = record.RecordRevision,
                RowJson = record.ToJson(),
                EnqueuedAtUtc = DateTime.UtcNow
            };
            return Add(entry, _events, _limits.MaxEvents, true, out reason);
        }

        /// <summary>Zit deze UUID nog in de wachtrij? (Na een ACK kan hij al weg zijn.)</summary>
        public bool Contains(string uid)
        {
            if (string.IsNullOrEmpty(uid)) return false;
            lock (_gate) { return Find(_events, uid) != null || Find(_laps, uid) != null; }
        }

        /// <summary>Zet een rondeaggregaat in de wachtrij (zelfde regels).</summary>
        public bool EnqueueLap(MeasurementLapSummaryRecord record, out string reason)
        {
            if (record == null) { reason = "record_null"; return false; }
            if (record.Observation != null) { reason = "observation_requires_ledger"; return false; }
            var problems = record.Validate();
            if (problems.Count > 0)
            {
                reason = problems[0];
                lock (_gate) { RefusedLaps++; LastRefusalReason = reason; }
                return false;
            }
            var entry = new OutboxEntry
            {
                Uid = record.SummaryUid,
                Series = OutboxSeries.Laps,
                RecordRevision = record.RecordRevision,
                RowJson = record.ToJson(),
                EnqueuedAtUtc = DateTime.UtcNow
            };
            return Add(entry, _laps, _limits.MaxLaps, false, out reason);
        }

        private bool Add(OutboxEntry entry, List<OutboxEntry> target, int capacity, bool isEvent, out string reason)
        {
            lock (_gate)
            {
                if (!MeasurementIds.IsUid(entry.Uid)) { reason = "uid_invalid"; return false; }
                if (string.IsNullOrEmpty(entry.RowJson)) { reason = "row_empty"; return false; }
                var binding = ActiveBinding;
                if (binding == null || _loadBlocked) { reason = _loadBlocked ? "load_blocked" : "binding_missing"; return false; }
                if (isEvent && !Permitted(entry)) { reason = "wear_disabled"; return false; }
                var prior = new Checkpoint(this);
                if (_storedBinding != binding)
                {
                    // Retire the inaccessible epoch only together with the first durable new row.
                    RetireRows();
                    _storedBinding = binding;
                }
                if (Find(target, entry.Uid) != null)
                {
                    // Dezelfde UUID twee keer aanbieden is geen tweede rij.
                    reason = "duplicate_uid";
                    return false;
                }
                if (target.Count >= capacity)
                {
                    prior.Restore();
                    if (isEvent) DroppedEvents++; else DroppedLaps++;
                    reason = LastDropReason = (isEvent ? "outbox_full:events:" : "outbox_full:laps:") + entry.Uid;
                    if (!SaveLocked()) prior.Restore();
                    return false;
                }
                entry.BindingKey = binding;
                target.Add(entry);
                reason = null;
                if (!SaveLocked()) { prior.Restore(); reason = LastPersistenceError; return false; }
                return true;
            }
        }

        // -------------------------------------------------------------- uitlezen

        // Both send paths select here, including after a restart. Defer wear rows
        // while sharing is off; never edit a persisted row, retry count or ACK.
        internal Func<bool> WearSharingEnabled { get; set; }
        internal WearLaunchGate WearLaunch { get; set; }

        /// <summary>
        /// De rijen die nu aangeboden mogen worden: nog niet aan de beurt zijn ze niet,
        /// en de volgorde is die van binnenkomst (oudste eerst).
        /// </summary>
        public OutboxBatch Due(DateTime nowUtc, int maxEvents, int maxLaps)
        {
            var batch = new OutboxBatch();
            lock (_gate)
            {
                if (!Current()) return batch;
                batch.Schedule = _schedule;
                Collect(_events, nowUtc, maxEvents, batch.Events, WearSharingEnabled != null && !WearSharingEnabled());
                Collect(_laps, nowUtc, maxLaps, batch.Laps);
            }
            return batch;
        }

        private static void Collect(List<OutboxEntry> source, DateTime nowUtc, int max, List<OutboxEntry> target, bool deferWear = false)
        {
            if (max <= 0) return;
            foreach (var entry in source)
            {
                if (target.Count >= max) return;
                if (!entry.Due(nowUtc)) continue;
                if (deferWear && entry.RequiresWear) continue;
                target.Add(entry);
            }
        }

        private bool Permitted(OutboxEntry entry)
        {
            return !entry.RequiresWear || WearSharingEnabled == null || WearSharingEnabled();
        }

        // Planners freeze rows, so compare provenance rather than clone references.
        private bool Offered(List<OutboxEntry> entries, List<OutboxEntry> source, OutboxSeries lane)
        {
            return entries != null && entries.TrueForAll(e => Current(e, source, lane) != null);
        }

        // ------------------------------------------------------------------- ACK

        // Mixed feedback must include observation rows even when no legacy row
        // travelled. Commit the plan before either queue can consume its ACK.
        internal void ScheduleMixed(MeasurementAckReport ack, ObservationPairingBinding binding,
            IList<ObservationOfferedRow> observations, IEnumerable<ObservationLedgerEntry> ledger)
        {
            lock (_gate)
            {
                var key = BindingKey(binding);
                if (_loadBlocked || key == null || ActiveBinding != key
                    || !Offered(ack.Batch.Events, _events, OutboxSeries.Events)
                    || !Offered(ack.Batch.Laps, _laps, OutboxSeries.Laps)) return;
                if (ack.Batch.IsEmpty && _schedule == null && !ack.Laps.OverBudget) return;
                var prior = new Checkpoint(this);
                if (_storedBinding != key)
                {
                    RetireRows();
                    _storedBinding = key;
                }
                ScheduleFeedback(ack, observations, ledger);
                if (!SaveLocked()) prior.Restore();
            }
        }

        private void ScheduleFeedback(MeasurementAckReport ack, IList<ObservationOfferedRow> observations,
            IEnumerable<ObservationLedgerEntry> ledger)
        {
            // A late response may still confirm exact rows, but must never
            // replace a newer partition or resurrect an already drained group.
            if (ack.Batch.Schedule != _schedule) return;
            _schedule = SplitSchedule.Advance(_schedule, ack, observations, _events.Concat(_laps), ledger);
        }

        /// <summary>
        /// Verwerkt het antwoord van de server. Alleen een bevestiging per rij haalt een
        /// rij weg; een afgewezen reeks (<c>stored:false</c>) laat alles staan met de
        /// reden erbij.
        /// </summary>
        public AckOutcome ApplyAck(MeasurementAckReport ack, DateTime nowUtc)
        {
            var outcome = new AckOutcome();
            if (ack == null)
            {
                outcome.Stored = false;
                outcome.BlockError = "ack_missing";
                LastBlockError = "ack_missing";
                return outcome;
            }
            lock (_gate)
            {
                if (!Current() || ack.Batch == null || ack.Batch.IsEmpty
                    || !Offered(ack.Batch.Events, _events, OutboxSeries.Events)
                    || !Offered(ack.Batch.Laps, _laps, OutboxSeries.Laps))
                    return new AckOutcome { BlockError = "stale_offer" };
                var prior = new Checkpoint(this);
                if (!ack.Batch.MixedFeedback) ScheduleFeedback(ack, null, null);
                var eventsStored = ApplySeries(ack.Events, ack.Batch == null ? null : ack.Batch.Events,
                    _events, true, outcome, nowUtc);
                var lapsStored = ApplySeries(ack.Laps, ack.Batch == null ? null : ack.Batch.Laps,
                    _laps, false, outcome, nowUtc);
                outcome.Stored = eventsStored && lapsStored && outcome.Removed > 0;
                if (!outcome.Stored)
                {
                    var reason = ack.Events != null && !eventsStored && !string.IsNullOrEmpty(ack.Events.BlockError)
                        ? ack.Events.BlockError
                        : ack.Laps != null && !lapsStored && !string.IsNullOrEmpty(ack.Laps.BlockError)
                            ? ack.Laps.BlockError
                            : (ack.Events != null && !eventsStored) || (ack.Laps != null && !lapsStored)
                                ? "not_stored"
                                : "ack_incomplete";
                    outcome.BlockError = reason;
                    LastBlockError = reason;
                }
                else
                {
                    LastBlockError = null;
                    if (outcome.Removed > outcome.RejectedEvents + outcome.RejectedLaps) LastConfirmedUtc = nowUtc;
                }
                if (!SaveLocked())
                {
                    prior.Restore();
                    return new AckOutcome { BlockError = LastBlockError = LastPersistenceError };
                }
            }
            return outcome;
        }

        private bool ApplySeries(AckSeriesReport series, List<OutboxEntry> batchEntries, List<OutboxEntry> target,
            bool isEvent, AckOutcome outcome, DateTime nowUtc)
        {
            var offered = batchEntries == null ? 0 : batchEntries.Count;
            if (offered == 0) return true;
            if (series == null || !series.Stored || series.BlockError != null) return false;

            var complete = true;
            var lane = isEvent ? OutboxSeries.Events : OutboxSeries.Laps;
            for (var index = 0; index < offered; index++)
            {
                var sent = batchEntries[index];
                var entry = Current(sent, target, lane);
                if (entry == null || !Unique(batchEntries, sent)) { complete = false; continue; }

                // Count every mention, even malformed ones. A conflicting index
                // invalidates both rows but not an unrelated third decision.
                var mentions = 0;
                AckId decision = null;
                foreach (var list in new[] { series.Accepted, series.Duplicates, series.Superseded })
                    foreach (var id in list)
                    {
                        if (id == null) continue;
                        var byId = SameUid(id.Uid, sent.Uid);
                        if (!byId && id.Index != index) continue;
                        mentions++;
                        if (byId && !id.InvalidIndex && (!id.Index.HasValue || id.Index == index)) decision = id;
                    }
                AckRejection rejected = null;
                foreach (var rejection in series.Rejected)
                {
                    if (rejection == null) continue;
                    var byId = SameUid(rejection.Uid, sent.Uid);
                    if (!byId && rejection.Index != index) continue;
                    mentions++;
                    if (!rejection.Invalid && byId && (!rejection.Index.HasValue || rejection.Index == index)
                        && rejection.Revision == sent.RecordRevision) rejected = rejection;
                }
                if (mentions == 1 && decision != null && decision.RecordRevision == sent.RecordRevision)
                {
                    target.Remove(entry);
                    if (series.Accepted.Contains(decision))
                    { if (isEvent) outcome.ConfirmedEvents++; else outcome.ConfirmedLaps++; }
                    else if (series.Duplicates.Contains(decision))
                    { if (isEvent) outcome.DuplicateEvents++; else outcome.DuplicateLaps++; }
                    else if (isEvent) outcome.SupersededEvents++; else outcome.SupersededLaps++;
                    continue;
                }
                complete = false;
                if (decision != null && decision.RecordRevision < sent.RecordRevision) outcome.KeptForNewerRevision++;
                if (mentions != 1 || rejected == null) continue;
                target.Remove(entry);
                outcome.LastRejectionReason = rejected.Reason;
                if (isEvent) { RejectedEvents++; outcome.RejectedEvents++; }
                else { RejectedLaps++; outcome.RejectedLaps++; }
            }
            return complete;
        }

        private static bool SameUid(string a, string b)
        {
            return string.Equals(a, b, StringComparison.OrdinalIgnoreCase);
        }

        private static bool Unique(List<OutboxEntry> rows, OutboxEntry sent)
        {
            var count = 0;
            foreach (var row in rows)
                if (row != null && row.Series == sent.Series && SameUid(row.Uid, sent.Uid)) count++;
            return count == 1;
        }

        private OutboxEntry Current(OutboxEntry sent, List<OutboxEntry> target, OutboxSeries lane)
        {
            if (sent == null || sent.Series != lane || !MeasurementIds.IsUid(sent.Uid)
                || string.IsNullOrEmpty(sent.RowJson)) return null;
            var entry = Find(target, sent.Uid);
            if (entry == null || entry.Incarnation != sent.Incarnation || entry.Series != lane
                || sent.BindingKey != entry.BindingKey || entry.BindingKey != _storedBinding || !Current()
                || entry.RequiresWear != sent.RequiresWear || !Permitted(entry)
                || entry.RecordRevision != sent.RecordRevision || entry.RowJson != sent.RowJson
                || !Unique(target, sent)) return null;
            // Metadata alone is not proof: the bytes must name this exact row.
            try
            {
                var row = MeasurementJson.DeserializeDictionary(sent.RowJson);
                var uidKey = lane == OutboxSeries.Events ? "eventUid" : "summaryUid";
                return SameUid(MeasurementAckParser.Text(row, uidKey), sent.Uid)
                    && ObservationAckResolver.ReadRevision(row) == sent.RecordRevision ? entry : null;
            }
            catch (FormatException) { return null; }
        }

        // --------------------------------------------------------------- opnieuw

        /// <summary>
        /// Na een poging: bij falen de teller omhoog en de volgende poging uitstellen met
        /// exponentiele backoff (begrensd). Bij succes gaat de teller terug naar nul.
        /// </summary>
        public void MarkAttempt(IEnumerable<OutboxEntry> entries, DateTime nowUtc, bool failed)
        {
            if (entries == null) return;
            lock (_gate)
            {
                if (!Current()) return;
                var prior = new Checkpoint(this);
                var offered = new List<OutboxEntry>(entries);
                var changed = false;
                foreach (var sent in offered)
                {
                    if (sent == null || !Unique(offered, sent)) continue;
                    var entry = Current(sent, sent.Series == OutboxSeries.Events ? _events : _laps, sent.Series);
                    if (entry == null || entry.Attempts != sent.Attempts || entry.NextAttemptUtc != sent.NextAttemptUtc) continue;
                    changed = true;
                    if (!failed)
                    {
                        entry.Attempts = 0;
                        entry.NextAttemptUtc = null;
                        continue;
                    }
                    entry.Attempts++;
                    if (_limits.MaxAttemptsPerEntry > 0 && entry.Attempts >= _limits.MaxAttemptsPerEntry)
                    {
                        // Opgegeven na het maximum: expliciet verlies met reden.
                        if (entry.Series == OutboxSeries.Events) { DroppedEvents++; LastDropReason = "max_attempts:" + entry.Uid; }
                        else { DroppedLaps++; LastDropReason = "max_attempts:" + entry.Uid; }
                        if (entry.Series == OutboxSeries.Events) _events.Remove(entry); else _laps.Remove(entry);
                        continue;
                    }
                    entry.NextAttemptUtc = nowUtc.AddSeconds(BackoffSeconds(entry.Attempts));
                }
                if (changed && !SaveLocked()) prior.Restore();
            }
        }

        public double BackoffSeconds(int attempts)
        {
            var exponent = Math.Max(0, attempts - 1);
            var seconds = _limits.BackoffBaseSeconds * Math.Pow(2, exponent);
            if (double.IsNaN(seconds) || double.IsInfinity(seconds)) return _limits.BackoffMaxSeconds;
            return Math.Min(seconds, _limits.BackoffMaxSeconds);
        }

        // ------------------------------------------------------------- persistentie

        // The lock hides tentative mutations. Roll back in place (including retry state)
        // so an already offered batch still refers to the same entries after failed IO.
        private sealed class Checkpoint
        {
            internal readonly Action Restore;
            internal Checkpoint(MeasurementOutbox box)
            {
                var binding = box._storedBinding;
                var schedule = box._schedule;
                var events = box._events.ToArray();
                var laps = box._laps.ToArray();
                var droppedEvents = box.DroppedEvents;
                var droppedLaps = box.DroppedLaps;
                var rejectedEvents = box.RejectedEvents;
                var rejectedLaps = box.RejectedLaps;
                var drop = box.LastDropReason;
                var confirmed = box.LastConfirmedUtc;
                var retries = new List<Action>();
                foreach (var row in events.Concat(laps))
                {
                    var attempts = row.Attempts;
                    var next = row.NextAttemptUtc;
                    retries.Add(() => { row.Attempts = attempts; row.NextAttemptUtc = next; });
                }
                Restore = () => {
                    box._storedBinding = binding;
                    box._schedule = schedule;
                    box._events.Clear(); box._events.AddRange(events);
                    box._laps.Clear(); box._laps.AddRange(laps);
                    box.DroppedEvents = droppedEvents; box.DroppedLaps = droppedLaps;
                    box.RejectedEvents = rejectedEvents; box.RejectedLaps = rejectedLaps;
                    box.LastDropReason = drop; box.LastConfirmedUtc = confirmed;
                    foreach (var retry in retries) retry();
                };
            }
        }

        /// <summary>
        /// Leest de wachtrij van schijf. Een onleesbaar bestand wordt apart gezet en telt
        /// als verlies; het mag nooit stil verdwijnen en ook nooit de plugin laten vallen.
        /// </summary>
        public void Load()
        {
            LoadCore();
        }

        internal void LoadWithDiagnostics(Action<string> warn)
        {
            // Only slots from this load, never persisted totals. Log outside the lock and I/O catch.
            var slots = LoadCore();
            if (slots.Events == 0 && slots.Laps == 0) return;
            _startupNotice = string.Format(CultureInfo.InvariantCulture,
                " · Bij deze start niet meegenomen: oude meetgegevens zonder koppeling (gebeurtenisregels: {0}, ronderegels: {1})",
                slots.Events, slots.Laps);
            try
            {
                warn(string.Format(CultureInfo.InvariantCulture, "unbound_v1 events={0} laps={1}", slots.Events, slots.Laps));
            }
            catch (Exception) { /* Local logging must not interrupt startup. */ }
        }

        private (int Events, int Laps) LoadCore()
        {
            lock (_gate)
            {
                _events.Clear();
                _laps.Clear();
                DroppedEvents = 0;
                DroppedLaps = 0;
                RejectedEvents = 0;
                RejectedLaps = 0;
                _storedBinding = null;
                _startupNotice = string.Empty;
                _publishedLapBinding = null;
                _schedule = null;
                _published = null;
                _loadBlocked = false;
                LastPersistenceError = LastDropReason = null;
                OutboxFileDto file = null;
                try
                {
                    using (var stream = File.OpenRead(_path))
                    {
                        if (stream.Length > _limits.MaxStoredBytes) throw new InvalidDataException();
                        using (var reader = new BinaryReader(stream))
                        {
                            _published = reader.ReadBytes((int)stream.Length);
                            var json = Utf8.GetString(_published);
                            file = MeasurementJson.Deserialize<OutboxFileDto>(json);
                            if (file != null && file.Version == 1)
                            {
                                LastDropReason = LastPersistenceError = "unbound_v1";
                                var events = file.Events?.Length ?? 0;
                                var laps = file.Laps?.Length ?? 0;
                                DroppedEvents = file.DroppedEvents + events;
                                DroppedLaps = file.DroppedLaps + laps;
                                return (events, laps);
                            }
                            if (file == null || file.Version != FileVersion || string.IsNullOrEmpty(file.Binding)
                                || file.Events == null || file.Laps == null || MeasurementJson.Serialize(file) != json)
                                throw new InvalidDataException();
                            _storedBinding = file.Binding;
                            // Scheduling hints can never be grounds to discard pending rows.
                            _schedule = file.Schedule?.Valid() == true ? file.Schedule : null;
                            Restore(file.Events, _events, _limits.MaxEvents, true);
                            Restore(file.Laps, _laps, _limits.MaxLaps, false);
                        }
                    }
                }
                catch (FileNotFoundException) { return default; }
                catch (DirectoryNotFoundException) { return default; }
                catch (Exception error)
                {
                    _loadBlocked = true;
                    _events.Clear(); _laps.Clear();
                    LastPersistenceError = "load_failed:" + error.GetType().Name;
                    if (_published != null && (error is SerializationException || error is InvalidDataException)) Quarantine();
                    return default;
                }
                PublishLapStatus();
                DroppedEvents += file.DroppedEvents;
                DroppedLaps += file.DroppedLaps;
                RejectedEvents += file.RejectedEvents;
                RejectedLaps += file.RejectedLaps;
                if (!string.IsNullOrEmpty(file.LastDropReason)) LastDropReason = file.LastDropReason;
                return default;
            }
        }

        private void Restore(OutboxEntryDto[] rows, List<OutboxEntry> target, int capacity, bool isEvent)
        {
            if (rows == null) return;
            foreach (var row in rows)
            {
                if (target.Count >= capacity || row == null || !MeasurementIds.IsUid(row.Uid)
                    || Find(target, row.Uid) != null || row.Series != (isEvent ? 0 : 1)
                    || row.RecordRevision < 1 || row.Attempts < 0 || !MeasurementTime.Parse(row.EnqueuedAt).HasValue
                    || (row.NextAttempt != null && !MeasurementTime.Parse(row.NextAttempt).HasValue)
                    || string.IsNullOrWhiteSpace(row.Row) || row.Row.TrimStart()[0] != '{') throw new InvalidDataException();
                var data = MeasurementJson.DeserializeDictionary(row.Row);
                var wear = data.ContainsKey("wearAfter") || data.ContainsKey("wearBefore");
                if (data.ContainsKey("observation") || (!isEvent && wear) || row.Permission != (wear ? "wear" : "central")
                    || !Equals(data[isEvent ? "eventUid" : "summaryUid"], row.Uid)
                    || !Equals(data["recordRevision"], (double)row.RecordRevision)) throw new InvalidDataException();
                var entry = new OutboxEntry
                {
                    Uid = row.Uid,
                    BindingKey = _storedBinding,
                    RequiresWear = wear,
                    Series = isEvent ? OutboxSeries.Events : OutboxSeries.Laps,
                    RecordRevision = row.RecordRevision < 1 ? 1 : row.RecordRevision,
                    RowJson = row.Row,
                    EnqueuedAtUtc = MeasurementTime.Parse(row.EnqueuedAt) ?? DateTime.UtcNow,
                    Attempts = row.Attempts < 0 ? 0 : row.Attempts,
                    NextAttemptUtc = MeasurementTime.Parse(row.NextAttempt)
                };
                target.Add(entry);
            }
        }

        /// <summary>Schrijft de wachtrij atomair weg. Fouten worden bewaard, niet gegooid.</summary>
        public void Save()
        {
            lock (_gate) { SaveLocked(); }
        }

        private bool SaveLocked(bool retireOnly = false)
        {
            if (retireOnly && _events.Count + _laps.Count != 0) return false;
            if (!retireOnly && !Current()) { LastPersistenceError = "inactive_binding"; return false; }
            try
            {
                var directory = System.IO.Path.GetDirectoryName(_path);
                if (!string.IsNullOrEmpty(directory) && !Directory.Exists(directory)) Directory.CreateDirectory(directory);
                var file = new OutboxFileDto
                {
                    Version = FileVersion,
                    Binding = _storedBinding,
                    Schedule = _schedule,
                    DroppedEvents = DroppedEvents,
                    DroppedLaps = DroppedLaps,
                    RejectedEvents = RejectedEvents,
                    RejectedLaps = RejectedLaps,
                    LastDropReason = LastDropReason,
                    Events = ToDtos(_events),
                    Laps = ToDtos(_laps)
                };
                var bytes = EncodeSnapshot(file);
                if (bytes.Length > _limits.MaxStoredBytes)
                {
                    LastPersistenceError = "outbox_too_large";
                    return false;
                }
                using (File.Open(_path + ".writer", FileMode.OpenOrCreate, FileAccess.Write, FileShare.None))
                    Publish(bytes, retireOnly);
                LastPersistenceError = null;
                return true;
            }
            catch (Exception error)
            {
                LastPersistenceError = "save_failed:" + error.GetType().Name;
                return false;
            }
        }

        // A late completion from another host cannot replace a newer snapshot.
        private void Publish(byte[] bytes, bool retireOnly)
        {
            if (_published != null)
            {
                using (var reader = new BinaryReader(File.OpenRead(_path)))
                    if (reader.BaseStream.Length != _published.Length || !reader.ReadBytes(_published.Length).SequenceEqual(_published))
                        throw new IOException();
            }
            var temporary = _path + ".tmp";
            try
            {
                using (var stream = new FileStream(temporary, FileMode.Create, FileAccess.Write, FileShare.None))
                {
                    stream.Write(bytes, 0, bytes.Length);
                    stream.Flush(true);
                }
                if (!retireOnly && !Current()) throw new IOException();
                if (_published != null) File.Replace(temporary, _path, null);
                else File.Move(temporary, _path);
                _published = bytes;
                PublishLapStatus();
            }
            finally { try { File.Delete(temporary); } catch (Exception) { } }
        }

        private static byte[] EncodeSnapshot(OutboxFileDto file)
        {
            // The same DataContract writer already emits UTF8. Keep the exact
            // length copy for _published, without a UTF16 round trip. This hint
            // is not a quota; check actual bytes before acquiring the writer.
            long capacity = 384;
            foreach (var entry in file.Events) capacity += EntryCapacityHint(entry);
            foreach (var entry in file.Laps) capacity += EntryCapacityHint(entry);
            using (var stream = new MemoryStream((int)Math.Min(capacity, 64 * 1024)))
            {
                new DataContractJsonSerializer(typeof(OutboxFileDto)).WriteObject(stream, file);
                return stream.ToArray();
            }
        }

        private static long EntryCapacityHint(OutboxEntryDto entry)
        {
            var length = entry.Row == null ? 0 : entry.Row.Length;
            return 256L + length + length / 4;
        }

        private static OutboxEntryDto[] ToDtos(List<OutboxEntry> entries)
        {
            var rows = new OutboxEntryDto[entries.Count];
            for (var index = 0; index < entries.Count; index++)
            {
                var entry = entries[index];
                rows[index] = new OutboxEntryDto
                {
                    Uid = entry.Uid,
                    Series = (int)entry.Series,
                    Permission = entry.RequiresWear ? "wear" : "central",
                    RecordRevision = entry.RecordRevision,
                    Row = entry.RowJson,
                    EnqueuedAt = MeasurementTime.Format(entry.EnqueuedAtUtc),
                    Attempts = entry.Attempts,
                    NextAttempt = MeasurementTime.Format(entry.NextAttemptUtc)
                };
            }
            return rows;
        }

        private void Quarantine()
        {
            try
            {
                var target = _path + ".corrupt-" + DateTime.UtcNow.ToString("yyyyMMddHHmmss");
                File.Copy(_path, target, true);
            }
            catch (Exception)
            {
                // Bewaren is een gunst, niet de hoofdzaak; het origineel blijft staan.
            }
        }

        private static OutboxEntry Find(List<OutboxEntry> source, string uid)
        {
            if (string.IsNullOrEmpty(uid)) return null;
            foreach (var entry in source)
                if (string.Equals(entry.Uid, uid, StringComparison.OrdinalIgnoreCase)) return entry;
            return null;
        }
    }

    /// <summary>
    /// Leest Edge recordRevision en de SQL-alias record_revision. Kale UID's tellen
    /// alleen als vermelding voor de conflictcontrole, nooit als bevestiging.
    /// </summary>
    public static class MeasurementAckParser
    {
        public const string ReasonInvalidAck = "ack_invalid";
        public const string ReasonNoMeasurements = "ack_without_measurements";

        public static MeasurementAckReport Parse(string json, OutboxBatch batch)
        {
            var report = new MeasurementAckReport();
            if (batch != null)
                report.Batch = new OutboxBatch
                {
                    Events = batch.Events?.ConvertAll(item => item?.Freeze()),
                    Schedule = batch.Schedule,
                    MixedFeedback = batch.MixedFeedback,
                    ObservationWaiting = batch.ObservationWaiting,
                    Laps = batch.Laps?.ConvertAll(item => item?.Freeze())
                };
            if (string.IsNullOrWhiteSpace(json))
            {
                report.Events.Stored = false;
                report.Events.BlockError = ReasonInvalidAck;
                report.Laps.Stored = false;
                report.Laps.BlockError = ReasonInvalidAck;
                return report;
            }
            Dictionary<string, object> root;
            try
            {
                root = MeasurementJson.DeserializeDictionary(json);
            }
            catch (Exception)
            {
                report.Events.Stored = false;
                report.Events.BlockError = ReasonInvalidAck;
                report.Laps.Stored = false;
                report.Laps.BlockError = ReasonInvalidAck;
                return report;
            }

            var measurements = Object(root, "measurements");
            var frameError = FrameRejected(root) ? ReasonInvalidAck : null;
            if (measurements == null)
            {
                // Een frame-ACK zonder rijbevestigingen is geen leveringsbewijs.
                var reason = string.IsNullOrEmpty(frameError) ? ReasonNoMeasurements : frameError;
                report.Events.Stored = false;
                report.Events.BlockError = reason;
                report.Laps.Stored = false;
                report.Laps.BlockError = reason;
                return report;
            }

            ReadSeries(Object(measurements, "events"), report.Events, frameError);
            ReadSeries(Object(measurements, "laps"), report.Laps, frameError);
            return report;
        }

        internal static bool FrameRejected(Dictionary<string, object> root)
        {
            object value;
            return (root.TryGetValue("error", out value) && value != null)
                || (root.TryGetValue("accepted", out value) && !true.Equals(value));
        }

        private static void ReadSeries(Dictionary<string, object> source, AckSeriesReport target, string frameError)
        {
            if (source == null)
            {
                target.Stored = false;
                target.BlockError = ReasonNoMeasurements;
                return;
            }
            object raw;
            int received = 0;
            if (frameError != null || (source.TryGetValue("received", out raw)
                && !ObservationAckResolver.StrictInteger(raw, 0, int.MaxValue, out received))
                || (source.TryGetValue("block_error", out raw) && raw != null && !(raw is string))
                || (source.TryGetValue("blockError", out raw) && raw != null)
                || (source.TryGetValue("stored", out raw) && !(raw is bool)))
            {
                target.BlockError = ReasonInvalidAck;
                return;
            }
            foreach (var key in new[] { "accepted", "duplicates", "superseded", "rejected" })
                if (source.ContainsKey(key) && Array(source, key) == null)
                {
                    target.BlockError = ReasonInvalidAck;
                    return;
                }
            target.Received = received;
            target.Accepted = Ids(source, "accepted");
            target.Duplicates = Ids(source, "duplicates");
            target.Superseded = Ids(source, "superseded");
            target.Rejected = Rejections(source, "rejected");
            target.BlockError = ObservationAckResolver.BoundedBlockCode(Text(source, "block_error"));
            if (source.TryGetValue("stored", out raw))
            {
                target.Stored = true.Equals(raw) && target.BlockError == null;
                target.OverBudget = false.Equals(raw) && target.BlockError == "payload_too_large"
                    && target.Accepted.Count + target.Duplicates.Count + target.Superseded.Count == 0;
            }
            else
            {
                // Geen 'stored' in het antwoord. Alleen als er niets is aangeboden en
                // niets is afgekeurd, zegt deze reeks niets en is "niets op te ruimen"
                // de juiste uitkomst. Zodra er een rij in het spel is, geldt: onbewezen
                // is niet opgeslagen.
                target.Stored = target.Received == 0 && target.Accepted.Count == 0
                    && target.Duplicates.Count == 0 && target.Superseded.Count == 0
                    && target.Rejected.Count == 0 && target.BlockError == null;
            }
        }

        private static List<AckId> Ids(Dictionary<string, object> source, string key)
        {
            var result = new List<AckId>();
            var values = Array(source, key);
            if (values == null) return result;
            foreach (var value in values)
            {
                if (value is string)
                {
                    var text = (string)value;
                    if (!string.IsNullOrEmpty(text)) result.Add(new AckId { Uid = text, RecordRevision = null });
                    continue;
                }
                var record = value as Dictionary<string, object>;
                if (record == null) continue;
                var index = ObservationAckResolver.ReadIndex(record);
                result.Add(new AckId
                {
                    Uid = Text(record, "id"), RecordRevision = ObservationAckResolver.ReadRevision(record),
                    Index = index, InvalidIndex = record.ContainsKey("index") && !index.HasValue
                });
            }
            return result;
        }

        private static List<AckRejection> Rejections(Dictionary<string, object> source, string key)
        {
            var result = new List<AckRejection>();
            var values = Array(source, key);
            if (values == null) return result;
            foreach (var value in values)
            {
                var record = value as Dictionary<string, object>;
                if (record == null) continue;
                var index = ObservationAckResolver.ReadIndex(record);
                result.Add(new AckRejection
                {
                    Uid = Text(record, "id"),
                    Invalid = (record.ContainsKey("index") && !index.HasValue) || string.IsNullOrWhiteSpace(Text(record, "reason")),
                    Revision = ObservationAckResolver.ReadRevision(record),
                    Index = index,
                    Reason = ObservationAckResolver.LegacyReason(Text(record, "reason") ?? "unknown"),
                    Stage = Text(record, "stage")
                });
            }
            return result;
        }

        internal static Dictionary<string, object> Object(Dictionary<string, object> source, string key)
        {
            if (source == null) return null;
            object value;
            if (!source.TryGetValue(key, out value)) return null;
            return value as Dictionary<string, object>;
        }

        internal static List<object> Array(Dictionary<string, object> source, string key)
        {
            if (source == null) return null;
            object value;
            if (!source.TryGetValue(key, out value)) return null;
            return value as List<object>;
        }

        internal static string Text(Dictionary<string, object> source, string key)
        {
            if (source == null) return null;
            object value;
            if (!source.TryGetValue(key, out value)) return null;
            var text = value as string;
            return string.IsNullOrEmpty(text) ? null : text;
        }


    }

}
