using System;

namespace ThreeSM.EnduranceConnector
{
    /// <summary>
    /// Eén ruwe lezing van de 12 wear-zones en 12 karkastemperaturen uit één tick.
    /// Wear staat in procenten (iRacing levert een fractie; de lezer doet ×100) en is
    /// NIET afgerond: de refresh-detectie moet op de ruwe waarde gebeuren.
    /// Index 0..3 = FL, FR, RL, RR; binnen een hoek 0..2 = left, middle, right.
    /// </summary>
    public sealed class TyreZoneReading
    {
        public TyreZoneReading(double?[][] wearPercent, double?[][] carcassTempC)
        {
            WearPercent = Normalize(wearPercent);
            CarcassTempC = Normalize(carcassTempC);
            HasWear = HasAny(WearPercent);
            HasCarcass = HasAny(CarcassTempC);
        }

        public double?[][] WearPercent { get; private set; }
        public double?[][] CarcassTempC { get; private set; }
        public bool HasWear { get; private set; }
        public bool HasCarcass { get; private set; }
        public bool IsEmpty { get { return !HasWear && !HasCarcass; } }

        internal WearReading MeasurementWear()
        {
            if (!HasWear) return null;
            var corners = new double[4];
            var incomplete = 0;
            for (var corner = 0; corner < 4; corner++)
            {
                double? worst = null;
                foreach (var value in WearPercent[corner])
                {
                    if (!value.HasValue) incomplete |= 1 << corner;
                    else if (!worst.HasValue || value.Value < worst.Value) worst = value;
                }
                if (!worst.HasValue) return null;
                corners[corner] = worst.Value;
            }
            return new WearReading(corners[0], corners[1], corners[2], corners[3]) { IncompleteCorners = incomplete };
        }

        internal static double?[][] Normalize(double?[][] zones)
        {
            var result = new double?[4][];
            for (var corner = 0; corner < 4; corner++)
            {
                result[corner] = new double?[3];
                if (zones == null || corner >= zones.Length || zones[corner] == null) continue;
                var source = zones[corner];
                for (var zone = 0; zone < 3 && zone < source.Length; zone++)
                {
                    var value = source[zone];
                    if (value.HasValue && (double.IsNaN(value.Value) || double.IsInfinity(value.Value))) continue;
                    result[corner][zone] = value;
                }
            }
            return result;
        }

        internal static bool HasAny(double?[][] zones)
        {
            if (zones == null) return false;
            for (var corner = 0; corner < zones.Length; corner++)
            {
                if (zones[corner] == null) continue;
                for (var zone = 0; zone < zones[corner].Length; zone++)
                    if (zones[corner][zone].HasValue) return true;
            }
            return false;
        }
    }

    /// <summary>
    /// Bevroren stand van wear + karkas op één moment. <see cref="ObservedAt"/> is het
    /// moment waarop de connector de waarde voor het eerst zag, niet het verzendmoment.
    /// </summary>
    public sealed class TyreSnapshot
    {
        public string ObservedAt { get; set; }
        public double? SessionTimeSeconds { get; set; }
        public int? Lap { get; set; }
        public int? SetsUsed { get; set; }
        /// <summary>session_start of sim_refresh.</summary>
        public string Trigger { get; set; }
        public double?[][] WearPercent { get; set; }
        public double?[][] CarcassTempC { get; set; }
        public DateTime CapturedUtc { get; set; }
    }

    /// <summary>
    /// State machine voor de bandenmeting. Een pit-entry is een kopie, geen bewijs
    /// van montage of van de fysieke meettijd. Houdt de laatst gezien stand bij, detecteert de
    /// sim-refresh (wear of karkas verspringt) én de pit-entry-flank, en laat het anker
    /// 120 s meelopen.
    ///
    /// Bewust geen SimHub- of iRacing-referentie: dit is pure logica, zodat het te
    /// compileren en te testen is zonder de sim.
    /// </summary>
    public sealed class TyreSnapshotTracker
    {
        /// <summary>Een zone telt als gewijzigd boven 0,05 procentpunt (ruwe waarde, vóór afronding).</summary>
        public const double WearChangeThresholdPercent = 0.05;
        /// <summary>Karkas telt als gewijzigd boven 0,5 °C.</summary>
        public const double CarcassChangeThresholdC = 0.5;
        /// <summary>Hoe lang het pit-entry-anker meegaat.</summary>
        public const double PitEntryWindowSeconds = 120.0;
        // Kleine terugwaartse sprongen in sessietijd negeren; een echte sprong = nieuwe sessie.
        private const double ClockSkewToleranceSeconds = 5.0;

