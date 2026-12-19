using System;
using System.Globalization;
using System.Text;

namespace ThreeSM.EnduranceConnector
{
    // Leaf lock shared only by settings writes and synchronous HTTP launch.
    // Never hold it while planning, taking host/outbox locks or awaiting I/O.
    internal sealed class WearLaunchGate
    {
        private readonly object _gate = new object();
        private Permit _current;
        internal volatile object ConsentEpoch = new object();
        // A queued legacy visit must not regain consent on a later opt-in.
        // Unlike the launch permit this stamp survives unrelated wear changes.
        private object _visitConsent;
        internal object VisitConsent { get { lock (_gate) return _visitConsent; } }

        internal void Update(ConnectorSettings settings, Action<ConnectorSettings> update)
        {
            lock (_gate)
            {
                var before = settings.TyreTelemetryEnabled;
                var visits = settings.ObservationOptIn && settings.UseCentralRelay;
                try { update(settings); }
                finally
                {
                    if (before != settings.TyreTelemetryEnabled || visits != (settings.ObservationOptIn && settings.UseCentralRelay))
                    {
                        ConsentEpoch = new object();
                        _current = null;
                    }
                    if (visits != (settings.ObservationOptIn && settings.UseCentralRelay))
                    {
                        _visitConsent = new object();
                        _current = null;
                    }
                }
            }
        }

        internal Permit Snapshot(Func<bool> validate = null)
        {
            lock (_gate)
            {
                var permit = _current ?? (_current = new Permit(this));
                return validate == null ? permit : new Permit(this, permit, validate);
            }
        }

        internal sealed class Permit
        {
            private readonly WearLaunchGate _owner;
            private readonly Permit _stamp;
            private readonly Func<bool> _validate;
            internal Permit(WearLaunchGate owner, Permit stamp = null, Func<bool> validate = null)
            { _owner = owner; _stamp = stamp ?? this; _validate = validate; }

            // Null means discard the entire plan, including its ACK set.
            internal T TryStart<T>(Func<T> launch) where T : class
            {
                lock (_owner._gate) return _owner._current == _stamp && (_validate == null || _validate()) ? launch() : null;
            }
        }
    }

    /// <summary>
    /// Bepaalt of het optionele `tyres`-blok in dit frame meegaat. Een bandenmeting
    /// verandert in de praktijk alleen bij een pitstop of een nieuwe set; elk frame
    /// opnieuw meesturen is dus bijna altijd dezelfde ~0,7 kB. De tracker blijft elke
    /// tick lopen (daar zit de detectie van een nieuwe set en van de pit-entry), dit
    /// hek bepaalt alleen het verzenden: bij wijziging, of anders één keer per interval.
    ///
    /// Geen SimHub-afhankelijkheid, zodat de logica los te testen is.
    /// </summary>
    public sealed class TyrePublishGate
    {
        public const int DefaultIntervalMilliseconds = 30000;

        internal static void RemoveWear(TelemetryEnvelopeV3 frame)
        {
            frame.Tyres = null;
            var vehicle = frame.Vehicle;
            if (vehicle == null) return;
            foreach (var corner in new[] { vehicle.FrontLeft, vehicle.FrontRight, vehicle.RearLeft, vehicle.RearRight })
                if (corner != null) corner.WearPercent = null;
        }

        private string _signature;
        private long _publishedAtMs;
        private bool _published;
        private bool _inPit;

        /// <summary>Laatst uitgezonden signatuur (null = er is nog niets uitgezonden).</summary>
        public string LastSignature { get { return _signature; } }

        // Preserve the original public API for callers with a known pit status.
        public bool ShouldPublish(string signature, long nowMs, int intervalMilliseconds, bool force = false)
        {
            return ShouldPublish(signature, nowMs, intervalMilliseconds, (bool?)force);
        }

        /// <summary>
        /// True als dit blok verzonden moet worden: eerste keer, inhoud gewijzigd, het
        /// interval is verstreken, in de pitstraat en bij de eerste bevestigde uitrit.
        /// Een onbekende pitstatus (null) laat de laatst bekende stand intact.
        /// False = het blok is identiek en nog te jong.
        /// Een lege signatuur (geen meting) wordt nooit verzonden.
        /// </summary>
        public bool ShouldPublish(string signature, long nowMs, int intervalMilliseconds, bool? onPitRoad)
        {
            if (string.IsNullOrEmpty(signature)) return false;
            var interval = intervalMilliseconds > 0 ? intervalMilliseconds : DefaultIntervalMilliseconds;
            // The first road frame closes the visit even when the sim still
            // carries the last pit reading. Do not retimestamp that reading.
            var leavingPit = _inPit && onPitRoad == false;
            if (onPitRoad.HasValue) _inPit = onPitRoad.Value;
            if (onPitRoad == true || leavingPit || !_published || !string.Equals(signature, _signature, StringComparison.Ordinal))
            {
                _signature = signature;
                _publishedAtMs = nowMs;
                _published = true;
                return true;
            }
            if (nowMs - _publishedAtMs < interval) return false;
            _publishedAtMs = nowMs;
            return true;
        }

