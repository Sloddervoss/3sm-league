using System;
using System.Collections.Generic;
using System.Globalization;
using System.Runtime.CompilerServices;
using System.Text;
using System.Text.RegularExpressions;
using Map = System.Collections.Generic.Dictionary<string, object>;

namespace ThreeSM.EnduranceConnector
{
    // Strict DTO boundary shared by admission and recovery. Never serialize a parsed
    // visit for retry. Keep integers distinct from strings and rounded doubles.
    internal static class PitVisitDeliveryWire
    {
        internal static readonly Encoding Utf8 = new UTF8Encoding(false, true);
        private static readonly CultureInfo Inv = CultureInfo.InvariantCulture;
        private const string Fields = "visitUid revision transportSessionId observedSessionId segmentId currentDriverId carId trackId trackConfig playerCarIdx connectorVersion policyVersion policyUpdatedAt sessionType sessionState isInCar isStartSequence entry exit laneSeconds standingSeconds stretchSeconds jumped skipped";

        internal sealed class Visit
        {
            internal string Uid, Epoch, Scope, Json;
            internal System.Version Connector;
            internal int Version, Failures;
            internal DateTime Entry;
            internal long Due;
            internal bool Blocked;
        }

        internal static bool Binding(string key)
        {
            if (key == null || key.Length > 90) return false;
            var parts = key.Split('/');
            Guid id; long generation;
            return parts.Length == 3 && Guid.TryParseExact(parts[0], "D", out id) && id != Guid.Empty && parts[0] == id.ToString("D")
                && Guid.TryParseExact(parts[1], "D", out id) && id != Guid.Empty && parts[1] == id.ToString("D")
                && long.TryParse(parts[2], NumberStyles.None, Inv, out generation) && generation <= 9007199254740991L
                && generation.ToString(Inv) == parts[2];
        }

        internal static DateTime Stamp(string value)
        {
            return DateTime.ParseExact(value, "yyyy-MM-dd'T'HH:mm:ss.ffffff'Z'", Inv, DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal);
        }

        internal static int Capability(string key, string json, out string epoch, out bool denied)
        {
            epoch = null; denied = false;
            if (json == null || json.Length > 16384) return 0;
            var root = new Reader(json).Root();
            var obs = (Map)root["observation"];
            var policy = (Map)obs["policy"];
            denied = Equals(policy["captureAllowed"], false);
            var identity = (Map)obs["identity"];
            var ids = key.Split('/');
            if (!Equals(root["accepted"], true) || !Equals(obs["enabled"], true) || !Equals(obs["available"], true)
                || !Equals(obs["mode"], "on") || !Equals(policy["captureAllowed"], true)
                || !Equals(identity["deviceId"], ids[0]) || !Equals(identity["ownerUserId"], ids[1])) return 0;
            var grant = (Map)obs["pitVisitsV1"];
            if (grant.Count != 1) return 0;
            epoch = (string)grant["policyUpdatedAt"];
            Stamp(epoch);
            return Integer(policy["policyVersion"], 1, 2);
        }

        internal static bool Error(string json, string expected)
        {
            var error = new Reader(json).Root();
            return error.Count == 1 && Equals(error["error"], expected);
        }
        internal static bool Ack(string json, string uid)
        {
            var ack = new Reader(json).Root();
            return ack.Count == 4 && Equals(ack["stored"], true) && Equals(ack["visitUid"], uid)
                && Equals(ack["revision"], 1) && (Equals(ack["result"], "inserted") || Equals(ack["result"], "duplicate"));
        }

        private static void Require(bool ok) { if (!ok) throw new FormatException(); }
        private static int Integer(object raw, int min, int max)
        {
            int n = (int)raw;
            Require(n >= min && n <= max);
            return n;
        }
        private static double Number(object raw, double max, int places = -1)
        {
            double n = raw is int ? (int)raw : (double)raw;
            Require(n >= 0 && n <= max && (places < 0 || Math.Round(n, places) == n));
            return n;
        }
        private static readonly string[] VisitFields = Fields.Split(' ');
        private static readonly string[] EdgeFields = { "capturedAt", "sessionTimeSeconds", "lapDistancePct", "onPitRoad" };

