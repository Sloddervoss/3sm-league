using System;
using System.Collections.Generic;
using System.IO;
using System.Globalization;
using System.Runtime.Serialization;
using System.Text;
using Fields = System.Collections.Generic.Dictionary<string, string>;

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
            [DataMember(Name = "category")] internal string Category;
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
        private string _category;
        private long _nextProbe, _expires;
        private int _expected, _probeTick;
        private long _nextRead;
        private bool _delivered;
        private Offer _pending;

        internal Offer Capture(ObservationProducerIdentity pair, TelemetryEnvelopeV3 frame, Func<IrSdkImage> read, long now)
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
                    _nextRead = 0;
                    _expected = 0;
                    _delivered = false;
                }
                // This scope is per authenticated connection, independent of opt-in
                // to the persistent observation ledger and its generation history.
                if (pair == null || !pair.HasAuthorization
                    || string.IsNullOrEmpty(_transport) || frame.Session?.IsInCar != true) return null;
                if (now >= _expires) _expected = 0;
                if (now < _nextRead || (_expected == 0 && now < _nextProbe)) return null;
                _nextRead = now + 5000; // Bound retries even on malformed or missing data.
                var image = read();
                if (image == null || image.ReadScalar("IsOnTrack", IrSdkImage.TypeBool) != 1
                    || image.ReadScalar("IsOnTrackCar", IrSdkImage.TypeBool) != 1
                    || image.ReadScalar("IsReplayPlaying", IrSdkImage.TypeBool) != 0) return null;
                int player = (int)(image.ReadScalar("PlayerCarIdx", IrSdkImage.TypeInt) ?? -1);
                if (player < 0 || player > 63) return null;
                var weekend = new Fields();
                var info = new Fields();
                var rows = new List<Fields>();
                // Restore a grant only after proving the same session and discipline.
                // Missing, duplicate or unrecognized metadata must not carry it forward.
                var expected = _expected;
                _expected = 0;
                if (!Session(image.RatingSessionInfo(), weekend, info, rows, player, expected)) return null;
                var sub = Integer(weekend, "SubSessionID");
                if (sub < 1 || weekend["SimMode"] != "full") return null;
                string category;
                switch (weekend["Category"])
                {
                    case "SportsCar": category = "sports_car"; break;
                    case "Formula": category = "formula_car"; break;
                    case "Oval": category = "oval"; break;
                    case "DirtOval": category = "dirt_oval"; break;
                    case "DirtRoad": category = "dirt_road"; break;
                    default: return null;
                }
                if (sub != _subSession || category != _category)
                {
                    _subSession = sub;
                    _category = category;
                    _delivered = false;
                }
                else _expected = expected;
                int pace = Integer(info, "PaceCarIdx");
                if (_delivered || Integer(info, "DriverCarIdx") != player || pace == player || pace >= 128
                    || (pace < 0 && info["PaceCarIdx"] != "-1")) return null;
                if (_expected == 0)
                {
                    if (now < _nextProbe) return null;
                    _probeTick = image.TickCount;
                    _nextRead = now;
                    return _pending = new Offer { Captured = now };
                }
                if (image.TickCount <= _probeTick) return null;
                var sample = ReadOwnDriver(info, rows, player, _expected, category);
                return sample == null ? null : (_pending = new Offer { Captured = now, Value = sample });
            }
            catch { return null; } // A malformed SDK tree must not cost a normal frame.
        }

        // Strict subset of the SDK's line-oriented YAML, not a general YAML loader.
        // Only project rating fields for the player slot after a positive ACK.
        private static bool Session(string text, Fields weekend, Fields info, List<Fields> rows, int player, int expected)
        {
            if (text == null || text.IndexOf('\0') >= 0) return false;
            var input = new StringReader(text);
            if (input.ReadLine() != "---") return false;
            bool sawWeekend = false, sawInfo = false, drivers = false;
            Fields section = null, row = null;
            string line;
            for (int n = 0; n < 32768 && (line = input.ReadLine()) != null; n++)
            {
                if (line.Length == 0) continue;
                if (line == "...") return sawWeekend && sawInfo && rows.Count > 0 && input.ReadToEnd().Trim().Length == 0;
                if (line[0] != ' ')
                {
                    if (!line.EndsWith(":", StringComparison.Ordinal)) return false;
                    section = null;
                    if (line == "WeekendInfo:")
                    {
                        if (sawWeekend) return false;
                        sawWeekend = true;
                        section = weekend;
                    }
                    if (line == "DriverInfo:")
                    {
                        if (sawInfo) return false;
                        sawInfo = true;
                        section = info;
                    }
                    continue;
                }
                if (section == null) continue;
                if (section == info && line == " Drivers:")
                {
                    if (drivers) return false;
                    drivers = true;
                    continue;
                }
                if (section == info && drivers)
                {
                    const string prefix = " - CarIdx: ";
                    if (line.StartsWith(prefix, StringComparison.Ordinal))
                    {
                        if (rows.Count >= 128) return false;
                        row = new Fields { ["CarIdx"] = line.Substring(prefix.Length) };
                        rows.Add(row);
                        continue;
                    }
                    if (row == null || !line.StartsWith("   ", StringComparison.Ordinal) || line.StartsWith("    ", StringComparison.Ordinal)) return false;
                    int colon = line.IndexOf(':');
                    if (colon < 4) return false;
                    string key = line.Substring(3, colon - 3);
                    if (key == "CarIdx") return false;
                    if (key != "UserID" && (expected == 0 || Integer(row, "CarIdx") != player
                        || (key != "CarIsAI" && key != "CarIsPaceCar" && key != "IsSpectator" && key != "IRating"
                            && key != "LicLevel" && key != "LicSubLevel" && key != "LicString"))) continue;
                    row.Add(key, line.Substring(colon + 1).Trim());
                }
                else if (line.Length > 1 && line[1] != ' ')
                {
                    int colon = line.IndexOf(':');
                    if (colon < 2) return false;
                    string key = line.Substring(1, colon - 1);
                    if (key == "Drivers") return false;
                    if (key == "Category" || key == "SimMode" || key == "SubSessionID" || key == "DriverCarIdx"
                        || key == "DriverUserID" || key == "PaceCarIdx") section.Add(key, line.Substring(colon + 1).Trim());
                }
            }
            return false;
        }

        // DriverUserID is the local user, not
        // necessarily the driver currently occupying a shared car.
        private static Sample ReadOwnDriver(Fields info, List<Fields> rows, int player, int expected, string category)
        {
            if (Integer(info, "DriverUserID") != expected) return null;
            Fields own = null;
            foreach (var row in rows)
            {
                var index = Integer(row, "CarIdx");
                if (index < 0 || index >= 128) return null;
                var user = Integer(row, "UserID");
                if (user < 0 && row["UserID"] != "-1") return null;
                if (index != player && user != expected) continue;
                if (own != null || index != player || user != expected) return null;
                own = row;
            }
            if (own == null || own["IsSpectator"] != "0" || own["CarIsAI"] != "0" || own["CarIsPaceCar"] != "0") return null;
            var rating = Integer(own, "IRating");
            var level = Integer(own, "LicLevel");
            var sr = Integer(own, "LicSubLevel");
            if (rating < 2 || rating > 20000 || level < 1 || level > 20 || sr < 100 || sr > 499) return null;
            var license = "RDCBA"[(level - 1) / 4].ToString();
            if (own.TryGetValue("LicString", out var text) && text != license + " " + (sr / 100m).ToString("0.00", CultureInfo.InvariantCulture)) return null;
            return new Sample { User = expected, Player = player, Driver = player, Car = player,
                Category = category, Rating = rating, License = license, Safety = sr / 100m };
        }

        private static int Integer(Fields source, string key)
        {
            return source.TryGetValue(key, out var value) && int.TryParse(value, NumberStyles.None,
                CultureInfo.InvariantCulture, out var number) ? number : -1;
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
