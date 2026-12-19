using System;
using System.Globalization;
using System.Runtime.Serialization;
using System.Text.RegularExpressions;
using Map = System.Collections.Generic.Dictionary<string, object>;
using Wire = ThreeSM.EnduranceConnector.PitVisitDeliveryWire;

namespace ThreeSM.EnduranceConnector
{
    // Only the two typed payloads can enter the facts journal. The F2 body is
    // validated, projected and discarded, never nested in a fact or rewritten.
    internal static class PitFactWire
    {
        [DataContract]
        internal abstract class Payload { }

        private static decimal Round(double value, int places = 3) =>
            decimal.Round((decimal)value, places, MidpointRounding.AwayFromZero);
        private static decimal? Optional(double? value) => value.HasValue ? (decimal?)Round(value.Value) : null;
        private static Point Original(PitGatePoint p)
        {
            Require(p.Utc.Kind == DateTimeKind.Utc);
            return new Point(p.Utc.ToString(PitVisitTick.Stamp, CultureInfo.InvariantCulture), Round(p.Seconds, 9), Round(p.Pct, 9));
        }

        internal static Payload FromSupplement(PitVisitSupplement sample, DateTime since, double simSince, string connector)
        {
            var body = MeasurementJson.Deserialize<PitVisitBody>(sample.ParentJson);
            if (body.visitUid != sample.VisitUid || body.connectorVersion != connector || since.Kind != DateTimeKind.Utc
                || since >= Wire.Stamp(body.entry.capturedAt) || !(simSince >= 0 && simSince < body.entry.sessionTimeSeconds)) return null;
            var result = sample.Result;
            if (result == null) return new Stop(Round(sample.WaitingSeconds), Round(sample.StallStandingSeconds),
                Round(sample.UnknownStandingSeconds), Optional(sample.FuelBeforeLitres), Optional(sample.FuelAfterLitres));
            Require(result.GateVersion == "trace-grid-1" && result.Provisional
                && since <= result.A.Lo.Utc && simSince <= result.A.Lo.Seconds);
            return new Gate(Round(result.APct), Round(result.BPct),
                new Bracket(Original(result.A.Lo), Original(result.A.Hi)),
                new Bracket(Original(result.B.Lo), Original(result.B.Hi)),
                Round(result.PitSegmentSeconds), Optional(result.NormalSegmentSeconds), result.ReferenceCount);
        }

        [DataContract]
        internal sealed class Stop : Payload
        {
            [DataMember] internal decimal waitingSeconds, stallStandingSeconds, unknownStandingSeconds;
            [DataMember] internal decimal? fuelBeforeLitres, fuelAfterLitres;
            internal Stop(decimal waiting, decimal stall, decimal unknown, decimal? before, decimal? after)
            {
                waitingSeconds = waiting; stallStandingSeconds = stall; unknownStandingSeconds = unknown;
                fuelBeforeLitres = before; fuelAfterLitres = after;
            }
        }

        [DataContract]
        internal sealed class Point
        {
            [DataMember] internal string capturedAt;
            [DataMember] internal decimal sessionTimeSeconds, lapDistancePct;
            internal Point(string utc, decimal seconds, decimal pct)
            { capturedAt = utc; sessionTimeSeconds = seconds; lapDistancePct = pct; }
        }

        [DataContract]
        internal sealed class Bracket
        {
            [DataMember] internal Point lo, hi;
            internal Bracket(Point low, Point high) { lo = low; hi = high; }
        }

        [DataContract]
        internal sealed class Gate : Payload
        {
            [DataMember] internal string gateVersion = "trace-grid-1", direction = "forward", quality = "provisional";
            [DataMember] internal decimal aPct, bPct, pitSegmentSeconds;
            [DataMember] internal Bracket a, b;
            [DataMember] internal decimal? normalSegmentSeconds;
            [DataMember] internal int referenceCount;
            internal Gate(decimal start, decimal end, Bracket first, Bracket last, decimal pit, decimal? normal, int count)
            {
                aPct = start; bPct = end; a = first; b = last;
                pitSegmentSeconds = pit; normalSegmentSeconds = normal; referenceCount = count;
            }
        }

        [DataContract]
        private sealed class Body<T> where T : Payload
        {
            [DataMember] internal string visitUid, kind, connectorVersion, policyUpdatedAt, transportSessionId,
                observedSessionId, segmentId, entryAt, exitAt;
            [DataMember] internal int revision, policyVersion;
            [DataMember] internal T facts;
        }