        private TyreSnapshot _last;
        private TyreSnapshot _pitEntry;
        private bool _refreshSeen;
        private bool _onPitRoad;
        private string _session;
        private double? _time;
        private int? _setsUsed;
        private object _epoch = new object();
        private TyreZoneReading _current;
        private TyreZoneReading _raw;
        private int? _observedLap;
        private readonly double?[] _frozen = new double?[12];
        private DateTime _observed;
        private bool _timed;
        private WearClocks _clocks;
        private volatile string _activeEpoch;
        private V3WearEvidence _evidence;
        private V3TyreSets _sets;
        private int? _compound;

        // Raw channel observation times, NOT SDK sample times or fitted-set IDs.
        private sealed class WearClocks
        {
            internal readonly string Epoch = Guid.NewGuid().ToString("N");
            internal readonly double?[] Values = new double?[16];
            internal readonly long[] Times = new long[16];
            internal object Grant, Context;
            internal long Ms;
            internal double Seconds;
            internal int Lap;
            internal long? Tick;

            internal long? Observe(int index, double? value)
            {
                if (!value.HasValue) return null; // retain last known value and time across mask changes
                if (Values[index] != value)
                {
                    Values[index] = value;
                    Times[index] = Ms;
                }
                return Times[index];
            }
        }

        internal void InterruptEvidence()
        {
            _activeEpoch = null;
            _clocks = null;
            _evidence = null;
        }

        internal static V3TyreSets ReadSets(RawChannelReader raw)
        {
            return new V3TyreSets {
                Used = Count(raw, "TireSetsUsed"), Available = Count(raw, "TireSetsAvailable"),
                FrontLeft = Count(raw, "LFTiresUsed"), FrontRight = Count(raw, "RFTiresUsed"),
                RearLeft = Count(raw, "LRTiresUsed"), RearRight = Count(raw, "RRTiresUsed")
            };
        }

        private static int? Count(RawChannelReader raw, string key)
        {
            var value = raw.ReadNumber(key, 0, 255);
            return value.HasValue && value.Value == Math.Truncate(value.Value) ? (int?)value.Value : null;
        }

