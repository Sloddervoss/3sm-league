namespace ThreeSM.EnduranceConnector
{
    using System;
    using System.Collections.Generic;
    using System.Globalization;
    using System.Runtime.Serialization;

    // Per callback, nooit uit het latere uploadframe. Alleen de policytijd van
    // de onderhandelde capability mag een afzonderlijke route reserveren.
    internal sealed class PitVisitTick
    {
        internal string Binding, Segment, Version, PolicyTime;
        internal int PolicyVersion;
        internal long AuthorityEpoch;
        internal object VisitConsent { get; set; }
        internal DateTime Utc;
        internal bool? StartSequence;
        internal bool? InPitStall;
        internal double? FuelLitres;
        internal bool Dedicated { get { return PolicyTime != null || PolicyVersion != 0; } }
        internal const string Stamp = "yyyy-MM-dd'T'HH:mm:ss.ffffff'Z'";

        internal static string Key(ObservationPairingBinding binding)
        {
            if (binding == null || !binding.IsComplete) return null;
            return binding.CaptureDeviceId.ToLowerInvariant() + "/" + binding.CaptureOwnerUserId.ToLowerInvariant()
                + "/" + binding.PairingGeneration.ToString(CultureInfo.InvariantCulture);
        }

        internal PitVisitTick Snapshot() { return (PitVisitTick)MemberwiseClone(); }

        internal bool SameAuthority(PitVisitTick prior)
        {
            return prior != null && Binding == prior.Binding && AuthorityEpoch == prior.AuthorityEpoch && VisitConsent == prior.VisitConsent
                && Segment == prior.Segment && Version == prior.Version
                && PolicyTime == prior.PolicyTime && PolicyVersion == prior.PolicyVersion;
        }

        internal bool Valid(string transport, V3Session session, V3Identity id)
        {
            return !string.IsNullOrEmpty(Binding) && StartSequence == false && Utc.Kind == DateTimeKind.Utc
                && (PolicyVersion == 1 || PolicyVersion == 2)
                && PolicyStarted(PolicyTime, Utc)
                && HexId(Segment, "seg-", 12) && ValidVersion(Version) && HexId(transport, "simhub-", 32)
                && ValidRace(session.ObservedSessionId)
                && session.SessionType == "Race" && session.SessionTimeSeconds <= 604800
                && Text(id.CurrentDriverId) && Text(id.CarId) && (id.TrackConfig == null || Text(id.TrackConfig));
        }

        // Fast path only for the exact Gregorian wire shape. Leave exceptional
        // cases (including OS leap-second support) to the original parser.
        private static bool PolicyStarted(string stamp, DateTime utc)
        {
            if (stamp != null && stamp.Length == 27 && stamp[4] == '-' && stamp[7] == '-' && stamp[10] == 'T'
                && stamp[13] == ':' && stamp[16] == ':' && stamp[19] == '.' && stamp[26] == 'Z')
            {
                int year = Digits(stamp, 0, 4), month = Digits(stamp, 5, 2), day = Digits(stamp, 8, 2);
                int hour = Digits(stamp, 11, 2), minute = Digits(stamp, 14, 2), second = Digits(stamp, 17, 2);
                int micros = Digits(stamp, 20, 6);
                if (year > 0 && month >= 1 && month <= 12 && day > 0 && day <= DateTime.DaysInMonth(year, month)
                    && hour >= 0 && hour < 24 && minute >= 0 && minute < 60 && second >= 0 && second < 60 && micros >= 0)
                {
                    var time = new DateTime(year, month, day, hour, minute, second, DateTimeKind.Utc);
                    return time.Ticks + micros * 10L <= utc.Ticks;
                }
            }
            DateTime policy;
            return DateTime.TryParseExact(stamp, Stamp, CultureInfo.InvariantCulture,
                DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal, out policy) && policy <= utc;
        }

        private static int Digits(string text, int offset, int count)
        {
            int value = 0;
            for (int i = offset; i < offset + count; ++i)
            {
                int digit = text[i] - '0';
                if (digit < 0 || digit > 9) return -1;
                value = value * 10 + digit;
            }
            return value;
        }

        // These wire identifiers use ASCII, not culture-specific digits. Check
        // the live strings on every callback without consulting the host regex cache.
        private static bool HexId(string value, string prefix, int digits)
        {
            if (value == null || value.Length != prefix.Length + digits || !value.StartsWith(prefix, StringComparison.Ordinal)) return false;
            for (int i = prefix.Length; i < value.Length; ++i)
            {
                char c = value[i];
                if (!(c >= '0' && c <= '9') && !(c >= 'a' && c <= 'f')) return false;
            }
            return true;
        }

        private static bool ValidVersion(string version)
        {
            if (version == null || version.Length < 7 || version.Length > 23) return false;
            int dots = 0, digits = 0;
            foreach (char c in version)
            {
                if (c == '.' && digits > 0) { dots++; digits = 0; }
                else if (c < '0' || c > '9' || ++digits > 5) return false;
            }
            return dots == 3 && digits > 0;
        }

        // A canonical, unsigned decimal is ordered by length, then ordinally.
        private static bool DecimalAtMost(string value, int start, int end, string max)
        {
            int digits = end - start;
            if (digits <= 0 || digits > max.Length || (digits > 1 && value[start] == '0')) return false;
            for (int i = start; i < end; ++i) if (value[i] < '0' || value[i] > '9') return false;
            return digits < max.Length || string.CompareOrdinal(value, start, max, 0, digits) <= 0;
        }

        private static bool ValidRace(string race)
        {
            if (race == null || race.Length < 11 || race.Length > 25) return false;
            int start;
            if (race.StartsWith("sim-sub", StringComparison.Ordinal) || race.StartsWith("sim-uid", StringComparison.Ordinal)) start = 7;
            else if (race.StartsWith("sim-event", StringComparison.Ordinal)) start = 9;
            else return false;
            int dash = race.IndexOf('-', start);
            return race[start] != '0' && DecimalAtMost(race, start, dash, "2147483647")
                && dash + 1 < race.Length && race[dash + 1] == 's'
                && DecimalAtMost(race, dash + 2, race.Length, "1000");
        }

        private static bool Text(string value)
        {
            if (string.IsNullOrWhiteSpace(value) || value.Length > 240 || value != value.Trim()) return false;
            int count = 0;
            for (int i = 0; i < value.Length; i++)
            {
                if (++count > 120 || char.IsControl(value[i])) return false;
                if (!char.IsSurrogate(value[i])) continue;
                if (!char.IsSurrogatePair(value, i)) return false;
                i++;
            }
            return true;
        }
    }

    // Copy scalars before the next direct read reuses the SDK buffer. The
    // direct SDK position and clock belong together; F2 keeps its raw edges.
    internal sealed class PitGateSdk
    {
        internal readonly int Sequence;
        internal readonly double? Player, Incidents, Pct, Laps, Session, Unique, Wetness, Lane, Stall;

        private PitGateSdk(IrSdkImage image)
        {
            Sequence = image.TickCount;
            Player = image.ReadScalar("PlayerCarIdx", IrSdkImage.TypeInt);
            Incidents = image.ReadScalar("PlayerCarMyIncidentCount", IrSdkImage.TypeInt);
            Pct = image.ReadScalar("LapDistPct", IrSdkImage.TypeFloat);
            Laps = image.ReadScalar("LapCompleted", IrSdkImage.TypeInt);
            Session = image.ReadScalar("SessionNum", IrSdkImage.TypeInt);
            Unique = image.ReadScalar("SessionUniqueID", IrSdkImage.TypeInt);
            Wetness = image.ReadScalar("TrackWetness", IrSdkImage.TypeInt);
            Lane = image.ReadScalar("OnPitRoad", IrSdkImage.TypeBool);
            Stall = image.ReadScalar("PlayerCarInPitStall", IrSdkImage.TypeBool);
        }

        internal static PitGateSdk Read(IrSdkImage image)
        {
            if (image == null || !image.Connected || image.ReadScalar("SessionState", IrSdkImage.TypeInt) != 4
                || !PitVisitLearner.RacingFlags((uint?)image.ReadScalar("SessionFlags", IrSdkImage.TypeBitField))) return null;
            return new PitGateSdk(image);
        }
    }

    // Per callback. Neither output is an ACK or permission to upload facts.
    internal sealed class PitVisitCapture
    {
        internal readonly TelemetrySample Sample;
        internal readonly PitGateSdk Sdk;
        internal readonly Func<string, bool> Enqueue;
        internal PitVisitSupplement Stop, Gate;
        internal PitVisitCapture(TelemetrySample sample, PitGateSdk sdk, Func<string, bool> enqueue)
        { Sample = sample; Sdk = sdk; Enqueue = enqueue; }
    }

    internal sealed class PitVisitSupplement
    {
        internal readonly string ParentJson, VisitUid;
        internal readonly double WaitingSeconds, StallStandingSeconds, UnknownStandingSeconds;
        internal readonly double? FuelBeforeLitres, FuelAfterLitres;
        internal readonly PitGateResult Result;
        private readonly Lazy<PitVisitBody> parent;

        // The gate can arrive after the visit was ACKed. Share only the private
        // decode of these exact bytes, never the decision for a grant window.
        internal bool MatchesOrigin(DateTime since, double simSince, string connector)
        {
            var body = parent.Value;
            return body.visitUid == VisitUid && body.connectorVersion == connector && since.Kind == DateTimeKind.Utc
                && since < PitVisitDeliveryWire.Stamp(body.entry.capturedAt) && simSince >= 0 && simSince < body.entry.sessionTimeSeconds;
        }

        internal PitVisitSupplement(string json, PitVisitEvidence stop)
        {
            ParentJson = json;
            parent = new Lazy<PitVisitBody>(() => MeasurementJson.Deserialize<PitVisitBody>(json),
                System.Threading.LazyThreadSafetyMode.PublicationOnly); // don't cache a failed read
            VisitUid = stop.VisitUid;
            WaitingSeconds = stop.WaitingSeconds;
            StallStandingSeconds = stop.StallStandingSeconds;
            UnknownStandingSeconds = stop.UnknownStandingSeconds;
            FuelBeforeLitres = stop.FuelBeforeLitres;
            FuelAfterLitres = stop.FuelAfterLitres;
        }

        internal PitVisitSupplement(PitVisitSupplement stop, PitGateResult result)
        {
            ParentJson = stop.ParentJson;
            parent = stop.parent;
            VisitUid = result.VisitUid.ToString("D");
            Result = result;
        }
    }

    [DataContract]
    internal sealed class PitVisitBoundary
    {
        [DataMember] public string capturedAt;
        [DataMember] public double sessionTimeSeconds, lapDistancePct;
        [DataMember] public bool onPitRoad;
    }

    [DataContract]
    internal sealed class PitVisitBody
    {
        [DataMember] public string visitUid, transportSessionId, observedSessionId, segmentId;
        [DataMember] public string currentDriverId, carId, trackConfig, connectorVersion, policyUpdatedAt;
        [DataMember] public int revision, trackId, playerCarIdx, policyVersion;
        [DataMember] public string sessionType, sessionState, skipped;
        [DataMember] public bool isInCar, isStartSequence, jumped;
        [DataMember] public PitVisitBoundary entry, exit;
        [DataMember] public double laneSeconds, standingSeconds;
        [DataMember] public double? stretchSeconds;
    }

    /// <summary>
    /// Leert per circuit waar de pitstraat begint en eindigt, en hoe lang dat stuk
    /// baan op racetempo duurt (de "stretch"). Daarmee kan de server het echte
    /// pitverlies uitrekenen — pitstraattijd min stretch — in plaats
    /// van een vaste aanname te doen.
    ///
    /// Zuiver rekenwerk: geen SimHub- of iRacing-types, geen tijd, geen I/O. De
    /// plugin voert per meetlus één <see cref="Update"/> uit en verstuurt het
    /// bewijsstuk zodra een bezoek eindigt. Alles wat het niet zeker weet laat het
    /// leeg of verwerpt het; er wordt nooit een waarde verzonnen.
    /// </summary>
    public sealed class PitVisitLearner
    {
        /// <summary>Aantal bewaarde metingen per lijst; oudere vallen weg.</summary>
        public const int MaxSamples = 50;

        /// <summary>Onder dit aantal metingen is een geleerd pitpunt of stretch niet bruikbaar.</summary>
        public const int MinSamples = 3;

        // Controleer elke tick, bewaar circa 10 Hz plus de laatste tick voor de streep.
        private const int MaxTraceLaps = 12;
        private const int MaxPoints = 8192;
        private const double MaxPendingSeconds = 10;
        private const double MaxDetailGap = .25;
        private const int MaxCounterRepeats = 16;

        /// <summary>Een pitovergang die langer duurde dan dit is geen vloeiende overgang (tow/reset).</summary>
        public const double MaxJumpSeconds = 2.0;

        /// <summary>Een sprong in baanpositie groter dan dit betekent dat de auto niet reed.</summary>
        public const double MaxJumpPct = 0.02;

        /// <summary>Stilstand bewijst op zichzelf geen pitvak of service.</summary>
        public const double StillSpeedKph = 2.0;

        public const double MinLaneSeconds = 3.0;
        public const double MaxLaneSeconds = 300.0;
        public const double MaxStandingSeconds = 180.0;
        public const double MaxSlowFactor = 1.3;

        private const double PitPointTolerance = 0.01;


        private sealed class Visit
        {
            public double EntryPct;
            public double StartSeconds;
            public double StillSeconds;
            public double Waiting, Stall;
            public bool? LastStall;
            public bool ContinuousRoll;
            public bool LastStill, SpeedConflict;
            public double? FuelBefore, FuelAfter;
            public DateTime ExitUtc;
            public bool Jumped;
        }

        // Snapshot the original crossing, not a mutable callback or SDK buffer.
        private sealed class CounterWait
        {
            public DateTime CrossingUtc, LastUtc;
            public int Repeats, Completed;
            public double Speed;
            public bool? Stall, LapValid;
            public double? Fuel, LastLap;
            public bool Fallback;
            public uint? Flags;
        }

        private sealed class CarState
        {
            public bool InLane;
            public bool Valid;
            public double PositionPct;
            public double SessionSeconds;
            public Visit Visit;
            public PitVisitTick Context;
            public PitVisitBody Reserved;
            public CounterWait Counter;
            public bool AwaitCounter { get { return Counter != null; } }
            public readonly List<Trace> Laps = new List<Trace>();
            public int? Incidents;
            public bool LastClean;
            public PitVisitEvidence Pending;
            public int? PlayerIndex;
            public string PlayerRowName;

            // Cache only derived strings for this trace. Compare scalar snapshots,
            // not references to mutable V3 frames, ticks or SDK buffers.
            public (string Transport, string Session) RaceParts;
            public (int? Track, string Config, string Car, string Driver, string Name) IdentityParts;
            public string RaceKey, TrackKey;
        }

        private readonly List<double> _entries = new List<double>();
        private readonly List<double> _exits = new List<double>();

        private readonly List<double> _laneMoving = new List<double>();
        private CarState _car = new CarState();
        private readonly PitGateTracker _gates = new PitGateTracker();
        private PitVisitSupplement _gateParent;
        private bool _tracking;
        private bool _outsideStall;
        // Guarded by _gates. Reuse formatted keys only for identical source values;
        // permission, clocks, evidence and SDK continuity are still checked per tick.
        private (string Race, string Binding, string Segment, string Version, string PolicyTime,
            int PolicyVersion, long AuthorityEpoch, int? Incidents, double? Unique, double? Session) _epochParts;
        private (string Car, int? Player, double? Wetness, double TemperatureBand) _conditionParts;
        private string _gateEpoch, _gateCar, _gateConditions;

        internal void InterruptGates()
        {
            lock (_gates)
            {
                if (_tracking) _gates.Reset();
                _tracking = false;
                _outsideStall = false;
                _gateParent = null;
                _epochParts = default;
                _conditionParts = default;
                _gateEpoch = _gateCar = _gateConditions = null;
            }
        }
        private string _trackKey;
        private double? _entry;
        private double? _exit;

        /// <summary>Laatst geleerde stretch in seconden, of null als er nog te weinig metingen zijn.</summary>
        public double? StretchSeconds { get; private set; }

        /// <summary>Geleerd aantal pitbezoeken (met en zonder stilstaan) op dit circuit.</summary>
        public int Visits
        {
            get { return _entries.Count; }
        }

        /// <summary>Wisselt van circuit: alle geleerde punten van het vorige circuit verlaten het geheugen.</summary>
        public void BeginTrack(string trackKey)
        {
            if (string.Equals(trackKey, _trackKey, StringComparison.Ordinal)) return;
            InterruptGates();
            _trackKey = trackKey;
            _entries.Clear();
            _exits.Clear();
            StretchSeconds = null;
            _laneMoving.Clear();
            _car = new CarState();
            _entry = null;
            _exit = null;
        }

        // Bij tijdelijk ontbrekende SubSessionID wisselt de sleutel naar de
        // evenement-ID en terug. Bewaar alleen klokgrenzen, nooit oude bezoeken.
        private const int MaxRaceClocks = 8;
        private sealed class RaceClock
        {
            public string Key;
            public double LatestSeconds;
        }

        private readonly List<RaceClock> _raceClocks = new List<RaceClock>();
        private RaceClock _raceClock;

        private void SwitchRace(string sessionKey)
        {
            Interrupt();
            _raceClock = _raceClocks.Find(clock => clock.Key == sessionKey);
            if (_raceClock != null) _raceClocks.Remove(_raceClock);
            else _raceClock = new RaceClock { Key = sessionKey };
            if (_raceClocks.Count == MaxRaceClocks) _raceClocks.RemoveAt(0);
            _raceClocks.Add(_raceClock);
        }

        public void Interrupt()
        {
            InterruptGates();
            if (_car.Valid) _car = new CarState();
            StretchSeconds = null;
        }

        // Ook tussen twee V3-frames kan een neutralisatie vallen. In een lopende
        // race is het groene bit niet permanent aan; wit, blauw en verborgen
        // startlichten zijn ook verenigbaar met vrij racen.
        internal static bool RacingFlags(uint? flags)
        {
            const uint racingBits = 0x10000000u | 0x20u | 0x04u | 0x02u;
            return flags.HasValue && (flags.Value & ~racingBits) == 0;
        }

        // Gebruik precies de identiteit van het uitgaande frame. Geen afgeleide
        // baanpositie uit een begrensd tegenstanderpercentage of een baannaam.
        private static string IdentityKey(V3Identity id)
        {
            return id.TrackId + "|" + Part(id.TrackConfig) + Part(id.CarId) + Part(id.CurrentDriverId) + Part(id.CurrentDriverName);
        }

        internal string ObserveTick(string transport, V3Identity id, V3Session session, RawChannelReader raw,
            double? speed, bool? lapValid, uint? flags, int? incidents, double? fallbackTime, string playerRowName,
            PitVisitTick tick = null, PitVisitCapture capture = null)
        {
            var pit = raw.StopFlag("OnPitRoad");
            var laps = raw.StopNumber("LapCompleted");
            var player = raw.StopNumber("PlayerCarIdx");
            if (session.IsInCar != true || session.SessionState != "racing" || session.IsStartSequence
                || !(player >= 0 && player < RawChannelReader.CarSlots) || player != Math.Truncate(player.Value)
                || player != raw.StopNumber("DriverCarIdx", true)
                || !RacingFlags(flags)
                || string.IsNullOrWhiteSpace(transport) || string.IsNullOrWhiteSpace(session.ObservedSessionId)
                || string.IsNullOrWhiteSpace(id.CurrentDriverId) || string.IsNullOrWhiteSpace(id.CarId) || !(id.TrackId > 0)
                || raw.StopFlag("IsOnTrackCar") != true || raw.StopFlag("IsOnTrack") != true
                || raw.StopNumber("PlayerCarTowTime") != 0 || !pit.HasValue
                || !(laps >= 0 && laps <= 100000) || laps != Math.Truncate(laps.Value)
                || (tick != null && tick.Dedicated && (player > 127 || !tick.Valid(transport, session, id))))
            {
                Interrupt();
                return null;
            }
            // Freeze the route on upgrade, not the sensor readings.
            var stall = tick?.InPitStall;
            var fuel = CaptureValueRules.FuelLitres(tick?.FuelLitres);
            var utc = tick?.Utc ?? default(DateTime);
            // A legacy entry stays legacy on upgrade; the next free tick starts
            // a new trace. A reserved entry can never fall back on downgrade.
            if (_car.Valid && (tick == null ? _car.Context != null : !tick.SameAuthority(_car.Context)))
            {
                InterruptGates();
                var sameSource = tick != null && _car.Context != null && tick.VisitConsent == _car.Context.VisitConsent
                    && _car.Context.Binding == tick.Binding
                    && _car.Context.Segment == tick.Segment && _car.Context.Version == tick.Version;
                if (sameSource && !_car.AwaitCounter && _car.Visit != null && !_car.Context.Dedicated && tick.Dedicated
                    && _car.Context.AuthorityEpoch == tick.AuthorityEpoch) tick = _car.Context;
                else
                {
                    // Closed evidence still feeds the stop detector while the policy
                    // changes. Keep continuity checks but discard all reference laps.
                    if (sameSource && !pit.Value && _car.Pending != null && _car.Visit == null
                        && (_car.Pending.Dedicated || _car.Context.AuthorityEpoch == tick.AuthorityEpoch))
                    {
                        _car.Laps.Clear();
                        _car.LastClean = false;
                    }
                    else Interrupt();
                }
            }
            // De spelersrij kan al gewisseld zijn terwijl snapshot.PlayerName nog gelijk is.
            if (_car.Valid && (_car.PlayerIndex != player || _car.PlayerRowName != playerRowName)) Interrupt();
            var rawTime = raw.StopNumber("LapLastLapTime");
            var previousVisit = _car.Visit;
            var position = raw.StopNumber("LapDistPct");
            var raceParts = (transport, session.ObservedSessionId);
            var identityParts = (id.TrackId, id.TrackConfig, id.CarId, id.CurrentDriverId, id.CurrentDriverName);
            var raceKey = _car.RaceParts == raceParts ? _car.RaceKey : Part(transport) + session.ObservedSessionId;
            var trackKey = _car.IdentityParts == identityParts ? _car.TrackKey : IdentityKey(id);
            var evidence = ObserveRaceCore(session.SessionType, raceKey,
                trackKey, session.SessionTimeSeconds, position, speed, pit,
                (int)laps.Value, lapValid, incidents, rawTime ?? fallbackTime, !rawTime.HasValue, stall, fuel, utc, flags);
            if (_car.Valid)
            {
                _car.RaceParts = raceParts;
                _car.IdentityParts = identityParts;
                _car.RaceKey = raceKey;
                _car.TrackKey = trackKey;
            }
            _car.PlayerIndex = (int)player.Value;
            _car.PlayerRowName = playerRowName;
            _car.Context = _car.AwaitCounter ? tick?.Snapshot() : tick;
            if (tick != null && tick.Dedicated && _car.Visit != null && previousVisit == null && !_car.Visit.Jumped)
            {
                _car.Reserved = new PitVisitBody {
                    visitUid = Guid.NewGuid().ToString("D"), revision = 1, transportSessionId = transport,
                    observedSessionId = session.ObservedSessionId, segmentId = tick.Segment,
                    currentDriverId = id.CurrentDriverId, carId = id.CarId, trackId = id.TrackId.Value,
                    trackConfig = id.TrackConfig, playerCarIdx = (int)player.Value, connectorVersion = tick.Version,
                    policyVersion = tick.PolicyVersion, policyUpdatedAt = tick.PolicyTime,
                    sessionType = session.SessionType, sessionState = session.SessionState,
                    isInCar = session.IsInCar, isStartSequence = tick.StartSequence.Value,
                    entry = new PitVisitBoundary { capturedAt = tick.Utc.ToString(PitVisitTick.Stamp, CultureInfo.InvariantCulture),
                        sessionTimeSeconds = session.SessionTimeSeconds.Value, lapDistancePct = Round(position.Value, 5), onPitRoad = pit.Value }
                };
            }
            var json = CloseParent(evidence, tick, pit.Value);
            if (capture == null || tick == null || !tick.Dedicated || !_car.Valid)
            {
                InterruptGates();
                return json;
            }
            try
            {
                if (json != null && capture.Enqueue(json)) capture.Stop = new PitVisitSupplement(json, evidence);
                if (evidence != null && capture.Stop == null) InterruptGates();
                else
                {
                    lock (_gates) ObserveGate(capture, tick, id, session, (int)laps.Value, incidents, previousVisit == null, evidence);
                }
            }
            catch (Exception) { InterruptGates(); } // never break the parent or consume AttachPending
            return json;
        }

        private string CloseParent(PitVisitEvidence evidence, PitVisitTick tick, bool pit)
        {
            if (evidence == null) return null;
            var body = _car.Reserved;
            _car.Reserved = null;
            if (!evidence.Accepted) return null;
            evidence.Dedicated = tick != null && tick.Dedicated;
            evidence.VisitUid = body?.visitUid;
            _car.Pending = evidence; // PitwallWire still needs this even on journal failure.
            if (!evidence.Dedicated || body == null || evidence.StandingSeconds >= evidence.LaneSeconds) return null;
            body.exit = new PitVisitBoundary { capturedAt = evidence.ExitUtc.ToString(PitVisitTick.Stamp, CultureInfo.InvariantCulture),
                sessionTimeSeconds = evidence.ExitSeconds, lapDistancePct = evidence.ExitPct, onPitRoad = pit };
            if (string.CompareOrdinal(body.entry.capturedAt, body.exit.capturedAt) >= 0) return null;
            body.laneSeconds = evidence.LaneSeconds;
            body.standingSeconds = evidence.StandingSeconds;
            body.stretchSeconds = evidence.StretchSeconds;
            body.jumped = evidence.Jumped;
            body.skipped = evidence.Skipped;
            var json = MeasurementJson.Serialize(body);
            return System.Text.Encoding.UTF8.GetByteCount(json) <= 4096 ? json : null;
        }

        private static bool Known(string value)
        {
            return !string.IsNullOrWhiteSpace(value) && !string.Equals(value.Trim(), "unknown", StringComparison.OrdinalIgnoreCase);
        }

        private void ObserveGate(PitVisitCapture capture, PitVisitTick tick, V3Identity id,
            V3Session session, int completed, int? incidents, bool free, PitVisitEvidence evidence)
        {
            var s = capture.Sample;
            var c = s?.ObservationLapContext;
            var sdk = capture.Sdk;
            if (c == null || sdk == null || s.ResetOrTow != false || !(s.SdkTick >= 0) || !(s.ResetSourceTime >= 0)
                || sdk.Sequence != s.SdkTick || sdk.Player != _car.PlayerIndex || sdk.Incidents != incidents
                || sdk.Laps != completed || sdk.Lane != (_car.InLane ? 1 : 0) || !(sdk.Pct >= 0 && sdk.Pct < 1)
                // Allow only the SDK channel's float quantization, not a phase
                // shift that can move A and B in opposite directions.
                || sdk.Pct.Value != (float)_car.PositionPct || !(sdk.Unique > 0) || !(sdk.Session >= 0)
                || (c.SessionUniqueId.HasValue && c.SessionUniqueId != sdk.Unique) || c.SessionNumber != sdk.Session
                || !session.ObservedSessionId.EndsWith("-s" + c.SessionNumber.Value.ToString(CultureInfo.InvariantCulture), StringComparison.Ordinal)
                || (session.ObservedSessionId.StartsWith("sim-uid", StringComparison.Ordinal)
                    && !session.ObservedSessionId.StartsWith("sim-uid" + sdk.Unique.Value.ToString(CultureInfo.InvariantCulture) + "-", StringComparison.Ordinal))
                || Math.Abs(s.ResetSourceTime.Value - _car.SessionSeconds) > .25 || s.SessionTimeSeconds != _car.SessionSeconds
                || s.SegmentId != tick.Segment || s.ObservedSessionId != session.ObservedSessionId || s.OnPitRoad != _car.InLane
                || s.CurrentDriverId != id.CurrentDriverId || PitVisitTick.Key(s.ObservationPairingBinding) != tick.Binding
                || c.CarId != id.CarId || c.TrackId != id.TrackId || c.TrackConfig != id.TrackConfig
                || !Known(c.TrackConfig) || !Known(c.CarId) || !Known(id.CurrentDriverId) || !Known(_car.PlayerRowName)
                || !(incidents >= 0) || _car.Laps.Count == 0
                || !(sdk.Wetness >= 1 && sdk.Wetness <= 7) || !(s.TrackTempC >= -60 && s.TrackTempC <= 100))
            { InterruptGates(); return; }

            // Same SDK image as the measurement pipeline. Only use complete field
            // coverage for normal laps; pit ticks deliberately have no Line.
            var line = s.Line;
            bool clean = _car.LastClean && s.LineV1Enabled && line != null && line.Traffic == false
                && line.Player == _car.PlayerIndex && line.Incidents == incidents && RacingFlags(line.Flags)
                && line.SessionType == "Race" && DistancePct(line.Distance, _car.PositionPct) <= .005;
            // A stall interval or a level increase alone cannot distinguish a
            // completed normal service from a partial stop or repair. Only a
            // continuous roll corroborated by both stall sources is classified.
            if (free) _outsideStall = _car.InLane;
            _outsideStall &= sdk.Stall == 0 && tick.InPitStall == false && s.InPitStall == false;
            var epoch = (_raceClock.Key, tick.Binding, tick.Segment, tick.Version, tick.PolicyTime,
                tick.PolicyVersion, tick.AuthorityEpoch, incidents, sdk.Unique, sdk.Session);
            if (_epochParts != epoch)
            {
                _gateEpoch = _raceClock.Key + Part(tick.Binding) + Part(tick.Segment) + Part(tick.Version) + Part(tick.PolicyTime)
                    + "/" + tick.PolicyVersion + "/" + tick.AuthorityEpoch + "/" + incidents + "/" + sdk.Unique + "/" + sdk.Session;
                _epochParts = epoch;
            }
            var band = Math.Floor(s.TrackTempC.Value / 5);
            var conditions = (id.CarId, _car.PlayerIndex, sdk.Wetness, band);
            if (_conditionParts != conditions)
            {
                _gateCar = Part(id.CarId) + _car.PlayerIndex;
                _gateConditions = sdk.Wetness + "/" + band;
                _conditionParts = conditions;
            }
            var t = new PitGateTick {
                Epoch = _gateEpoch, Driver = id.CurrentDriverId, Car = _gateCar, Layout = _trackKey,
                Conditions = _gateConditions,
                Sequence = sdk.Sequence, Seconds = s.ResetSourceTime.Value, Pct = sdk.Pct.Value, Utc = tick.Utc,
                CompletedLaps = completed, OnPitRoad = _car.InLane, Valid = true, Clean = clean,
                EntryUid = free && _car.Reserved != null ? Guid.Parse(_car.Reserved.visitUid) : Guid.Empty,
                Service = evidence?.DriveThrough == true && _outsideStall ? PitGateService.DriveThrough : PitGateService.Unknown
            };
            _tracking = true;
            var result = _gates.Observe(t);
            var laps = _car.Laps;
            var current = laps[laps.Count - 1];
            if (!_gates.Continuous || !clean || (current.GateSource.Valid && (current.GateSource.Epoch != t.Epoch || current.GateSource.Conditions != t.Conditions
                || current.FieldLow != line.FieldLow || current.FieldHigh != line.FieldHigh)))
                current.GateDirty = true;
            if (!current.GateDirty)
            {
                current.GateSource = t;
                current.FieldLow = line.FieldLow;
                current.FieldHigh = line.FieldHigh;
            }
            if (laps.Count >= 2)
            {
                var prior = laps[laps.Count - 2];
                if (prior.Confirmed && !prior.Invalid && !prior.GateDirty && prior.GateSource.Valid)
                {
                    _gates.ConfirmLap(prior.GateSource, prior.Lap);
                    prior.GateSource = default(PitGateTick);
                }
            }
            // A delayed counter can confirm the parent and B on the same tick.
            var parent = capture.Stop ?? _gateParent;
            if (result != null && parent != null && result.VisitUid.ToString("D") == parent.VisitUid)
                capture.Gate = new PitVisitSupplement(parent, result);
            _gateParent = _gates.Open ? parent : null;
        }

        // Eén overdracht op de DataUpdate-thread. Geen herhaling bij een latere verzending.
        internal PitVisitEvidence AttachPending(TelemetryEnvelopeV3 frame)
        {
            var evidence = _car.Pending;
            if (evidence == null) return null;
            _car.Pending = null;
            var session = frame.Session;
            if (IdentityKey(frame.Identity) != _trackKey || Part(frame.TransportSessionId) + session.ObservedSessionId != _raceClock?.Key
                || !string.Equals(session.SessionType, "Race", StringComparison.OrdinalIgnoreCase)
                || !session.IsInCar || session.SessionState != "racing" || session.IsStartSequence
                || session.SessionTimeSeconds != _car.SessionSeconds || frame.Track.OnPitRoad != false)
            {
                Interrupt();
                return null;
            }
            if (evidence.Dedicated) return evidence;
            frame.VisitConsent = _car.Context?.VisitConsent;
            frame.PitVisits = new List<V3PitVisit> { new V3PitVisit {
                    EntryPct = evidence.EntryPct, ExitPct = evidence.ExitPct, LaneSeconds = evidence.LaneSeconds,
                    StandingSeconds = evidence.StandingSeconds, StretchSeconds = evidence.StretchSeconds,
                    Jumped = evidence.Jumped, Skipped = evidence.Skipped } };
            return evidence;
        }

        private static string Part(string text) { return (text ?? "").Length + ":" + text; }

        public PitVisitEvidence ObserveRace(string sessionType, string sessionKey, string carTrackKey,
            double? sessionSeconds, double? lapDistance, double? speed, bool? onPitRoad,
            int? completed = null, bool? lapValid = null, int? incidents = null, double? lastLap = null, bool fallback = false)
        {
            return ObserveRaceCore(sessionType, sessionKey, carTrackKey, sessionSeconds, lapDistance, speed, onPitRoad,
                completed, lapValid, incidents, lastLap, fallback, null, null, default(DateTime));
        }

        private PitVisitEvidence ObserveRaceCore(string sessionType, string sessionKey, string carTrackKey,
            double? sessionSeconds, double? lapDistance, double? speed, bool? onPitRoad,
            int? completed, bool? lapValid, int? incidents, double? lastLap, bool fallback, bool? stall, double? fuel, DateTime utc, uint? flags = null)
        {
            var race = string.Equals(sessionType, "Race", StringComparison.OrdinalIgnoreCase)
                && !string.IsNullOrEmpty(sessionKey) && !string.IsNullOrEmpty(carTrackKey);
            BeginTrack(carTrackKey);

            if (!race || !sessionSeconds.HasValue || !lapDistance.HasValue || !speed.HasValue || !onPitRoad.HasValue)
            {
                Interrupt();
                return null;
            }
            if (double.IsNaN(sessionSeconds.Value) || double.IsInfinity(sessionSeconds.Value) || sessionSeconds < 0
                || double.IsNaN(lapDistance.Value) || lapDistance < 0 || lapDistance > 1
                || double.IsNaN(speed.Value) || double.IsInfinity(speed.Value) || speed < 0 || speed > 600)
            {
                Interrupt();
                return null;
            }
            if (sessionKey != _raceClock?.Key) SwitchRace(sessionKey);
            // Interrupt wist de meetreeks, niet de klokgrens. Een teruggespoeld
            // bezoek mag ook na een onderbreking niet opnieuw meetellen.
            if (sessionSeconds < _raceClock.LatestSeconds)
            {
                Interrupt();
                return null;
            }
            _raceClock.LatestSeconds = sessionSeconds.Value;
            // Only a forward pit crossing can borrow one tick. Track the provisional
            // lap as dirty; neither calibration nor delivery may precede the +1.
            if (_car.AwaitCounter)
            {
                var wait = _car.Counter;
                // Repeated callbacks cannot extend either deadline. The count
                // also bounds ObserveRace replays without a capture clock.
                if (utc < wait.LastUtc || utc - wait.CrossingUtc > TimeSpan.FromSeconds(1))
                {
                    Interrupt();
                    return null;
                }
                if (sessionSeconds == _car.SessionSeconds)
                {
                    if (++wait.Repeats > MaxCounterRepeats || completed != wait.Completed || lapDistance != _car.PositionPct
                        || onPitRoad != _car.InLane || incidents != _car.Incidents || speed != wait.Speed
                        || stall != wait.Stall || fuel != wait.Fuel || lapValid != wait.LapValid
                        || lastLap != wait.LastLap || fallback != wait.Fallback || flags != wait.Flags)
                        Interrupt();
                    else wait.LastUtc = utc;
                    return null;
                }
                var advance = lapDistance.Value - _car.PositionPct;
                if (_car.Laps.Count == 0 || completed != _car.Laps[_car.Laps.Count - 1].Lap
                    || sessionSeconds <= _car.SessionSeconds || sessionSeconds - _car.SessionSeconds > MaxDetailGap
                    || advance < 0 || advance > MaxJumpPct || (!_car.InLane && onPitRoad.Value)
                    || incidents != _car.Incidents)
                {
                    Interrupt();
                    return null;
                }
                _car.Counter = null;
            }
            else if (completed.HasValue && _car.Laps.Count > 0)
            {
                var previous = _car.Laps[_car.Laps.Count - 1].Lap;
                var wrap = lapDistance.Value < _car.PositionPct - .5;
                var distance = 1 - _car.PositionPct + lapDistance.Value;
                if (wrap && completed == previous && (onPitRoad.Value || _car.Visit != null)
                    && distance > 0 && distance <= MaxJumpPct && speed >= StillSpeedKph
                    && sessionSeconds > _car.SessionSeconds && sessionSeconds - _car.SessionSeconds <= MaxDetailGap
                    && incidents == _car.Incidents)
                {
                    _car.Counter = new CounterWait {
                        CrossingUtc = utc, LastUtc = utc, Completed = previous, Speed = speed.Value,
                        Stall = stall, Fuel = fuel, LapValid = lapValid, LastLap = lastLap, Fallback = fallback, Flags = flags
                    };
                    completed = previous + 1;
                }
                else if (completed.Value != previous + (wrap ? 1 : 0))
                {
                    Interrupt();
                    return null;
                }
            }
            // SimHub kan dezelfde SDK-tick meermaals aanbieden. Een tegenstrijdige
            // positie of overgang bij stilstaande klok is geen duplicaat.
            if (_car.Valid && sessionSeconds == _car.SessionSeconds)
            {
                if (lapDistance != _car.PositionPct || onPitRoad != _car.InLane || incidents != _car.Incidents)
                    Interrupt();
                else if (_car.Laps.Count > 0 && (lapValid != true || speed <= StillSpeedKph))
                {
                    _car.Laps[_car.Laps.Count - 1].Invalid = true;
                    _car.LastClean = false;
                }
                return null;
            }
            var previousPoint = new Point(_car.PositionPct, _car.SessionSeconds);
            var result = UpdateCore(sessionSeconds.Value, lapDistance.Value, speed.Value, onPitRoad.Value, stall, fuel, utc);
            if (completed.HasValue)
            {
                var clean = !_car.AwaitCounter && lapValid == true && !onPitRoad.Value && speed > StillSpeedKph
                    && (!_car.Incidents.HasValue || _car.Incidents == incidents);
                Track(completed.Value, lapDistance.Value, sessionSeconds.Value, clean, lastLap, fallback, previousPoint);
                _car.LastClean = clean;
                _car.Incidents = incidents;
            }
            return result;
        }

        /// <summary>
        /// Voert één meetlus uit. Retourneert het bewijsstuk van een zojuist
        /// afgerond pitbezoek, of null als er niets afgerond is.
        /// </summary>
        public PitVisitEvidence Update(double sessionTimeSeconds, double lapDistancePct, double speedKph, bool onPitRoad)
        {
            return UpdateCore(sessionTimeSeconds, lapDistancePct, speedKph, onPitRoad, null, null, default(DateTime));
        }

        private PitVisitEvidence UpdateCore(double sessionTimeSeconds, double lapDistancePct, double speedKph, bool onPitRoad,
            bool? stall, double? fuel, DateTime utc)
        {
            if (double.IsNaN(sessionTimeSeconds) || double.IsInfinity(sessionTimeSeconds)) return null;
            if (double.IsNaN(lapDistancePct) || lapDistancePct < 0.0 || lapDistancePct > 1.0) return null;
            if (double.IsNaN(speedKph) || speedKph < 0.0) return null;

            var car = _car;
            if (!car.Valid)
            {
                car.InLane = onPitRoad;
                car.Valid = true;
                car.PositionPct = lapDistancePct;
                car.SessionSeconds = sessionTimeSeconds;
                return null;
            }

            var elapsed = sessionTimeSeconds - car.SessionSeconds;
            if (elapsed < 0 || elapsed > MaxJumpSeconds)
            {
                Interrupt();
                return UpdateCore(sessionTimeSeconds, lapDistancePct, speedKph, onPitRoad, stall, fuel, utc);
            }
            var progress = lapDistancePct - car.PositionPct;
            if (progress < -0.5) progress += 1;
            var jumped = progress < 0 || progress > MaxJumpPct;
            if (jumped) car.Laps.Clear();
            if (jumped || onPitRoad || (car.Pending != null && sessionTimeSeconds - car.Pending.ExitSeconds > MaxPendingSeconds))
                car.Pending = null;
            PitVisitEvidence finished = null;

            if (!car.InLane && onPitRoad)
            {
                // Naar binnen: een vloeiende overgang is kort en raakt de baan
                // ongeveer waar we hem zagen. Anders is het een tow of reset.
                car.Visit = new Visit
                {
                    EntryPct = lapDistancePct,
                    StartSeconds = sessionTimeSeconds,
                    LastStall = stall,
                    FuelBefore = fuel,
                    ContinuousRoll = stall == false && speedKph >= StillSpeedKph && elapsed <= MaxDetailGap,

                    LastStill = speedKph < StillSpeedKph,
                    Jumped = jumped
                };
            }
            else if (car.InLane && onPitRoad && car.Visit != null)
            {
                var visit = car.Visit;
                // Preserve the existing right-end speed convention. Only assign
                // a location when *both* stall readings agree over the interval.
                if (speedKph < StillSpeedKph)
                {
                    visit.StillSeconds += elapsed;

                    // The braking edge can still advance. Two stationary
                    // endpoints with forward travel contradict each other.
                    visit.SpeedConflict |= visit.LastStill && progress > 0;
                    if (elapsed <= MaxDetailGap && progress == 0 && visit.LastStall == stall)
                    {
                        if (stall == false) visit.Waiting += elapsed;
                        if (stall == true) visit.Stall += elapsed;
                    }
                }

                visit.LastStill = speedKph < StillSpeedKph;
                visit.LastStall = stall;
                visit.ContinuousRoll &= stall == false && speedKph >= StillSpeedKph && progress > 0 && elapsed <= MaxDetailGap;
                if (jumped) car.Visit.Jumped = true;
            }
            else if (car.InLane && !onPitRoad && car.Visit != null)
            {
                if (jumped) car.Visit.Jumped = true;
                car.Visit.FuelAfter = fuel;
                car.Visit.ExitUtc = utc;
                car.Visit.ContinuousRoll &= stall == false && speedKph >= StillSpeedKph && progress > 0 && elapsed <= MaxDetailGap
                    && fuel <= car.Visit.FuelBefore;
                if (!car.AwaitCounter) finished = Finish(car.Visit, sessionTimeSeconds, lapDistancePct);
            }
            else if (!car.InLane && !onPitRoad && car.Visit != null && !car.AwaitCounter)
            {
                // Confirmation after an exit on the line. The previous tick is
                // the exit; never substitute confirmation time, fuel or position.
                finished = Finish(car.Visit, car.SessionSeconds, car.PositionPct);
            }
            if (finished != null) car.Visit = null;

            car.InLane = onPitRoad;
            car.PositionPct = lapDistancePct;
            car.SessionSeconds = sessionTimeSeconds;
            return finished;
        }

        private PitVisitEvidence Finish(Visit visit, double exitSeconds, double exitPct)
        {
            // Round cumulative boundaries so all three parts sum to the wire total.
            var located = Round(visit.Waiting + visit.Stall, 3);
            var evidence = new PitVisitEvidence
            {
                EntrySeconds = visit.StartSeconds,
                ExitSeconds = exitSeconds,
                EntryPct = Round(visit.EntryPct, 5),
                ExitPct = Round(exitPct, 5),
                LaneSeconds = Round(exitSeconds - visit.StartSeconds, 3),
                StandingSeconds = Round(visit.StillSeconds, 3),
                WaitingSeconds = Round(visit.Waiting, 3),
                StallStandingSeconds = Round(located - Round(visit.Waiting, 3), 3),
                UnknownStandingSeconds = Round(Math.Max(0, Round(visit.StillSeconds, 3) - located), 3),
                DriveThrough = visit.StillSeconds > 0 ? (bool?)false : visit.ContinuousRoll ? (bool?)true : null,
                FuelBeforeLitres = visit.FuelBefore,
                FuelAfterLitres = visit.FuelAfter,
                ExitUtc = visit.ExitUtc,

                Jumped = visit.Jumped
            };

            if (evidence.LaneSeconds < MinLaneSeconds || evidence.LaneSeconds > MaxLaneSeconds)
            {
                evidence.Skipped = "lane_time";
                return evidence;
            }
            if (evidence.StandingSeconds > MaxStandingSeconds)
            {
                evidence.Skipped = "standing_time";
                return evidence;
            }
            if (visit.Jumped)
            {
                evidence.Skipped = "jumped";
                return evidence;
            }
            if (visit.SpeedConflict)
            {
                evidence.Skipped = "speed_conflict";
                return evidence;
            }
            // V2 vergelijkt de afgeronde draadwaarden circulair (1 = 0).
            // Een onbruikbaar paar mag ook de lokale kalibratie niet sturen.
            if (evidence.EntryPct % 1 == evidence.ExitPct % 1)
            {
                evidence.Skipped = "pit_lane_ends";
                return evidence;
            }
            if (_entry.HasValue && _exit.HasValue
                && (DistancePct(visit.EntryPct, _entry.Value) > PitPointTolerance
                    || DistancePct(exitPct, _exit.Value) > PitPointTolerance))
            {
                evidence.Skipped = "pit_lane_ends";
                return evidence;
            }
            var moving = evidence.LaneSeconds - evidence.StandingSeconds;
            var usual = Median(_laneMoving);
            if (_laneMoving.Count >= MinSamples && moving > usual * MaxSlowFactor)
            {
                evidence.Skipped = "slow_in_lane";
                return evidence;
            }

            StretchSeconds = Measure(visit.EntryPct, exitPct, evidence.LaneSeconds);
            evidence.StretchSeconds = StretchSeconds;
            Add(_entries, Round(visit.EntryPct, 5));
            Add(_exits, Round(exitPct, 5));
            Add(_laneMoving, evidence.StandingSeconds > 1.0 ? moving : evidence.LaneSeconds);
            LearnPitPoints();
            return evidence;
        }

        private struct Point
        {
            public double Position, Time;
            public Point(double position, double time) { Position = position; Time = time; }
        }

        private sealed class Trace
        {
            public int Lap;
            public bool Invalid;
            public bool Confirmed;
            public bool GateDirty;
            public ulong FieldLow, FieldHigh;
            public PitGateTick GateSource;
            public double? LastReported;
            public bool Fallback;
            public readonly List<Point> Points = new List<Point>();
            public Point Last { get { return Points[Points.Count - 1]; } }

            public double? Crossing(double position)
            {
                if (!Confirmed || Invalid || Points.Count < 2 || position < Points[0].Position) return null;
                for (int i = 1; i < Points.Count; i++)
                {
                    var b = Points[i];
                    if (position > b.Position) continue;
                    var a = Points[i - 1];
                    return a.Time + (b.Time - a.Time) * (position - a.Position) / (b.Position - a.Position);
                }
                return null;
            }
        }

        // Eén spoor per SDK-ronde. Splits een echte passage van start/finish
        // op dezelfde geïnterpoleerde tijd in beide aangrenzende sporen.
        private void Track(int lap, double position, double time, bool clean, double? lastLap, bool fallback, Point last)
        {
            var laps = _car.Laps;
            var current = laps.Count == 0 ? null : laps[laps.Count - 1];
            if (current == null || lap != current.Lap)
            {
                var next = new Trace { Lap = lap };
                if (current != null && _car.LastClean && clean)
                {
                    var distance = 1 - last.Position + position;
                    if (lap != current.Lap + 1 || distance <= 0 || distance > MaxJumpPct)
                        laps.Clear();
                    else
                    {
                        var line = last.Time + (time - last.Time) * (1 - last.Position) / distance;
                        if (!current.Invalid && last.Position < 1) current.Points.Add(new Point(1, line));
                        if (position > 0) next.Points.Add(new Point(0, line));
                    }
                }
                else if (current != null) current.Invalid = true;
                laps.Add(next);
                if (laps.Count > MaxTraceLaps) laps.RemoveAt(0);
                current = next;
            }
            if (!clean || current.Points.Count >= MaxPoints || (current.Points.Count > 0 && position <= current.Last.Position))
                current.Invalid = true;
            if (!current.Invalid)
            {
                var points = current.Points;
                if (points.Count >= 2 && current.Last.Time - points[points.Count - 2].Time < .1)
                    points.RemoveAt(points.Count - 1);
                points.Add(new Point(position, time));
            }
            // Een sentinel mag geen referentie vormen of een geldige tijd wissen.
            if (!(lastLap > 0) || double.IsInfinity(lastLap.Value)) return;
            current.LastReported = lastLap;
            current.Fallback = fallback;

            // SimHub kan LapValid standaard op true zetten. Bevestig daarom een
            // hele ronde met de gemelde rondetijd na de bronverversing, nooit
            // met een oude tijd of een deelronde die toevallig de pitpunten dekt.
            if (laps.Count < 2) return;
            var prior = laps[laps.Count - 2];
            if (prior.Invalid || prior.Confirmed || prior.Points[0].Position != 0 || prior.Last.Position != 1) return;
            var sinceLine = time - prior.Last.Time;
            if (sinceLine >= .25 && sinceLine <= 2 && fallback == prior.Fallback
                && prior.LastReported.HasValue && lastLap != prior.LastReported
                && Math.Abs(prior.Last.Time - prior.Points[0].Time - lastLap.Value) <= .25)
                prior.Confirmed = true;
        }

        private double? Measure(double entry, double exit, double lane)
        {
            var laps = _car.Laps;
            var samples = new List<double>();
            // Het huidige (pit)spoor telt nooit mee, ook niet vóór de inrit.
            int wrap = exit < entry ? 1 : 0;
            for (int i = 0; i + wrap < laps.Count - 1; i++)
            {
                var start = laps[i].Crossing(entry);
                var end = laps[i + wrap].Crossing(exit);
                var duration = end - start;
                if (duration > 0 && duration <= MaxLaneSeconds) samples.Add(duration.Value);
            }
            if (samples.Count < MinSamples) return null;
            var median = Round(Median(samples), 3);
            return median > 0 && median < lane ? (double?)median : null;
        }

        private void LearnPitPoints()
        {
            _entry = _entries.Count >= MinSamples ? (double?)CircularMedian(_entries) : null;
            _exit = _exits.Count >= MinSamples ? (double?)CircularMedian(_exits) : null;
        }

        private static void Add(List<double> values, double value)
        {
            values.Add(value);
            if (values.Count > MaxSamples) values.RemoveAt(0);
        }

        /// <summary>Kortste afstand over de rondeteller heen (0,99 en 0,01 liggen naast elkaar).</summary>
        private static double DistancePct(double a, double b)
        {
            var delta = Math.Abs(a - b);
            return Math.Min(delta, 1.0 - delta);
        }

        private static double CircularMedian(List<double> values)
        {
            var reference = values[0];
            var offsets = new List<double>(values.Count);
            foreach (var value in values)
            {
                var offset = (value - reference + 1.5) % 1.0 - 0.5;
                offsets.Add(offset);
            }
            var median = Median(offsets);
            return ((reference + median) % 1.0 + 1.0) % 1.0;
        }

        private static double Median(List<double> values)
        {
            if (values == null || values.Count == 0) return 0.0;
            var sorted = new List<double>(values);
            sorted.Sort();
            var middle = sorted.Count / 2;
            return sorted.Count % 2 == 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2.0;
        }

        private static double Round(double value, int digits)
        {
            return Math.Round(value, digits, MidpointRounding.AwayFromZero);
        }
    }

    /// <summary>
    /// Bewijsstuk van één pitbezoek. <see cref="Skipped"/> is gevuld als het
    /// bezoek niet als meting mag tellen; de server bewaart het dan niet.
    /// </summary>
    public sealed class PitVisitEvidence
    {
        internal double EntrySeconds, ExitSeconds;
        internal bool Dedicated;
        internal string VisitUid;
        internal DateTime ExitUtc;
        // Local only. Waiting = stationary outside the stall, not a cause.
        // Signed endpoint difference, never a claim about delivered fuel.
        internal double WaitingSeconds, StallStandingSeconds, UnknownStandingSeconds;
        internal bool? DriveThrough;
        internal double? FuelBeforeLitres, FuelAfterLitres;
        internal double? FuelDeltaLitres { get { return FuelAfterLitres - FuelBeforeLitres; } }
        public double EntryPct { get; set; }
        public double ExitPct { get; set; }
        public double LaneSeconds { get; set; }
        public double StandingSeconds { get; set; }
        public double? StretchSeconds { get; set; }
        public bool Jumped { get; set; }
        public string Skipped { get; set; }

        public bool Accepted
        {
            get { return Skipped == null; }
        }
    }
}
