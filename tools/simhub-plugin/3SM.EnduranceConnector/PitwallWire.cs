using System;
using System.Globalization;
using System.IO;
using System.Runtime.Serialization;
using System.Runtime.Serialization.Json;
using System.Text;

namespace ThreeSM.EnduranceConnector
{
    /// <summary>
    /// Exact additieve stopEvidence-vorm die de server verwacht. Alle numerieke
    /// metingen zijn nullable en worden expliciet als null geserialiseerd als de
    /// lezer ze niet heeft; er zijn geen extra velden (en zeker geen afgeleide
    /// fuelFillStep of PitSvFuel).
    /// </summary>
    [DataContract]
    public sealed class V3StopEvidence
    {
        [DataMember(Name = "revision", Order = 1)] public int Revision { get; set; }
        [DataMember(Name = "transportSessionId", Order = 2)] public string TransportSessionId { get; set; }
        [DataMember(Name = "sequence", Order = 3)] public long Sequence { get; set; }
        [DataMember(Name = "observedSessionId", Order = 4)] public string ObservedSessionId { get; set; }
        [DataMember(Name = "trackId", Order = 5)] public int? TrackId { get; set; }
        [DataMember(Name = "carId", Order = 6)] public string CarId { get; set; }
        [DataMember(Name = "currentDriverId", Order = 7)] public string CurrentDriverId { get; set; }
        [DataMember(Name = "sessionTimeSeconds", Order = 8)] public double? SessionTimeSeconds { get; set; }
        [DataMember(Name = "completedLaps", Order = 9)] public int? CompletedLaps { get; set; }
        [DataMember(Name = "lapDistancePct", Order = 10)] public double? LapDistancePct { get; set; }
        [DataMember(Name = "fuelLitres", Order = 11)] public double? FuelLitres { get; set; }
        [DataMember(Name = "fuelLevelPct", Order = 12)] public double? FuelLevelPct { get; set; }
        [DataMember(Name = "driverCarFuelMaxLtr", Order = 13)] public double? DriverCarFuelMaxLtr { get; set; }
        [DataMember(Name = "driverCarMaxFuelPct", Order = 14)] public double? DriverCarMaxFuelPct { get; set; }
        [DataMember(Name = "classMaxFuelPct", Order = 15)] public double? ClassMaxFuelPct { get; set; }
        [DataMember(Name = "driverPitTrkPct", Order = 16)] public double? DriverPitTrkPct { get; set; }
        [DataMember(Name = "entryPct", Order = 17)] public double? EntryPct { get; set; }
        [DataMember(Name = "stallPct", Order = 18)] public double? StallPct { get; set; }
        [DataMember(Name = "exitPct", Order = 19)] public double? ExitPct { get; set; }
        [DataMember(Name = "visitEndSeconds", Order = 20)] public double? VisitEndSeconds { get; set; }
    }

    /// <summary>
    /// Pure producent van het stopEvidence-blok. Leest rauwe kanalen zonder
    /// iets af te leiden (geen PitSvFuel-stap) en neemt alleen een gemeten
    /// pitpassage over als de visit bevestigd is en in exact dezelfde context
    /// is waargenomen. Elke identiteits-, tijd- of boxwijziging, tow, jump of
    /// stale frame wist de passage; nooit wordt oude context hergebruikt.
    /// </summary>
    public sealed class PitwallWire
    {
        private const int Revision = 1;

        private bool _hasContext;
        private string _contextKey;
        private long _lastSequence;
        private double _lastTime;
        private int _lastCompletedLaps;
        private double _lastPosition;

        private bool _inLane;
        private double? _laneStart;
        private double _beforeEntry;
        private double? _laneStallPct;

        private bool _hasPassage;
        private double _passageEntry;
        private double _passageStall;
        private double _passageExit;
        private double _passageEndSeconds;

        public void Reset()
        {
            _hasContext = false;
            _contextKey = null;
            _lastSequence = 0;
            _lastTime = 0;
            _lastCompletedLaps = 0;
            _inLane = false;
            _laneStallPct = null;
            _hasPassage = false;
            _passageEntry = 0;
            _passageStall = 0;
            _passageExit = 0;
            _passageEndSeconds = 0;
        }