        // Called only after the F2 strict reader has validated the entire response
        // (including duplicate names), identity, policy and the sibling grant.
        internal static bool Granted(string json, string epoch)
        {
            var obs = (Map)MeasurementJson.DeserializeDictionary(json)["observation"];
            var grant = (Map)obs["pitFactsV1"];
            return grant.Count == 1 && Equals(grant["policyUpdatedAt"], epoch);
        }

        // Flat five-member object, order independent. Check the revision token
        // literally: e.g. 1.00000000000000001 would otherwise round to one.
        private const string Space = @"[ \r\n\t]*";
        private const string Pair = "\"[a-zA-Z]+\"" + Space + ":" + Space + "(?:true|1|\"[a-z0-9-]+\")";
        private static readonly Regex Receipt = new Regex(@"\A" + Space + @"\{" + Space + Pair + "(?:" + Space + "," + Space + Pair + @"){4}" + Space + @"\}" + Space + @"\z");
        internal static bool Ack(string json, string key)
        {
            if (!Receipt.IsMatch(json)) return false;
            var ack = MeasurementJson.DeserializeDictionary(json);
            return ack.Count == 5 && Equals(ack["stored"], true) && Equals(ack["revision"], 1d)
                && ack["visitUid"] is string && ack["kind"] is string && key == (string)ack["visitUid"] + "/" + (string)ack["kind"]
                && (Equals(ack["result"], "inserted") || Equals(ack["result"], "duplicate"));
        }

        private static void Require(bool valid) { if (!valid) throw new FormatException(); }
        private static void Number(decimal value, decimal maximum, int places = 3)
        {
            Require(value >= 0 && value <= maximum && ((decimal.GetBits(value)[3] >> 16) & 255) <= places);
        }
        private static decimal Forward(decimal start, decimal end) { return end >= start ? end - start : 1 + end - start; }
        private static DateTime Check(Point p)
        {
            Number(p.sessionTimeSeconds, 2147483, 9); Number(p.lapDistancePct, 1, 9);
            Require(p.lapDistancePct < 1);
            return Wire.Stamp(p.capturedAt);
        }
        private static decimal Crossing(Bracket pair, decimal pct, out decimal utcTicks)
        {
            Require(pct >= 0 && pct < 1 && pct * 200 % 1 == 0);
            var lo = Check(pair.lo); var hi = Check(pair.hi);
            decimal dt = pair.hi.sessionTimeSeconds - pair.lo.sessionTimeSeconds;
            decimal distance = Forward(pair.lo.lapDistancePct, pair.hi.lapDistancePct);
            decimal offset = Forward(pair.lo.lapDistancePct, pct);
            Require(hi > lo && (hi - lo).Ticks <= TimeSpan.TicksPerSecond && dt > 0 && dt <= .25m
                && distance > 0 && distance <= .02m && offset > 0 && offset <= distance);
            utcTicks = lo.Ticks + (hi.Ticks - lo.Ticks) * offset / distance;
            return pair.lo.sessionTimeSeconds + dt * offset / distance;
        }

        internal static Wire.Visit Encode(string parent, Payload payload, string scope, string secret, DateTime now)
        {
            Map obj;
            var v = Wire.Parse(parent, scope, secret, out obj);
            if (payload is Stop) return Project(v, obj, (Stop)payload, secret, now);
            return Project(v, obj, (Gate)payload, secret, now);
        }
        private static Wire.Visit Project<T>(Wire.Visit v, Map obj, T data, string secret, DateTime now) where T : Payload
        {
            var body = new Body<T> {
                visitUid = v.Uid, revision = 1, kind = data is Stop ? "stop" : "gate", facts = data,
                connectorVersion = (string)obj["connectorVersion"], policyVersion = v.Version, policyUpdatedAt = v.Epoch,
                transportSessionId = (string)obj["transportSessionId"], observedSessionId = (string)obj["observedSessionId"],
                segmentId = (string)obj["segmentId"], entryAt = (string)((Map)obj["entry"])["capturedAt"],
                exitAt = (string)((Map)obj["exit"])["capturedAt"]
            };
            // We know the kind at admission. Still round-trip the frozen bytes
            // through the same strict typed validator used during recovery.
            var json = MeasurementJson.Serialize(body);
            CheckEnvelope(json, secret);
            return Validate<T>(json, v.Scope, now, obj);
        }

        private static void CheckEnvelope(string json, string secret)
        {
            Require(json.Length <= 4096 && Wire.Utf8.GetByteCount(json) <= 4096 && (secret == null || !json.Contains(secret)));
        }