        /// <summary>Vergeet de vorige stand, zodat de volgende meting direct meegaat.</summary>
        public void Reset()
        {
            _signature = null;
            _publishedAtMs = 0;
            _published = false;
            _inPit = false;
        }
    }

    /// <summary>
    /// Stabiele, korte vingerafdruk van een bandenblok. Hiermee vergelijkt het hek de
    /// inhoud van dit frame met de vorige. Bewust zonder JSON-serialisatie: dat kost per
    /// tick een eigen serializer en dat is precies wat we willen vermijden.
    /// </summary>
    public static class TyreSignature
    {
        public static string Of(V3Tyres tyres)
        {
            if (tyres == null) return null;
            var sb = new StringBuilder(192);
            // Without a zone snapshot these are frame timestamps, not refresh evidence.
            if (tyres.WearPercent != null || tyres.CarcassTempC != null)
            {
                Text(sb, tyres.ObservedAt);
                DoubleValue(sb, tyres.SessionTimeSeconds);
                IntValue(sb, tyres.Lap);
            }
            Text(sb, tyres.Trigger);
            IntValue(sb, tyres.CompoundId);
            Zones(sb, tyres.WearPercent);
            var evidence = tyres.WearEvidenceV1;
            if (evidence != null)
            {
                Text(sb, evidence.Epoch);
                foreach (var time in evidence.ZoneMs) sb.Append(time).Append('|');
                foreach (var time in evidence.CounterMs) sb.Append(time).Append('|');
            }
            Zones(sb, tyres.CarcassTempC);
            Sets(sb, tyres.Sets);
            Environment(sb, tyres.Environment);
            PitEntry(sb, tyres.PitEntry);
            return sb.ToString();
        }

        private static void Text(StringBuilder sb, string value)
        {
            sb.Append(value == null ? "-" : value).Append('|');
        }

        private static void DoubleValue(StringBuilder sb, double? value)
        {
            sb.Append(value.HasValue ? value.Value.ToString("R", CultureInfo.InvariantCulture) : "-").Append('|');
        }

        private static void IntValue(StringBuilder sb, int? value)
        {
            sb.Append(value.HasValue ? value.Value.ToString(CultureInfo.InvariantCulture) : "-").Append('|');
        }

        private static void Zones(StringBuilder sb, V3TyreZones zones)
        {
            if (zones == null) { sb.Append("-|"); return; }
            Row(sb, zones.FrontLeft);
            Row(sb, zones.FrontRight);
            Row(sb, zones.RearLeft);
            Row(sb, zones.RearRight);
        }

        private static void Row(StringBuilder sb, double?[] row)
        {
            if (row == null) { sb.Append("-|"); return; }
            for (var i = 0; i < row.Length; i++) DoubleValue(sb, row[i]);
            sb.Append(';');
        }

        private static void Sets(StringBuilder sb, V3TyreSets sets)
        {
            if (sets == null) { sb.Append("-|"); return; }
            IntValue(sb, sets.Used);
            IntValue(sb, sets.Available);
            IntValue(sb, sets.FrontLeft);
            IntValue(sb, sets.FrontRight);
            IntValue(sb, sets.RearLeft);
            IntValue(sb, sets.RearRight);
        }

        private static void Environment(StringBuilder sb, V3TyreEnvironment environment)
        {
            if (environment == null) { sb.Append("-|"); return; }
            DoubleValue(sb, environment.TrackTempC);
            DoubleValue(sb, environment.AirTempC);
            Text(sb, environment.RubberState);
        }

        private static void PitEntry(StringBuilder sb, V3TyrePitEntry pitEntry)
        {
            if (pitEntry == null) { sb.Append("-|"); return; }
            Text(sb, pitEntry.ObservedAt);
            DoubleValue(sb, pitEntry.SessionTimeSeconds);
            IntValue(sb, pitEntry.Lap);
            IntValue(sb, pitEntry.SetsUsed);
            Zones(sb, pitEntry.WearPercent);
            Zones(sb, pitEntry.CarcassTempC);
        }
    }
}