        public V3StopEvidence Observe(TelemetryEnvelopeV3 frame, RawChannelReader raw, PitVisitEvidence visit)
        {
            try
            {
                var sample = ObserveCore(frame, raw, visit);
                if (sample == null) Reset();
                return _inLane ? null : sample;
            }
            catch (Exception) { Reset(); return null; } // optional channels must never stop core telemetry
        }

        private V3StopEvidence ObserveCore(TelemetryEnvelopeV3 frame, RawChannelReader raw, PitVisitEvidence visit)
        {
            if (frame == null || raw == null || frame.Identity == null || frame.Session == null
                || frame.Timing == null || frame.Track == null || frame.Fuel == null
                || frame.Session.IsInCar != true || frame.Session.PitLaneOpen != true
                || frame.Session.SessionState != "racing" || raw.ReadSessionPhase() != "racing"
                || !string.Equals(frame.Session.SessionType, "Race", StringComparison.OrdinalIgnoreCase)
                || raw.StopFlag("IsOnTrackCar") != true || raw.StopFlag("IsOnTrack") != true
                || raw.StopFlag("PitsOpen") != true || raw.StopNumber("PlayerCarTowTime") != 0
                || raw.StopFlag("OnPitRoad") != frame.Track.OnPitRoad)
            {
                return null;
            }

            // Fail closed on the identity the server binds the block to.
            if (!HasText(frame.TransportSessionId) || !HasText(frame.Identity.CurrentDriverId)
                || !HasText(frame.Identity.CarId) || !frame.Identity.TrackId.HasValue
                || !HasText(frame.Session.ObservedSessionId) || !HasText(frame.Session.SessionType))
            {
                return null;
            }

            int player;
            int driverCarIdx;
            if (!TryIndex(raw.StopNumber("PlayerCarIdx"), out player)
                || !TryIndex(raw.StopNumber("DriverCarIdx", true), out driverCarIdx)
                || player != driverCarIdx)
            {
                return null;
            }

            // The stop model only serves the player's own, non-electric car.
            if (raw.PlayerElectric(player) != false)
            {
                return null;
            }

            var onPitValue = frame.Track.OnPitRoad;
            if (!onPitValue.HasValue)
            {
                return null;
            }
            var onPitRoad = onPitValue.Value;

            var stallFlag = raw.StopFlag("PlayerCarInPitStall");
            if (!stallFlag.HasValue || (stallFlag.Value && !onPitRoad))
            {
                return null;
            }

            var serviceActive = raw.StopFlag("PitstopActive");
            if (!serviceActive.HasValue || (serviceActive.Value && !onPitRoad))
            {
                return null;
            }

            var timeValue = frame.Session.SessionTimeSeconds;
            var lapsValue = frame.Timing.CompletedLaps;
            var lapDistValue = frame.Track.LapDistancePct;
            if (!timeValue.HasValue || !IsFinite(timeValue.Value)
                || !lapsValue.HasValue
                || !lapDistValue.HasValue || !IsFinite(lapDistValue.Value)
                || lapDistValue.Value < 0 || lapDistValue.Value > 1)
            {
                return null;
            }

            var fuelLitres = frame.Fuel.FuelLitres;
            if (!raw.MatchesStopReading("FuelLevel", fuelLitres) ||
                raw.StopNumber("LapCompleted") != lapsValue || raw.StopNumber("SessionTime") != timeValue ||
                !raw.MatchesStopReading("LapDistPct", lapDistValue)) return null;

            var fuelLevelPct = raw.StopNumber("FuelLevelPct");
            if (fuelLevelPct.HasValue && !(fuelLevelPct.Value > 0 && fuelLevelPct.Value <= 1))
            {
                fuelLevelPct = null;
            }

            var driverFuelMaxLitres = raw.StopNumber("DriverCarFuelMaxLtr", true);
            if (driverFuelMaxLitres.HasValue && !(driverFuelMaxLitres.Value > 0 && IsFinite(driverFuelMaxLitres.Value)))
            {
                driverFuelMaxLitres = null;
            }

            var driverMaxPct = raw.StopNumber("DriverCarMaxFuelPct", true);
            if (driverMaxPct.HasValue && !(driverMaxPct.Value > 0 && driverMaxPct.Value <= 1))
            {
                driverMaxPct = null;
            }

            var classMaxPct = raw.PlayerClassFuelFraction(player);
            if (classMaxPct.HasValue && !(classMaxPct.Value > 0 && classMaxPct.Value <= 1))
            {
                classMaxPct = null;
            }

            var boxPct = raw.StopNumber("DriverPitTrkPct", true);
            if (boxPct.HasValue && !IsPoint(boxPct.Value))
            {
                boxPct = null;
            }

            var contextKey = ContextKey(frame, boxPct) + "|" + player.ToString(CultureInfo.InvariantCulture);
            var reset = !_hasContext
                || !string.Equals(contextKey, _contextKey, StringComparison.Ordinal);
            if (!reset)
            {
                // Unwrap with completed laps: a real line crossing is continuous,
                // a changed lap counter at the same position is not.
                var progress = (double)lapsValue.Value - _lastCompletedLaps + lapDistValue.Value - _lastPosition;
                if (frame.Sequence != _lastSequence + 1
                    || timeValue.Value < _lastTime
                    || timeValue.Value - _lastTime > PitVisitLearner.MaxJumpSeconds
                    || Math.Abs(progress) > PitVisitLearner.MaxJumpPct
                    || (timeValue.Value == _lastTime && progress != 0)
                    || lapsValue.Value < _lastCompletedLaps)
                {
                    reset = true;
                }
            }
            if (reset) Reset();

            var wasInLane = _inLane;
            if (onPitRoad)
            {
                if (!wasInLane)
                {
                    // A new pit visit starts: a previous passage is not this visit.
                    _laneStart = reset ? (double?)null : timeValue;
                    _beforeEntry = _lastTime;
                    _hasPassage = false;
                    _laneStallPct = null;
                }
                _inLane = true;
                if (stallFlag.HasValue && stallFlag.Value && !_laneStallPct.HasValue)
                {
                    _laneStallPct = lapDistValue.Value;
                }
            }
            else
            {
                if (visit != null)
                {
                    RecordVisit(visit, timeValue.Value, boxPct, wasInLane);
                }
                if (wasInLane) _laneStallPct = null;
                _inLane = false;
            }

            _hasContext = true;
            _contextKey = contextKey;
            _lastSequence = frame.Sequence;
            _lastTime = timeValue.Value;
            _lastCompletedLaps = lapsValue.Value;
            _lastPosition = lapDistValue.Value;

            var evidence = new V3StopEvidence
            {
                Revision = Revision,
                TransportSessionId = frame.TransportSessionId,
                Sequence = frame.Sequence,
                ObservedSessionId = frame.Session.ObservedSessionId,
                TrackId = frame.Identity.TrackId,
                CarId = frame.Identity.CarId,
                CurrentDriverId = frame.Identity.CurrentDriverId,
                SessionTimeSeconds = timeValue,
                CompletedLaps = lapsValue,
                LapDistancePct = lapDistValue,
                FuelLitres = fuelLitres,
                FuelLevelPct = fuelLevelPct,
                DriverCarFuelMaxLtr = driverFuelMaxLitres,
                DriverCarMaxFuelPct = driverMaxPct,
                ClassMaxFuelPct = classMaxPct,
                DriverPitTrkPct = boxPct,
                EntryPct = _hasPassage ? (double?)_passageEntry : null,
                StallPct = _hasPassage ? (double?)_passageStall : null,
                ExitPct = _hasPassage ? (double?)_passageExit : null,
                VisitEndSeconds = _hasPassage ? (double?)_passageEndSeconds : null
            };
            return evidence;
        }