        // Complete the same callback only after the measurement pipeline has established
        // the segment and binding. A separate SDK clock is a veto, not the timestamp.
        internal void BindEvidence(TelemetrySample sample, string transport, V3TyreSets sets, int? compound, object grant)
        {
            var c = sample?.ObservationLapContext;
            if (grant == null || c == null || sets == null || _current == null || !compound.HasValue
                || string.IsNullOrEmpty(transport) || string.IsNullOrEmpty(sample.SegmentId)
                || string.IsNullOrEmpty(sample.ObservedSessionId) || string.IsNullOrEmpty(sample.CurrentDriverName)
                || string.IsNullOrEmpty(c.CarId) || !(c.TrackId > 0) || sample.ResetOrTow != false
                || !_timed || !(_time >= 0) || sample.SessionTimeSeconds != _time || !(sample.LapNumber > 0)
                || _observed.Kind != DateTimeKind.Utc)
            { InterruptEvidence(); return; }
            var ms = new DateTimeOffset(_observed).ToUnixTimeMilliseconds();
            var state = _clocks;
            if (ms <= 0 || (state != null && (ms < state.Ms || _time < state.Seconds
                || sample.LapNumber < state.Lap || sample.SdkTick < state.Tick)))
            { InterruptEvidence(); return; }
            var context = new { transport, sample.SegmentId, sample.ObservedSessionId, sample.CurrentDriverId,
                sample.CurrentDriverName, c.CarId, c.TrackId, c.TrackConfig, c.SessionNumber, c.SessionUniqueId, compound };
            if (state == null || state.Grant != grant || !context.Equals(state.Context)
                || ms - state.Ms > 5000 || _time - state.Seconds > 5 || sample.LapNumber > state.Lap + 1)
            {
                // Update runs before the pipeline establishes continuity. Seed every
                // slot (including missing ones) from this callback, not its filtered copy.
                _current = _raw;
                for (var i = 0; i < _frozen.Length; i++)
                    _frozen[i] = _raw.WearPercent[i / 3][i % 3];
                if (_last != null && ChangedBeyond(_raw.WearPercent, _last.WearPercent, 0))
                    StoreSnapshot(_raw, _time, _observedLap, _setsUsed, _observed);
                _clocks = state = new WearClocks { Grant = grant, Context = context };
            }
            _activeEpoch = state.Epoch;
            state.Ms = ms;
            state.Seconds = _time.Value;
            state.Lap = sample.LapNumber.Value;
            state.Tick = sample.SdkTick;
            _sets = sets;
            _compound = compound;
            var evidence = new V3WearEvidence { Epoch = state.Epoch, Grant = grant, Transport = transport,
                SessionKey = _session, Driver = sample.CurrentDriverId, DriverName = sample.CurrentDriverName,
                Car = c.CarId, Track = c.TrackId, Layout = c.TrackConfig, Seconds = state.Seconds, Lap = state.Lap,
                TickUtcMs = ms, ZoneMs = new long?[12], CounterMs = new long?[4] };
            for (var i = 0; i < 12; i++)
                evidence.ZoneMs[i] = state.Observe(i, _current.WearPercent[i / 3][i % 3]);
            var counts = new[] { sets.FrontLeft, sets.FrontRight, sets.RearLeft, sets.RearRight };
            for (var i = 0; i < 4; i++)
                evidence.CounterMs[i] = state.Observe(12 + i, counts[i]);
            _evidence = _current.HasWear ? evidence : null;
        }

        internal V3Tyres Capture(RawChannelReader channels, double? sessionTimeSeconds, int? lap, V3TyreEnvironment environment)
        {
            var sets = ReadSets(channels);
            if (!sets.Used.HasValue && !sets.Available.HasValue && !sets.FrontLeft.HasValue
                && !sets.FrontRight.HasValue && !sets.RearLeft.HasValue && !sets.RearRight.HasValue) sets = null;
            var compound = channels.ReadInt("PlayerTireCompound", 0, 255);
            var wear = ToTyreZones(_last?.WearPercent, 2);
            var carcass = ToTyreZones(_last?.CarcassTempC, 1);
            var entry = _pitEntry;
            if (wear == null && carcass == null && sets == null && environment == null && compound == null && entry == null) return null;
            return new V3Tyres {
                ObservedAt = _last?.ObservedAt ?? UtcText(DateTime.UtcNow),
                SessionTimeSeconds = _last != null ? _last.SessionTimeSeconds : sessionTimeSeconds,
                Lap = _last != null ? _last.Lap : lap, Trigger = _last?.Trigger ?? "session_start",
                WearPercent = wear, CarcassTempC = carcass, Sets = sets, CompoundId = compound, Environment = environment,
                WearEvidenceV1 = wear == null ? null : Evidence(sets, compound),
                PitEntry = entry == null ? null : new V3TyrePitEntry {
                    ObservedAt = entry.ObservedAt, SessionTimeSeconds = entry.SessionTimeSeconds,
                    Lap = entry.Lap, SetsUsed = entry.SetsUsed, WearPercent = ToTyreZones(entry.WearPercent, 2),
                    CarcassTempC = ToTyreZones(entry.CarcassTempC, 1)
                }
            };
        }

        private static V3TyreZones ToTyreZones(double?[][] zones, int decimals)
        {
            if (!TyreZoneReading.HasAny(zones)) return null;
            double?[] Row(int corner)
            {
                var source = zones[corner];
                if (!Array.Exists(source, value => value.HasValue)) return null;
                return Array.ConvertAll(source, value => RoundTyreValue(value, decimals));
            }
            return new V3TyreZones { FrontLeft = Row(0), FrontRight = Row(1), RearLeft = Row(2), RearRight = Row(3) };
        }

        internal static double? RoundTyreValue(double? value, int decimals)
        {
            if (!Finite(value).HasValue) return null;
            try { return (double?)Math.Round((decimal)value.Value, decimals); }
            catch (OverflowException) { return null; }
        }