        internal static Wire.Visit Parse(string json, string scope, string secret, DateTime now, Map parent = null)
        {
            CheckEnvelope(json, secret);
            var kind = (string)MeasurementJson.DeserializeDictionary(json)["kind"];
            Require(kind == "stop" || kind == "gate");
            return kind == "stop" ? Validate<Stop>(json, scope, now, parent) : Validate<Gate>(json, scope, now, parent);
        }
        private static Wire.Visit Validate<T>(string json, string scope, DateTime now, Map parent) where T : Payload
        {
            // Recovery accepts only our own exact serializer shape (no coercion,
            // missing/extra members or ambiguous names). Retry the original bytes.
            var body = MeasurementJson.Deserialize<Body<T>>(json);
            Require(MeasurementJson.Serialize(body) == json && body.revision == 1 && (body.policyVersion == 1 || body.policyVersion == 2));
            Require(Regex.IsMatch(body.visitUid, @"\A[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\z"));
            Require(Regex.IsMatch(body.transportSessionId, @"\Asimhub-[0-9a-f]{32}\z") && Regex.IsMatch(body.segmentId, @"\Aseg-[0-9a-f]{12}\z"));
            Require(Regex.IsMatch(body.connectorVersion, @"\A[0-9]{1,5}(\.[0-9]{1,5}){3}\z"));
            var session = Regex.Match(body.observedSessionId, @"\Asim-(?:sub|event|uid)([1-9][0-9]{0,9})-s(0|[1-9][0-9]{0,3})\z");
            Require(session.Success && long.Parse(session.Groups[1].Value, CultureInfo.InvariantCulture) <= int.MaxValue
                && int.Parse(session.Groups[2].Value, CultureInfo.InvariantCulture) <= 1000);
            var epoch = Wire.Stamp(body.policyUpdatedAt); var entry = Wire.Stamp(body.entryAt); var exit = Wire.Stamp(body.exitAt);
            Require(epoch <= entry && entry < exit && exit <= now.AddSeconds(60));
            if (body.facts is Stop s)
            {
                Number(s.waitingSeconds,320); Number(s.stallStandingSeconds,320); Number(s.unknownStandingSeconds,320);
                if (s.fuelBeforeLitres.HasValue) Number(s.fuelBeforeLitres.Value,250);
                if (s.fuelAfterLitres.HasValue) Number(s.fuelAfterLitres.Value,250);
                decimal total = s.waitingSeconds + s.stallStandingSeconds + s.unknownStandingSeconds;
                Require(total <= 180.002m && (parent == null || Math.Abs(total - (decimal)ParentNumber(parent["standingSeconds"])) <= .002m));
            }
            else
            {
                var g = (Gate)(Payload)body.facts;
                Require(g.quality == "provisional" && g.gateVersion == "trace-grid-1" && g.direction == "forward" && g.aPct != g.bPct);
                decimal aTicks, bTicks;
                var a = Crossing(g.a,g.aPct,out aTicks); var b = Crossing(g.b,g.bPct,out bTicks);
                Require(Wire.Stamp(g.a.lo.capturedAt) >= epoch && Wire.Stamp(g.b.hi.capturedAt) <= now.AddSeconds(60)
                    && aTicks < entry.Ticks && bTicks > exit.Ticks && a < b);
                if (parent != null) Require((double)a < ParentNumber(((Map)parent["entry"])["sessionTimeSeconds"])
                    && (double)b > ParentNumber(((Map)parent["exit"])["sessionTimeSeconds"]));
                Number(g.pitSegmentSeconds,600);
                Require(g.pitSegmentSeconds > 0 && Math.Abs(b - a - g.pitSegmentSeconds) <= .003m);
                Require(g.referenceCount >= 0 && g.referenceCount <= 12 && g.normalSegmentSeconds.HasValue == (g.referenceCount >= 3));
                if (g.normalSegmentSeconds.HasValue) { Number(g.normalSegmentSeconds.Value,600); Require(g.normalSegmentSeconds > 0); }
            }
            // Local delivery key only. Never put the suffix in the wire UID.
            return new Wire.Visit { Uid = body.visitUid + "/" + body.kind, Epoch = body.policyUpdatedAt, Version = body.policyVersion,
                Entry = entry, Connector = new Version(body.connectorVersion), Scope = scope, Json = json };
        }

        // The strict visit reader preserves JSON integers as Int32.
        private static double ParentNumber(object value) => value is int ? (int)value : (double)value;
    }
}