        private void RecordVisit(PitVisitEvidence visit, double timeSeconds, double? boxPct, bool wasInLane)
        {
            if (visit == null || !visit.Accepted || visit.Jumped)
            {
                _hasPassage = false;
                return;
            }
            if (!wasInLane || !_laneStallPct.HasValue || !boxPct.HasValue || !_laneStart.HasValue
                // Both tick edges must fall inside the exact corresponding V3 intervals.
                || !(visit.EntrySeconds > _beforeEntry && visit.EntrySeconds <= _laneStart.Value)
                || !(visit.ExitSeconds > _lastTime && visit.ExitSeconds <= timeSeconds)
                || !IsFinite(visit.LaneSeconds) || Math.Abs(visit.ExitSeconds - visit.EntrySeconds - visit.LaneSeconds) > 0.001)
            {
                _hasPassage = false;
                return;
            }
            if (!IsPoint(visit.EntryPct) || !IsPoint(visit.ExitPct) || !IsPoint(_laneStallPct.Value)
                || !IsPoint(boxPct.Value) || !(timeSeconds > 0 && IsFinite(timeSeconds)))
            {
                _hasPassage = false;
                return;
            }
            _passageEntry = visit.EntryPct;
            _passageStall = _laneStallPct.Value;
            _passageExit = visit.ExitPct;
            _passageEndSeconds = visit.ExitSeconds;
            _hasPassage = true;
        }