        private static void Shape(Map obj, string[] keys)
        {
            Require(obj.Count == keys.Length);
            foreach (var key in keys) Require(obj.ContainsKey(key));
        }
        private static void Text(string s, string secret)
        {
            Require(!string.IsNullOrWhiteSpace(s) && s.Trim() == s && (secret == null || !s.Contains(secret)));
            int count = 0;
            foreach (char ch in s)
            {
                Require(!char.IsControl(ch));
                if (!char.IsLowSurrogate(ch)) count++;
            }
            Require(count <= 120);
        }
        private static DateTime Edge(Map edge, bool entering, out double time, out double pct)
        {
            Shape(edge, EdgeFields);
            Require(Equals(edge["onPitRoad"], entering));
            time = Number(edge["sessionTimeSeconds"], 604800);
            pct = Number(edge["lapDistancePct"], 1, 5) % 1;
            return Stamp((string)edge["capturedAt"]);
        }
        // A stop and its later gate reference the exact same immutable JSON as
        // visit admission. Weak keys use object identity, not UID. Keep only the
        // verified scalars, never mutable queue state, a token or a grant.
        private static readonly ConditionalWeakTable<string, FactParent> Parents = new ConditionalWeakTable<string, FactParent>();

        internal sealed class FactParent
        {
            internal readonly string Uid, Epoch, Connector, Transport, Session, Segment, EntryAt, ExitAt;
            internal readonly int Version;
            internal readonly double Start, End, Standing;
            private readonly string driver, car, config;

            internal FactParent(Visit v, Map obj, double start, double end, double standing)
            {
                Uid = v.Uid; Epoch = v.Epoch; Version = v.Version;
                Connector = (string)obj["connectorVersion"]; Transport = (string)obj["transportSessionId"];
                Session = (string)obj["observedSessionId"]; Segment = (string)obj["segmentId"];
                EntryAt = (string)((Map)obj["entry"])["capturedAt"]; ExitAt = (string)((Map)obj["exit"])["capturedAt"];
                Start = start; End = end; Standing = standing;
                driver = (string)obj["currentDriverId"]; car = (string)obj["carId"]; config = (string)obj["trackConfig"];
            }

            internal void CheckSecret(string secret)
            {
                Text(driver, secret); Text(car, secret);
                if (config != null) Text(config, secret);
            }
        }

        internal static FactParent ForFact(string json, string secret)
        {
            FactParent parent;
            if (!Parents.TryGetValue(json, out parent)) Parse(json, null, secret, out parent);
            else if (secret != null)
            {
                Require(!json.Contains(secret));
                parent.CheckSecret(secret); // escaped text may hide the current token
            }
            return parent;
        }

        internal static Visit Parse(string json, string scope, string secret)
        {
            FactParent ignored;
            return Parse(json, scope, secret, out ignored);
        }

        private static Visit Parse(string json, string scope, string secret, out FactParent parent)
        {
            Require(json.Length <= 4096 && Utf8.GetByteCount(json) <= 4096 && (secret == null || !json.Contains(secret)));
            var obj = new Reader(json).Root();
            Shape(obj, VisitFields);
            var v = new Visit { Json = json, Scope = scope, Uid = (string)obj["visitUid"], Epoch = (string)obj["policyUpdatedAt"], Version = Integer(obj["policyVersion"], 1, 2) };
            Require(Regex.IsMatch(v.Uid, @"\A[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\z") && Equals(obj["revision"], 1));
            Require(Regex.IsMatch((string)obj["transportSessionId"], @"\Asimhub-[0-9a-f]{32}\z"));
            Require(Regex.IsMatch((string)obj["segmentId"], @"\Aseg-[0-9a-f]{12}\z"));
            Require(Regex.IsMatch((string)obj["connectorVersion"], @"\A[0-9]{1,5}(\.[0-9]{1,5}){3}\z"));
            v.Connector = new System.Version((string)obj["connectorVersion"]);
            var match = Regex.Match((string)obj["observedSessionId"], @"\Asim-(?:sub|event|uid)([1-9][0-9]{0,9})-s(0|[1-9][0-9]{0,3})\z");
            Require(match.Success && long.Parse(match.Groups[1].Value, Inv) <= int.MaxValue && int.Parse(match.Groups[2].Value, Inv) <= 1000);
            Text((string)obj["currentDriverId"], secret); Text((string)obj["carId"], secret);
            if (obj["trackConfig"] != null) Text((string)obj["trackConfig"], secret);
            Integer(obj["playerCarIdx"], 0, 127); Integer(obj["trackId"], 1, int.MaxValue);
            Require(Equals(obj["sessionType"], "Race") && Equals(obj["sessionState"], "racing") && Equals(obj["isInCar"], true)
                && Equals(obj["isStartSequence"], false) && Equals(obj["jumped"], false) && obj["skipped"] == null);
            double start, end, a, b;
            v.Entry = Edge((Map)obj["entry"], true, out start, out a);
            var exit = Edge((Map)obj["exit"], false, out end, out b);
            Require(Stamp(v.Epoch) <= v.Entry && v.Entry < exit && a != b);
            var lane = Number(obj["laneSeconds"], 300, 3);
            Require(lane >= 3 && Math.Abs(end - start - lane) <= .000501);
            var standing = Number(obj["standingSeconds"], 180, 3);
            Require(standing < lane);
            if (obj["stretchSeconds"] != null)
            {
                var stretch = Number(obj["stretchSeconds"], lane, 3);
                Require(stretch > 0 && stretch < lane);
            }
            parent = Parents.GetValue(json, _ => new FactParent(v, obj, start, end, standing));
            return v;
        }