        private V3WearEvidence Evidence(V3TyreSets sets, int? compound)
        {
            if (_evidence == null || _compound != compound || sets?.FrontLeft != _sets.FrontLeft
                || sets?.FrontRight != _sets.FrontRight || sets?.RearLeft != _sets.RearLeft
                || sets?.RearRight != _sets.RearRight || sets?.Used != _sets.Used || sets?.Available != _sets.Available)
                return null;
            return _evidence;
        }

        internal bool Permitted(TelemetryEnvelopeV3 frame, object grant, DateTime utc)
        {
            var evidence = frame.Tyres?.WearEvidenceV1;
            if (evidence == null) return true;
            DateTimeOffset at;
            if (grant == null || evidence.Grant != grant || evidence.Epoch != _activeEpoch
                || evidence.Transport != frame.TransportSessionId || frame.Session?.IsInCar != true
                || string.IsNullOrEmpty(frame.Session.ObservedSessionId) || string.IsNullOrEmpty(frame.Session.SessionType)
                || evidence.SessionKey != frame.Session.ObservedSessionId + "|" + frame.Session.SessionType
                || frame.Identity == null || evidence.DriverName != frame.Identity.CurrentDriverName
                || (evidence.Driver != null && evidence.Driver != frame.Identity.CurrentDriverId)
                || evidence.Car != frame.Identity.CarId || evidence.Track != frame.Identity.TrackId
                || evidence.Layout != frame.Identity.TrackConfig || evidence.Seconds != frame.Session.SessionTimeSeconds
                || evidence.Lap != frame.Timing?.CompletedLaps + 1
                || !DateTimeOffset.TryParse(frame.CapturedAt, System.Globalization.CultureInfo.InvariantCulture,
                    System.Globalization.DateTimeStyles.None, out at)) return false;
            var age = new DateTimeOffset(utc).ToUnixTimeMilliseconds() - evidence.TickUtcMs;
            return age >= 0 && age <= 5000 && evidence.TickUtcMs <= at.ToUnixTimeMilliseconds();
        }

        internal WearReading MeasurementWear()
        {
            var wear = _current?.MeasurementWear();
            if (wear != null) wear.CaptureEpoch = _epoch;
            return wear;
        }

        /// <summary>Laatst gezien stand (de set die er nu op zit), of null.</summary>
        public TyreSnapshot Last { get { return _last; } }

        /// <summary>De stand van vóór de pit-refresh, of null buiten het venster.</summary>
        public TyreSnapshot PitEntry { get { return _pitEntry; } }

        public void Reset()
        {
            InterruptEvidence();
            Array.Clear(_frozen, 0, _frozen.Length);
            _last = null;
            _pitEntry = null;
            _refreshSeen = false;
            _onPitRoad = false;
            _session = null;
            _time = null;
            _setsUsed = null;
            if (_current != null) _epoch = new object();
            _raw = null;
            _current = null;
        }