        private static string ContextKey(TelemetryEnvelopeV3 frame, double? boxPct)
        {
            var builder = new StringBuilder(256);
            AppendText(builder, frame.TransportSessionId);
            builder.Append('|');
            AppendText(builder, frame.Session.ObservedSessionId);
            builder.Append('|');
            AppendText(builder, frame.Identity.CurrentDriverId);
            builder.Append('|');
            AppendText(builder, frame.Identity.CarId);
            builder.Append('|');
            if (frame.Identity.TrackId.HasValue)
                builder.Append(frame.Identity.TrackId.Value.ToString(CultureInfo.InvariantCulture));
            builder.Append('|');
            AppendText(builder, frame.Session.SessionType);
            builder.Append('|');
            if (boxPct.HasValue) builder.Append(boxPct.Value.ToString("R", CultureInfo.InvariantCulture));
            return builder.ToString();
        }

        private static void AppendText(StringBuilder builder, string value)
        {
            if (value != null) builder.Append(value.Length).Append(':').Append(value);
        }

        private static bool HasText(string value)
        {
            return !string.IsNullOrEmpty(value) && value.Trim().Length > 0;
        }

        private static bool IsFinite(double value)
        {
            return !double.IsNaN(value) && !double.IsInfinity(value);
        }

        private static bool IsPoint(double value)
        {
            return IsFinite(value) && value >= 0 && value < 1;
        }

        private static bool TryIndex(double? value, out int index)
        {
            index = -1;
            if (!value.HasValue || !IsFinite(value.Value)) return false;
            if (value.Value < 0 || value.Value >= RawChannelReader.CarSlots || value.Value != Math.Truncate(value.Value)) return false;
            index = (int)value.Value;
            return true;
        }

        /// <summary>
        /// Voegt stopEvidence als laatste lid toe, alleen binnen de resterende
        /// bytes. Overschrijden of al aanwezig betekent ongewijzigd teruggeven;
        /// bestaande metingen en pace worden nooit verdrongen.
        /// </summary>
        public static string AppendWithinBudget(string body, V3StopEvidence evidence, int bodyCap = 24000)
        {
            if (evidence == null || string.IsNullOrEmpty(body) || bodyCap <= 0) return body;
            try { return AppendCore(body, evidence, bodyCap); }
            catch (Exception) { return body; }
        }

        private static string AppendCore(string body, V3StopEvidence evidence, int bodyCap)
        {
            if (MeasurementJson.FrameDeclaresMember(body, "stopEvidence")) return body;
            string json;
            using (var stream = new MemoryStream())
            {
                new DataContractJsonSerializer(typeof(V3StopEvidence)).WriteObject(stream, evidence);
                json = Encoding.UTF8.GetString(stream.ToArray());
            }
            var member = "\"stopEvidence\":" + json;
            if (Encoding.UTF8.GetByteCount(body) + Encoding.UTF8.GetByteCount(member) + 1 > bodyCap)
            {
                return body;
            }
            return MeasurementJson.InjectIntoFrame(body, member);
        }
    }
}