        // The legacy measurement reader accepts duplicate names and coerces all
        // numbers to double. These are not safe semantics for a deletion receipt.
        private sealed class Reader
        {
            private static readonly Regex Numeric = new Regex(@"\G-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?");
            private readonly string text;
            private int pos;
            internal Reader(string source) { text = source; }
            internal Map Root()
            {
                var map = (Map)Value(0);
                White(); Require(map != null && pos == text.Length);
                return map;
            }
            private void White() { while (pos < text.Length && " \t\r\n".IndexOf(text[pos]) >= 0) pos++; }
            private bool Take(char c)
            {
                White();
                if (pos == text.Length || text[pos] != c) return false;
                pos++; return true;
            }
            private object Value(int depth)
            {
                Require(depth < 24);
                if (Take('{'))
                {
                    var map = new Map(StringComparer.Ordinal);
                    if (Take('}')) return map;
                    do { var name = Quoted(); Require(Take(':')); map.Add(name, Value(depth + 1)); } while (Take(','));
                    Require(Take('}')); return map;
                }
                if (Take('['))
                {
                    var list = new List<object>();
                    if (!Take(']')) { do { list.Add(Value(depth + 1)); } while (Take(',')); Require(Take(']')); }
                    return list;
                }
                if (text[pos] == '"') return Quoted();
                if (Literal("true")) return true;
                if (Literal("false")) return false;
                if (Literal("null")) return null;
                var token = Numeric.Match(text, pos); Require(token.Success); pos += token.Length;
                int integer;
                var digits = token.Value;
                if (int.TryParse(digits, NumberStyles.AllowLeadingSign, Inv, out integer)) return integer;
                var number = double.Parse(digits, NumberStyles.Float, Inv);
                Require(!double.IsInfinity(number)); return number;
            }
            private bool Literal(string s)
            {
                if (string.CompareOrdinal(text, pos, s, 0, s.Length) != 0) return false;
                pos += s.Length; return true;
            }
            private string Quoted()
            {
                Require(Take('"'));
                var start = pos;
                StringBuilder result = null;
                while (pos < text.Length)
                {
                    char c = text[pos++]; Require(c >= ' ');
                    if (c == '"')
                    {
                        var value = result == null ? text.Substring(start, pos - start - 1) : result.ToString();
                        Utf8.GetByteCount(value);
                        return value;
                    }
                    if (c == '\\')
                    {
                        if (result == null) result = new StringBuilder().Append(text, start, pos - start - 1);
                        c = text[pos++];
                        if (c == 'u') { c = (char)int.Parse(text.Substring(pos, 4), NumberStyles.AllowHexSpecifier, Inv); pos += 4; }
                        else { int index = "\"\\/bfnrt".IndexOf(c); Require(index >= 0); c = "\"\\/\b\f\n\r\t"[index]; }
                    }
                    result?.Append(c);
                }
                throw new FormatException();
            }
        }
    }
}