        /// <summary>
        /// Eén tick. Volgorde is bewust: eerst de pit-entry-flank bepalen (de stand van
        /// vóór deze tick is de set die eraf gaat), dan de refresh detecteren, dan het
        /// anker zetten, dan het venster sluiten.
        /// </summary>
        public bool Update(TyreZoneReading reading, double? sessionTimeSeconds, int? lap, int? setsUsed, bool? onPitRoad, DateTime utcNow, string session = null)
        {
            var sessionTime = Finite(sessionTimeSeconds);
            var restart = session != _session || sessionTime < _time - ClockSkewToleranceSeconds;
            if (restart) Reset();
            _session = session;
            _time = sessionTime ?? _time;
            _observed = utcNow;
            _timed = sessionTime.HasValue;
            _raw = reading;
            _observedLap = lap;
            _evidence = null;
            // Freeze independently, even when a different corner or temperature
            // refreshes the legacy composite snapshot. Do not mutate reader arrays.
            if (reading != null)
            {
                double?[][] zones = null;
                for (var i = 0; i < _frozen.Length; i++)
                {
                    var value = reading.WearPercent[i / 3][i % 3];
                    if (!value.HasValue) continue;
                    if (!_frozen[i].HasValue || Math.Abs(value.Value - _frozen[i].Value) > WearChangeThresholdPercent + 1e-10)
                        _frozen[i] = value;
                    else if (_frozen[i] != value)
                    {
                        if (zones == null) zones = Clone(reading.WearPercent);
                        zones[i / 3][i % 3] = _frozen[i];
                    }
                }
                if (zones != null) reading = new TyreZoneReading(zones, reading.CarcassTempC);
            }
            _current = reading;
            var pitEntryFlank = onPitRoad == true && !_onPitRoad;
            _onPitRoad = onPitRoad ?? _onPitRoad;
            var previous = _last;

            if (reading == null || reading.IsEmpty) _last = null;
            else if (previous == null || Differs(reading, previous))
                StoreSnapshot(reading, sessionTime, lap, setsUsed, utcNow);

            if (pitEntryFlank)
            {
                // Only an observed incoming set can anchor a visit. Never recycle
                // the previous visit or use a post-service counter on this flank.
                _pitEntry = null;
                if (previous != null && _last != null)
                {
                    _pitEntry = new TyreSnapshot
                    {
                        ObservedAt = UtcText(utcNow),
                        SessionTimeSeconds = sessionTime,
                        Lap = lap,
                        SetsUsed = _setsUsed,
                        Trigger = "pit_entry",
                        WearPercent = Clone(previous.WearPercent),
                        CarcassTempC = Clone(previous.CarcassTempC),
                        CapturedUtc = utcNow
                    };
                }
            }

            _setsUsed = setsUsed;
            ExpirePitEntry(sessionTime, utcNow);
            return restart;
        }

        private void StoreSnapshot(TyreZoneReading reading, double? sessionTime, int? lap, int? setsUsed, DateTime utcNow)
        {
            _last = new TyreSnapshot
            {
                ObservedAt = UtcText(utcNow),
                SessionTimeSeconds = sessionTime,
                Lap = lap,
                SetsUsed = setsUsed,
                Trigger = _refreshSeen ? "sim_refresh" : "session_start",
                WearPercent = Clone(reading.WearPercent),
                CarcassTempC = Clone(reading.CarcassTempC),
                CapturedUtc = utcNow
            };
            _refreshSeen = true;
        }

        private void ExpirePitEntry(double? sessionTimeSeconds, DateTime utcNow)
        {
            if (_pitEntry == null) return;
            double elapsed;
            if (_pitEntry.SessionTimeSeconds.HasValue && sessionTimeSeconds.HasValue)
                elapsed = sessionTimeSeconds.Value - _pitEntry.SessionTimeSeconds.Value;
            else
                elapsed = (utcNow - _pitEntry.CapturedUtc).TotalSeconds;
            if (elapsed > PitEntryWindowSeconds || elapsed < -ClockSkewToleranceSeconds) _pitEntry = null;
        }

        private static bool Differs(TyreZoneReading reading, TyreSnapshot snapshot)
        {
            return ChangedBeyond(reading.WearPercent, snapshot.WearPercent, WearChangeThresholdPercent)
                || ChangedBeyond(reading.CarcassTempC, snapshot.CarcassTempC, CarcassChangeThresholdC);
        }

        private static bool ChangedBeyond(double?[][] current, double?[][] previous, double threshold)
        {
            for (var corner = 0; corner < 4; corner++)
            {
                var left = current != null && corner < current.Length ? current[corner] : null;
                var right = previous != null && corner < previous.Length ? previous[corner] : null;
                for (var zone = 0; zone < 3; zone++)
                {
                    var a = left != null && zone < left.Length ? left[zone] : null;
                    var b = right != null && zone < right.Length ? right[zone] : null;
                    if (a.HasValue != b.HasValue) return true;
                    if (a.HasValue && Math.Abs(a.Value - b.Value) > threshold) return true;
                }
            }
            return false;
        }

        internal static double?[][] Clone(double?[][] zones)
        {
            return TyreZoneReading.Normalize(zones);
        }

        internal static string UtcText(DateTime utcNow)
        {
            return utcNow.ToUniversalTime().ToString("o");
        }

        private static double? Finite(double? value)
        {
            if (!value.HasValue) return null;
            if (double.IsNaN(value.Value) || double.IsInfinity(value.Value)) return null;
            return value;
        }
    }
}
