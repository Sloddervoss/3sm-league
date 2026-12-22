using System;
using System.Collections;
using System.Globalization;
using System.Runtime.Serialization;
using System.Text;
using static ThreeSM.EnduranceConnector.RawChannelReader;

namespace ThreeSM.EnduranceConnector
{
    // One in-memory exchange under the V3 single-flight slot. Never enqueue, log,
    // or attach this to an opponent, measurement row or core serializer.
    internal sealed class SelfRatingSync
    {
        [DataContract]
        internal sealed class Sample
        {
            [DataMember(Name = "userId")] internal int User;
            [DataMember(Name = "playerCarIdx")] internal int Player;
            [DataMember(Name = "driverCarIdx")] internal int Driver;
            [DataMember(Name = "carIdx")] internal int Car;
            [DataMember(Name = "category")] internal string Category = "sports_car";
            [DataMember(Name = "iRating")] internal int Rating;
            [DataMember(Name = "licenseClass")] internal string License;
            [DataMember(Name = "safetyRating")] internal decimal Safety;
        }

        internal sealed class Offer
        {
            internal Sample Value;
            internal long Captured;
            internal bool Included;
        }

        private object _pair;
        private string _transport;
        private int _subSession;
        private long _nextProbe, _expires;
        private int _expected;
        private bool _delivered;
        private Offer _pending;

        internal Offer Capture(ObservationProducerIdentity pair, TelemetryEnvelopeV3 frame, object snapshot, long now)
        {
            _pending = null;
            try
            {
                // The host replaces this immutable identity on each pair transition,
                // even if the device and account UUIDs happen to stay the same.
                if (pair?.RatingScope != _pair || frame.TransportSessionId != _transport)
                {
                    _pair = pair?.RatingScope;
                    _transport = frame.TransportSessionId;
                    _expected = 0;
                    _delivered = false;
                }
                // This scope is per authenticated connection, independent of opt-in
                // to the persistent observation ledger and its generation history.
                if (pair == null || !pair.HasAuthorization
                    || string.IsNullOrEmpty(_transport) || frame.Session?.IsInCar != true) return null;
                var raw = GetMember(snapshot, "RawData");
                var session = GetMember(raw, "SessionData");
                var weekend = GetMember(session, "WeekendInfo");
                var sub = Integer(weekend, "SubSessionID");
                if (sub < 1 || (GetMember(weekend, "Category") as string) != "SportsCar"
                    || (GetMember(weekend, "SimMode") as string) != "full") return null;
                if (sub != _subSession)
                {
                    _subSession = sub;
                    _expected = 0;
                    _delivered = false;
                }
                if (_delivered || (_expected == 0 && now < _nextProbe)) return null;
                var telemetry = GetMember(raw, "Telemetry");
                if (!Flag(telemetry, "IsOnTrack", true) || !Flag(telemetry, "IsOnTrackCar", true)
                    || !Flag(telemetry, "IsReplayPlaying", false)) return null;
                var player = Integer(telemetry, "PlayerCarIdx");
                var info = GetMember(session, "DriverInfo");
                if (player < 0 || player > 63 || Integer(info, "DriverCarIdx") != player
                    || Integer(info, "PaceCarIdx") == player) return null;
                if (now >= _expires) _expected = 0;
                if (_expected == 0)
                {
                    if (now < _nextProbe) return null;
                    return _pending = new Offer { Captured = now };
                }
                var sample = ReadOwnDriver(info, player, _expected);
                return sample == null ? null : (_pending = new Offer { Captured = now, Value = sample });
            }
            catch { return null; } // A malformed SDK tree must not cost a normal frame.
        }

        // Use the canonical SDK tree only. DriverUserID is the local user, not
        // necessarily the driver currently occupying a shared car.
        private static Sample ReadOwnDriver(object info, int player, int expected)
        {
            if (Integer(info, "DriverUserID") != expected) return null;
            var rows = GetMember(info, "Drivers") as IEnumerable;
            if (rows == null) return null;
            object own = null;
            int count = 0;
            foreach (var row in rows)
            {
                if (++count > 128) return null;
                var index = Integer(row, "CarIdx");
                if (index < 0 || index >= 128) return null;
                var user = Integer(row, "UserID");
                if (index != player && user != expected) continue;
                if (own != null || index != player || user != expected) return null;
                own = row;
            }
            if (own == null || !Flag(own, "IsSpectator", false) || !Flag(own, "CarIsAI", false)
                || !Flag(own, "CarIsPaceCar", false)) return null;
            var rating = Integer(own, "IRating");
            var level = Integer(own, "LicLevel");
            var sr = Integer(own, "LicSubLevel");
            if (rating < 2 || rating > 20000 || level < 1 || level > 20 || sr < 100 || sr > 499) return null;
            var license = "RDCBA"[(level - 1) / 4].ToString();
            var text = GetMember(own, "LicString");
            if (text != null && text as string != license + " " + (sr / 100m).ToString("0.00", CultureInfo.InvariantCulture)) return null;
            return new Sample { User = expected, Player = player, Driver = player, Car = player,
                Rating = rating, License = license, Safety = sr / 100m };
        }

        private static int Integer(object source, string key)
        {
            return Integer(GetMember(source, key));
        }

        private static int Integer(object value)
        {
            if (value is int) return (int)value;
            if (value is decimal)
            {
                var d = (decimal)value;
                return d >= 0 && d <= int.MaxValue && d == (int)d ? (int)d : -1;
            }
            int number;
            if (value is string && int.TryParse((string)value, NumberStyles.None, CultureInfo.InvariantCulture, out number)) return number;
            var n = value is string ? null : CaptureNumber(value);
            return n >= 0 && n <= int.MaxValue && n == (int)n.Value ? (int)n.Value : -1;
        }

        private static bool Flag(object source, string key, bool expected)
        {
            var value = GetMember(source, key);
            return value is bool ? (bool)value == expected : Integer(value) == (expected ? 1 : 0);
        }

        internal string Append(string body, Offer offer, ObservationProducerIdentity current, string transport, long now)
        {
            if (offer == null || offer != _pending) return body;
            offer.Included = false;
            if (current?.RatingScope != _pair || transport != _transport || now < offer.Captured || now - offer.Captured >= 10000
                || (offer.Value != null && now >= _expires)) return body;
            try
            {
                var member = offer.Value == null ? "\"selfRatingProbe\":true" : "\"selfRating\":" + MeasurementJson.Serialize(offer.Value);
                var result = MeasurementJson.InjectIntoFrame(body, member);
                if (Encoding.UTF8.GetByteCount(result) > MeasurementFramePlanner.MaxFrameBodyBytes) return body;
                if (offer.Value == null) _nextProbe = now + 60000;
                else _expected = 0; // Single use, even on transport failure.
                offer.Included = true;
                return result;
            }
            catch { return body; }
        }

        internal void Complete(Offer offer, ObservationProducerIdentity current, string transport, int user, long now)
        {
            if (offer == null || offer != _pending) return;
            _pending = null;
            if (!offer.Included || current?.RatingScope != _pair || transport != _transport || user <= 0
                || now < offer.Captured || now - offer.Captured >= 120000) return;
            if (offer.Value != null) _delivered = user == offer.Value.User;
            else { _expected = user; _expires = offer.Captured + 120000; }
        }

        internal static int ReadAck(int status, string json)
        {
            if (status != 202 || json == null || json.Length > 16384 || json.IndexOf("selfRatingUserId", StringComparison.Ordinal) < 0) return 0;
            try { return MeasurementJson.AcceptedPositiveId(json, "selfRatingUserId"); }
            catch { return 0; }
        }
    }
}
