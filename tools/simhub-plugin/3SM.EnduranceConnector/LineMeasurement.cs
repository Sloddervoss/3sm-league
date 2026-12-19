using System;
using System.Globalization;

namespace ThreeSM.EnduranceConnector
{
    // Same-image SDK values. No fallback to a previous tick or a wall-clock duration.
    internal sealed class LineSignals
    {
        internal string SessionType;
        internal double Distance;
        internal uint Flags;
        internal int Incidents, Player;
        internal bool? Traffic;
        internal ulong FieldLow, FieldHigh;
        internal double? Fuel, Throttle, Brake;
    }

    // Constant space: one preceding raw tick, one anchor and at most one result
    // waiting for the rate-limited legacy accumulator to observe the counter step.
    internal sealed class LineMeasurement
    {
        private sealed class Anchor
        {
            internal readonly int Ms, GapMs;
            internal readonly int? Ml;
            internal Anchor(int ms, int gap, int? ml) { Ms = ms; GapMs = gap; Ml = ml; }
        }

        private TelemetrySample _last;
        private Anchor _start;
        private int _pendingLap;
        private MeasurementLineV1Dto _pending;
        private bool _fuel, _pedals, _traffic, _unknown, _caution;
        private ulong _seenLow, _seenHigh;
        private double _coast;

        internal void Reset()
        {
            _last = null;
            _start = null;
            _pending = null;
            _seenLow = _seenHigh = 0;
        }

        private static bool Known(string value)
        {
            return !string.IsNullOrWhiteSpace(value) && !string.Equals(value.Trim(), "unknown", StringComparison.OrdinalIgnoreCase);
        }

        private static bool Strong(string session, ObservationLapContext c)
        {
            if (session == null || c == null || !(c.SessionUniqueId > 0) || !(c.SessionNumber >= 0)
                || !(c.TrackId > 0) || !Known(c.CarId) || !Known(c.TrackName) || !Known(c.TrackConfig)) return false;
            var suffix = "-s" + c.SessionNumber.Value.ToString(CultureInfo.InvariantCulture);
            if (!session.EndsWith(suffix, StringComparison.Ordinal)) return false;
            int prefix = session.StartsWith("sim-event", StringComparison.Ordinal) ? 9
                : session.StartsWith("sim-sub", StringComparison.Ordinal) || session.StartsWith("sim-uid", StringComparison.Ordinal) ? 7 : 0;
            int id, length = session.Length - suffix.Length - prefix;
            return prefix > 0 && length > 0 && int.TryParse(session.Substring(prefix, length), NumberStyles.None,
                CultureInfo.InvariantCulture, out id) && id > 0 && (!session.StartsWith("sim-uid", StringComparison.Ordinal) || c.SessionUniqueId == id);
        }

        private static bool Safe(TelemetrySample s)
        {
            if (s == null || !s.LineV1Enabled || s.ObservationSchemaVersion != 2 || s.Line == null
                || s.ObservationPairingBinding == null || !s.ObservationPairingBinding.IsComplete
                || s.ObservationLapContext == null || s.ObservedAtUtc.Kind != DateTimeKind.Utc
                || s.OnPitRoad != false || s.InPitStall != false || s.ResetOrTow != false
                || !(s.SdkTick >= 0) || !(s.ResetSourceTime >= 0 && s.ResetSourceTime <= int.MaxValue / 1000d)
                || !(s.SessionTimeSeconds >= 0 && s.SessionTimeSeconds <= int.MaxValue / 1000d)
                || Math.Abs(s.ResetSourceTime.Value - s.SessionTimeSeconds.Value) > .25
                || !(s.LapNumber > 0) || s.LapNumber != s.ResetSourceLap) return false;
            var type = s.Line.SessionType;
            return type == "Race" || type == "Practice" || type == "Offline Testing";
        }

        private static bool SameRun(TelemetrySample a, TelemetrySample b)
        {
            var x = a.ObservationLapContext;
            var y = b.ObservationLapContext;
            return a.ObservedSessionId == b.ObservedSessionId && a.SegmentId == b.SegmentId
                && a.CurrentDriverId == b.CurrentDriverId && a.CurrentDriverName == b.CurrentDriverName
                && ObservationBindingRules.SamePairing(a.ObservationPairingBinding, b.ObservationPairingBinding)
                && x.SessionUniqueId == y.SessionUniqueId && x.SessionNumber == y.SessionNumber && x.CarId == y.CarId
                && x.TrackId == y.TrackId && x.TrackName == y.TrackName && x.TrackConfig == y.TrackConfig
                && a.Line.SessionType == b.Line.SessionType && a.Line.Player == b.Line.Player
                && a.Line.Incidents == b.Line.Incidents;
        }

        // Keep a private copy, including the mutable signals. Run identity was
        // validated at entry and SameRun compares all its fields on every tick.
        private void Remember(TelemetrySample s)
        {
            if (_last == null)
            {
                _last = s.LineSnapshot();
                _last.Line = new LineSignals();
            }
            _last.SdkTick = s.SdkTick;
            _last.ObservedAtUtc = s.ObservedAtUtc;
            _last.SessionTimeSeconds = s.SessionTimeSeconds;
            _last.ResetSourceTime = s.ResetSourceTime;
            _last.LapNumber = s.LapNumber;
            _last.FuelLitres = s.FuelLitres;
            var from = s.Line;
            var to = _last.Line;
            to.SessionType = from.SessionType;
            to.Incidents = from.Incidents;
            to.Player = from.Player;
            to.Distance = from.Distance;
            to.Flags = from.Flags;
            to.Fuel = from.Fuel;
            to.Throttle = from.Throttle;
            to.Brake = from.Brake;
            to.Traffic = from.Traffic;
            to.FieldLow = from.FieldLow;
            to.FieldHigh = from.FieldHigh;
        }

        internal void Observe(TelemetrySample s)
        {
            if (!Safe(s)) { Reset(); return; }
            var a = _last;
            if (a == null)
            {
                if (!Strong(s.ObservedSessionId, s.ObservationLapContext) || string.IsNullOrEmpty(s.SegmentId)
                    || !Known(s.CurrentDriverId) || !ObservationRules.IsText(s.CurrentDriverId, 128))
                { Reset(); return; }
                _seenLow = s.Line.FieldLow;
                _seenHigh = s.Line.FieldHigh;
                Remember(s);
                return;
            }
            var before = a.Line;
            var after = s.Line;
            var dt = (s.ResetSourceTime.Value - a.ResetSourceTime.Value) * 1000;
            var wall = (s.ObservedAtUtc - a.ObservedAtUtc).TotalMilliseconds;
            if (!SameRun(a, s) || wall < 0 || wall > 250 || s.SessionTimeSeconds < a.SessionTimeSeconds
                || after.Fuel > before.Fuel || s.FuelLitres > a.FuelLitres)
            { Reset(); return; }
            // Repeated callbacks do not add coverage; contradictory duplicates break the chain.
            if (a.SdkTick == s.SdkTick && dt == 0 && a.LapNumber == s.LapNumber && before.Distance == after.Distance
                && before.Flags == after.Flags && before.Fuel == after.Fuel && a.FuelLitres == s.FuelLitres
                && before.FieldLow == after.FieldLow && before.FieldHigh == after.FieldHigh
                && before.Traffic == after.Traffic && before.Throttle == after.Throttle && before.Brake == after.Brake) return;
            if (s.SdkTick <= a.SdkTick || dt < 1 - 1e-6 || dt > 250 + 1e-6 || wall == 0)
            { Reset(); return; }

            var change = s.LapNumber.Value - a.LapNumber.Value;
            var travel = after.Distance - before.Distance + change;
            // A wrap without the matching counter, or an early/late step, is never
            // reattached to a guessed lap. Both sides need new passage evidence.
            if (change < 0 || change > 1 || travel < 0 || travel > .05 || (change == 1 && travel == 0))
            { Reset(); return; }
            // A -1/-1 slot is indistinguishable from unused until seen. Remember
            // occupied slots across passages, including a one-callback appearance.
            // A newly seen slot also leaves earlier coverage of this lap uncertain.
            _unknown |= after.FieldLow != _seenLow || after.FieldHigh != _seenHigh;
            _seenLow |= after.FieldLow;
            _seenHigh |= after.FieldHigh;
            if (change == 0)
            {
                if (_start != null) { Include(s); Integrate(before, dt); }
                Remember(s);
                return;
            }

            var fraction = (1 - before.Distance) / travel;
            var ml = before.Fuel + (after.Fuel - before.Fuel) * fraction;
            var anchor = new Anchor(Round(a.ResetSourceTime.Value * 1000 + dt * fraction), Round(dt),
                ml.HasValue ? (int?)Round(ml.Value * 1000) : null);
            if (_start != null)
            {
                Include(s);
                Integrate(before, dt * fraction);
                _pendingLap = a.LapNumber.Value;
                _pending = Finish(anchor, after.SessionType);
            }
            _start = anchor;
            _fuel = _pedals = true;
            _traffic = _unknown = _caution = false;
            _coast = 0;
            Include(a);
            Include(s);
            Integrate(before, dt * (1 - fraction));
            Remember(s);
        }

        private static int Round(double n) { return (int)Math.Round(n, MidpointRounding.AwayFromZero); }

        private void Include(TelemetrySample sample)
        {
            var s = sample.Line;
            _fuel &= s.Fuel.HasValue && CaptureValueRules.FuelLitres(sample.FuelLitres).HasValue;
            _pedals &= s.Throttle >= 0 && s.Throttle <= 1 && s.Brake >= 0 && s.Brake <= 1;
            _traffic |= s.Traffic == true;
            _unknown |= s.FieldLow != _seenLow || s.FieldHigh != _seenHigh;
            _caution |= (s.Flags & (0x8 | 0x100 | 0x4000 | 0x8000)) != 0;
            // A green bit together with unclassified flags is not proof of free running.
            const uint startHidden = 0x10000000, servicePermitted = 0x00040000;
            _unknown |= !s.Traffic.HasValue || (s.Flags & ~(startHidden | servicePermitted)) != 4;
        }

        private void Integrate(LineSignals left, double ms)
        {
            // Left-held pedal state, split at the same passage. No inference of intent.
            if (left.Throttle <= .02 && left.Brake <= .02) _coast += ms;
        }

        private MeasurementLineV1Dto Finish(Anchor end, string sessionType)
        {
            var duration = end.Ms - _start.Ms;
            if (duration < 1000 || duration > 1800000) return null;
            var used = _start.Ml - end.Ml;
            bool pair = _fuel && used >= 200 && used <= 15000;
            return new MeasurementLineV1Dto(sessionType, _start.Ms, end.Ms, _start.GapMs, end.GapMs,
                _caution ? "caution" : _traffic ? "traffic" : _unknown ? "unknown" : "free",
                pair ? _start.Ml : null, pair ? end.Ml : null, _pedals ? (int?)Math.Min(duration, Round(_coast)) : null);
        }

        internal MeasurementLineV1Dto Take(int lap)
        {
            var result = _pendingLap == lap ? _pending : null;
            _pending = null;
            return result;
        }
    }
}
