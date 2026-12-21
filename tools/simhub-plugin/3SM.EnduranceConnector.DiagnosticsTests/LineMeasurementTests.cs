using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using ThreeSM.EnduranceConnector;

internal static class LineMeasurementTests
{
    private static readonly ObservationPairingBinding Binding = new ObservationPairingBinding(
        "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", "11111111-2222-4333-8444-555555555555", 7, true);

    // Exercise the same channel mapping as BuildMeasurementSample on synthetic SDK bytes.
    internal static IrSdkImage Image(int ms, int lap, string mode, int lapMs = 10000)
    {
        var channels = new List<(string name, int type, byte[] bytes)>();
        void I(string name, int value) => channels.Add((name, 2, BitConverter.GetBytes(value)));
        void F(string name, float value) => channels.Add((name, 4, BitConverter.GetBytes(value)));
        void B(string name, bool value) => channels.Add((name, 1, BitConverter.GetBytes(value)));
        I("Lap", lap); I("LapCompleted", lap - 1); I("SessionNum", 3); I("SessionUniqueID", 42);
        I("PlayerTrackSurface", mode == "approach" ? 2 : 3); I("SessionState", mode == "parade" ? 3 : 4);
        I("PlayerCarMyIncidentCount", mode == "incident" ? 1 : 0);
        F("PlayerCarTowTime", mode == "tow" ? 1 : 0); B("IsOnTrack", true); B("IsOnTrackCar", true);
        B("OnPitRoad", mode == "pit");
        if (mode != "missing-stall") B("PlayerCarInPitStall", mode == "stall");
        channels.Add(("SessionTime", 5, BitConverter.GetBytes(mode == "clock" ? double.NaN : ms / 1000d)));
        if (mode != "flags") channels.Add(("SessionFlags", mode == "int-flags" ? 2 : 3, BitConverter.GetBytes(
            mode == "yellow" ? 0x4004 : mode == "wave" ? 0x8004 : mode == "start" ? 0x20000000 : mode == "red" ? 0x10 :
            mode == "service" ? 0x10040004 : mode == "no-green" ? 0x10040000 : 4)));
        var distance = (ms % lapMs) / (float)lapMs;
        F("LapDistPct", distance); F("Throttle", mode == "pedal" ? float.NaN : ms % lapMs < 1000 ? 0 : 1); F("Brake", 0);
        if (mode != "dry") F("FuelLevel", 60 - ms * (3f / lapMs) + (mode == "fill" ? 10 : 0));
        I("PlayerCarIdx", 0);
        if (mode != "field")
        {
            int slots = mode == "wide" || mode == "wide-gap" ? 128 : 64;
            var locations = Enumerable.Repeat(-1, slots).ToArray(); locations[0] = 3;
            var positions = Enumerable.Repeat(-1f, slots).ToArray(); positions[0] = distance;
            if (mode == "traffic") { locations[1] = 3; positions[1] = (distance + .001f) % 1; }
            if (mode == "invalid-position") { locations[1] = 3; positions[1] = float.NaN; }
            if (mode == "traffic-short") { locations[1] = 3; positions[1] = distance; }
            if (mode == "pit-approach") { locations[1] = 2; positions[1] = (distance + .001f) % 1; }
            if (mode == "far" || slots == 128) { locations[63] = 3; positions[63] = (distance + .2f) % 1; }
            if (mode == "wide") { locations[127] = 3; positions[127] = (distance + .3f) % 1; }
            channels.Add(("CarIdxTrackSurface", 2, locations.SelectMany(BitConverter.GetBytes).ToArray()));
            channels.Add(("CarIdxLapDistPct", 4, positions.SelectMany(BitConverter.GetBytes).ToArray()));
        }
        int data = 104 + channels.Count * 144, size = channels.Sum(c => c.bytes.Length);
        var bytes = new byte[data + size];
        void Put(int pos, int v) => BitConverter.GetBytes(v).CopyTo(bytes, pos);
        Put(0, 2); Put(4, 1); Put(8, 60); Put(24, channels.Count); Put(28, 104);
        Put(32, 1); Put(36, size); Put(48, ms); Put(52, data);
        int offset = 0, header = 104;
        foreach (var c in channels)
        {
            Put(header, c.type); Put(header + 4, offset); Put(header + 8, c.bytes.Length / IrSdkImage.SizeOf(c.type));
            Encoding.ASCII.GetBytes(c.name).CopyTo(bytes, header + 16);
            if (c.name == "FuelLevel") bytes[header + 112] = (byte)(mode == "unit" ? 'W' : mode == "upper" ? 'L' : 'l');
            c.bytes.CopyTo(bytes, data + offset); offset += c.bytes.Length; header += 144;
        }
        // The last position byte exists in the image but not in the selected slot.
        if (mode == "short" || mode == "traffic-short") Put(36, size - 1);
        if (mode == "rotating" || mode == "truncated")
        {
            // Public shared-memory fixture: tick order 2004 / 2005 / 2003, not SessionTick.
            Array.Resize(ref bytes, data + 3 * size);
            Array.Copy(bytes, data, bytes, data + size, size);
            Put(32, 3); Put(48, 2004); Put(64, 2005); Put(68, mode == "truncated" ? bytes.Length : data + size);
            Put(80, 2003); Put(84, data + 2 * size); Put(data, lap - 1);
        }
        return IrSdkImage.Parse(bytes, bytes.Length);
    }

    private sealed class MutableTelemetry { public int PlayerCarIdx { get; set; } }
    private sealed class MutableSnapshot { public object RawData { get; set; } }

    private sealed class Session
    {
        public string Raw;
        public object DriverInfo { get; set; }
    }

    private const string Ice = "DriverInfo:\n DriverCarIdx: 0\n DriverCarIsElectric: 0\n Drivers:\n";
    private static List<LapAggregate> Ride(string scenario, string type = "Race", int pulseMs = 12527, bool lineEnabled = true,
        bool clockBack = false, bool newSession = false)
    {
        var rows = new List<LapAggregate>();
        var box = LegacyFixture.Open(Path.Combine(Path.GetTempPath(), Guid.NewGuid().ToString("N"), "outbox.json"));
        var pipeline = new MeasurementPipeline(box, new MeasurementIdFactory(),
            new SamplerOptions { ObservationCaptureEnabled = true }, lap => { rows.Add(lap); return true; });
        var start = new DateTime(2026, 12, 1, 0, 0, 0, DateTimeKind.Utc);
        for (int ms = 9507; ms <= 40200; ms += ms < 20000 ? 20 : ms < 30000 ? 73 : 111)
        {
            bool pulse = ms == pulseMs; // between two accepted legacy ticks
            if (scenario == "gap" && ms > 12500 && ms < 12900) continue;
            var mode = pulse || scenario == "dry" ? scenario : "";
            if (scenario == "far" || scenario == "blink" && !pulse) mode = "far";
            if (scenario == "flash" && pulse) mode = "far";
            if (scenario == "wide-gap") mode = pulse ? "wide-gap" : "wide";
            if (scenario == "gone" && ms < 12527) mode = "far";
            if (scenario == "edge-missing" && ms == 20007) mode = "dry";
            int lap = 1 + ms / 10000;
            if (scenario == "late" && ms >= 20000 && ms < 20100) lap--;
            if (scenario == "stop" && ms >= 19000 && ms < 21500) mode = "pit";
            var sdk = Image(ms, lap, scenario == "stop" && ms >= 20200 ? "fill" : mode);
            if (scenario == "lag20") lap = 1 + (ms - 20) / 10000;
            var s = new TelemetrySample {
                ObservedAtUtc = start.AddMilliseconds(ms), SdkTick = sdk.TickCount, SessionTimeSeconds = (scenario == "lag20" ? ms - 20 : ms) / 1000d,
                LapNumber = lap, CurrentDriverId = mode == "swap" || scenario == "stop" && ms >= 20200 ? "B" : "A",
                CurrentDriverName = mode == "name-change" ? "Other" : "Driver", ObservationSchemaVersion = scenario == "v1" ? 1 : 2,
                ObservationPairingBinding = Binding, LineV1Enabled = lineEnabled && scenario != "off" && mode != "revoked",
                ObservationLapContext = new ObservationLapContext("car", 4, "Track", "GP", scenario == "sdk-uid" ? (int?)null : 42, 3),
                ObservedSessionId = mode == "identity" ? null : "sim-sub11-s3", OnPitRoad = mode == "pit", InPitStall = false,
                FuelLitres = mode == "dry" ? (double?)null : 60 - ms * .0003 + (scenario == "stop" && ms >= 20200 ? 10 : 0),
                AirTempC = 20, TrackTempC = 30, LatAccelG = 1, LongAccelG = 0
            };
            if (mode == "aggregate-fill" || scenario == "sustained" && ms >= pulseMs) s.FuelLitres += 10;
            if (clockBack && pulse)
            {
                s.SessionTimeSeconds -= 6; // SDK and wall time still advance
                if (mode == "fill") s.FuelLitres += 10;
            }
            if (newSession && ms >= 12567) s.ObservedSessionId = "sim-sub12-s3";
            IrSdkImage.PopulateResetEvidence(s, sdk);
            if (mode == "duplicate-tow") { s.SdkTick -= (ms - 9507) % 60; s.ResetOrTow = true; }
            var session = new Session {
                DriverInfo = new { DriverCarIdx = mode == "index" ? 1 : 0 },
                Raw = mode == "electric" ? Ice.Replace("Electric: 0", "Electric: 1") : mode == "no-ev" ? null :
                    mode == "wrong-car" ? Ice.Replace("Idx: 0", "Idx: 1") : mode == "duplicate" ? Ice + Ice : Ice
            };
            var telemetry = new { PlayerCarIdx = mode == "player" ? 1 : 0, SessionUniqueID = mode == "uid" ? 43 : 42,
                SessionFlags = mode == "raw-yellow" ? 0x104u : 4u };
            var raw = new RawChannelReader(new { RawData = new { SessionData = session, Telemetry = telemetry } }, null);
            IrSdkImage.PopulateLineEvidence(s, sdk, mode == "transition" ? "Practice" : type, mode != "ambiguous",
                lap - 1, raw, mode == "masked-name" ? "Driver B" : "Driver");
            if (mode == "stale") s.SessionTimeSeconds += 1;
            if (mode == "null-stall") s.InPitStall = null;
            if (mode == "duplicate-pit") { s.SdkTick -= 20; s.OnPitRoad = true; }
            if (mode == "driver-gap") s.CurrentDriverId = null;
            if (mode == "driver-unknown") s.CurrentDriverId = " Unknown ";
            if (mode == "reset") s.ResetOrTow = true;
            if (mode == "rollback") s.SdkTick = 0;
            if (mode == "source-null") s.ResetSourceTime = null;
            if (mode == "weak") s.ObservedSessionId = "sim-sub11";
            pipeline.Observe(s);
        }
        return rows;
    }

    public static int Run(Action<string, bool, string> check)
    {
        int n = 0;
        void Test(bool ok, string detail) => check("LINE" + (++n), ok, detail);
        MeasurementLineV1Dto Line(LapAggregate r) => r.ObservationResult?.Observation?.LineV1;
        MeasurementLineV1Dto Second(string mode) => Ride(mode).Where(x => x.LapNumber == 2).Select(Line).SingleOrDefault();
        bool Clean(LapAggregate row) => row.ObservationResult.Observation.FuelQuality is
            { ResetOrTow: false, DriverChanged: false, DriverId: "A", Refuel: false, PitRoad: false };
        var control = Ride("");
        Test(control.All(Clean) && Line(control[1]) != null, "clean v2 with line");
        var off = Ride("off");
        Test(off.All(r => Clean(r) && Line(r) == null), "clean v2 without line");
        var uncertain = Ride("name-change")[1].ObservationResult.Observation.FuelQuality;
        Test(uncertain.DriverChanged == null && uncertain.DriverId == null, "name alone contradicts but cannot prove a swap");
        var accepted = Ride("sustained")[1].ObservationResult.Observation;
        Test(accepted.FuelQuality.Refuel == true && accepted.Refuel.PositiveSteps == 1, "accepted positive step retained");
        foreach (var mode in new[] { "tow", "swap", "fill", "aggregate-fill", "duplicate-tow" })
        foreach (int at in new[] { 10007, 12527, 19987 })
        {
            var rows = Ride(mode, pulseMs: at, lineEnabled: mode != "aggregate-fill");
            var affected = rows.Single(r => r.LapNumber == 2);
            var obs = affected.ObservationResult.Observation;
            var q = obs.FuelQuality;
            Test(mode == "swap" ? q.DriverChanged == true && q.DriverId == null && q.Refuel == null :
                mode.EndsWith("fill") ? q.Refuel == null && obs.Refuel == null : q.ResetOrTow == true,
                $"fuel hold {mode} at {at}");
            Test(rows.Where(r => r.LapNumber != 2).All(Clean) && rows.Count == control.Count &&
                rows.Zip(control).All(pair => pair.First.LapNumber == pair.Second.LapNumber &&
                    pair.First.ObservationResult.Observation.Interval.Samples == pair.Second.ObservationResult.Observation.Interval.Samples &&
                    pair.First.FuelStartLitres == pair.Second.FuelStartLitres && pair.First.FuelEndLitres == pair.Second.FuelEndLitres &&
                    pair.First.TrackTempCMean == pair.Second.TrackTempCMean), $"only lap 2, same sampling {mode} at {at}");
        }
        foreach (bool line in new[] { true, false })
        foreach (var mode in new[] { "tow", "swap", "fill" })
        {
            // First skipped tick after crossing, mid-lap and last before crossing.
            foreach (int at in new[] { 10007, 12527, 19987 })
            {
                var rows = Ride(mode, pulseMs: at, lineEnabled: line, clockBack: true);
                var obs = rows.Single(r => r.LapNumber == 2).ObservationResult.Observation;
                var q = obs.FuelQuality;
                bool veto = mode == "tow" ? q.ResetOrTow == true : mode == "swap" ?
                    q.DriverChanged == true && q.DriverId == null && q.Refuel == null : q.Refuel == null;
                Test(veto && obs.LineV1 == null && obs.Refuel == null && q.Refuel != true,
                    $"clock skip veto {mode} at {at}, line={line}");
                Test(rows.Count == control.Count && rows.Where(r => r.LapNumber != 2).All(Clean) &&
                    rows.Zip(control).All(p => p.First.LapNumber == p.Second.LapNumber &&
                        p.First.ObservationResult.Observation.Interval.Samples == p.Second.ObservationResult.Observation.Interval.Samples &&
                        p.First.FuelStartLitres == p.Second.FuelStartLitres && p.First.FuelEndLitres == p.Second.FuelEndLitres),
                    $"clock skip isolated {mode} at {at}, line={line}");
            }
            var split = Ride(mode, pulseMs: 12507, lineEnabled: line, clockBack: true).Where(r => r.LapNumber == 2).ToList();
            Test(split.Count == 2 && split[0].InvalidReasons.Contains("session_time_reset") &&
                split[1].ObservationResult.Observation.FuelQuality.ResetOrTow == true,
                $"accepted clock reset splits {mode}, line={line}");
            var changed = Ride(mode, lineEnabled: line, clockBack: true, newSession: true);
            Test(changed.Last(r => r.LapNumber == 2).SegmentId != changed.First().SegmentId &&
                Clean(changed.Last(r => r.LapNumber == 2)) && Clean(changed.Single(r => r.LapNumber == 3)),
                $"new segment clean {mode}, line={line}");
        }
        var telemetry = new MutableTelemetry();
        var snapshot = new { RawData = new { Telemetry = telemetry,
            SessionData = new { DriverInfo = new { DriverCarIdx = 0, DriverCarIsElectric = false } } } };
        var lineReader = new RawChannelReader(snapshot, null);
        var sample = new TelemetrySample { LineV1Enabled = true, CurrentDriverName = "A", SdkTick = 100,
            LapNumber = 1, ObservationLapContext = new ObservationLapContext("car", 4, "Track", "GP", 42, 3) };
        var wide = Image(100, 1, "wide");
        IrSdkImage.PopulateResetEvidence(sample, wide);
        void ReadLine() => IrSdkImage.PopulateLineEvidence(sample, wide, "Race", true, 0, lineReader, "A");
        ReadLine();
        Test(sample.Line?.Traffic == false && sample.Line.FieldHigh == (1UL << 63) && sample.Line.Fuel > 0,
            "last wide slot and driver fuel survive typed reads");
        telemetry.PlayerCarIdx = 1;
        ReadLine();
        Test(sample.Line == null, "same reader rechecks changing player against SDK");
        telemetry.PlayerCarIdx = 0;
        for (int i = 0; i < 100; ++i) ReadLine();
        long lineStart = GC.GetAllocatedBytesForCurrentThread();
        for (int i = 0; i < 1000; ++i) ReadLine();
        long perRead = (GC.GetAllocatedBytesForCurrentThread() - lineStart) / 1000;
        Test(sample.Line?.Traffic == false && perRead < 512, "warm typed line read incl signals: " + perRead + " B");
        foreach (var mode in new[] { "short", "traffic-short", "invalid-position" })
        {
            IrSdkImage.PopulateLineEvidence(sample, Image(100, 1, mode), "Race", true, 0, lineReader, "A");
            Test(sample.Line != null && sample.Line.Traffic == (mode == "traffic-short" ? (bool?)true : null)
                && (sample.Line.FieldLow & (1UL << (mode == "invalid-position" ? 1 : 63))) != 0,
                "incomplete field does not imply free running or hide known traffic: " + mode);
        }
        var changing = new MutableSnapshot { RawData = snapshot.RawData };
        var live = new RawChannelReader(changing, null);
        Test(live.StopNumber("PlayerCarIdx") == 0 && live.PlayerElectric(0) == false, "initial typed roots");
        changing.RawData = new { Telemetry = new { PlayerCarIdx = 2 }, SessionData = new { DriverInfo = new { DriverCarIsElectric = true } } };
        Test(live.StopNumber("PlayerCarIdx") == 2 && live.PlayerElectric(2) == true, "replace intermediate types on the same reader");
        changing.RawData = new Dictionary<string, object> { ["Telemetry"] = new { PlayerCarIdx = 3 } };
        Test(live.StopNumber("PlayerCarIdx") == 3 && live.PlayerElectric(3) == null, "dictionary and missing roots after typed roots");

        var chain = new LineMeasurement();
        sample.ObservationSchemaVersion = 2;
        sample.ObservationPairingBinding = Binding;
        sample.CurrentDriverId = "A";
        sample.ObservedSessionId = "sim-sub11-s3";
        sample.SegmentId = "seg-000000000001";
        sample.OnPitRoad = sample.InPitStall = false;
        var origin = new DateTime(2026, 1, 1, 0, 0, 0, DateTimeKind.Utc);
        void Step(int i)
        {
            sample.SdkTick = i;
            sample.ResetSourceTime = sample.SessionTimeSeconds = i / 10d;
            sample.ObservedAtUtc = origin.AddMilliseconds(100 * i);
            sample.LapNumber = 1 + i / 100;
            sample.ResetSourceLap = sample.LapNumber;
            sample.Line.Distance = i % 100 / 100d;
            chain.Observe(sample);
        }
        ReadLine();
        for (int i = 0; i < 110; i++) Step(i);
        var startChain = GC.GetAllocatedBytesForCurrentThread();
        for (int i = 110; i < 200; i++) Step(i);
        var chainBytes = GC.GetAllocatedBytesForCurrentThread() - startChain;
        Step(200);
        var result = chain.Take(2);
        Test(result?.StartMs == 10000 && result.EndMs == 20000, "snapshot isolates reused sample and mutable signals");
        Test(chainBytes == 0, "steady line integration without per-tick snapshots on heap: " + chainBytes + " B");
        var latest = Image(20000, 3, "rotating");
        Test(latest?.TickCount == 2005 && latest.ReadScalar("Lap", IrSdkImage.TypeInt) == 3
            && latest.ReadScalar("SessionTime", IrSdkImage.TypeDouble) == 20, "latest SDK tick and values from same slot");
        Test(Image(20000, 3, "truncated") == null, "invalid newest slot cannot fall back to stale slot zero");
        var data = new Session { Raw = Ice + new string(' ', 100000), DriverInfo = new { DriverCarIdx = 0 } };
        var source = new { RawData = new { SessionData = data } };
        var reader = new RawChannelReader(source, null);
        Test(reader.StopFlag("DriverCarIsElectric", true) == null && reader.PlayerElectric(0) == false
            && reader.PlayerElectric(1) == null, "typed EV missing; exact raw player only");
        long startBytes = GC.GetAllocatedBytesForCurrentThread();
        for (int i = 0; i < 50; i++) new RawChannelReader(source, null).PlayerElectric(0);
        Test(GC.GetAllocatedBytesForCurrentThread() - startBytes < 1000000, "no per-callback YAML rescan on unchanged source");
        data.Raw = Ice.Replace("Electric: 0", "Electric: 1");
        Test(reader.PlayerElectric(0) == true, "replace raw on same session object");
        data.Raw = null;
        Test(reader.PlayerElectric(0) == null, "lost raw never borrows previous value");
        Test(Second("upper")?.StartMl == 57000, "SDK litres also accept uppercase L");
        foreach (var type in new[] { "Race", "Practice", "Offline Testing" })
        {
            var rows = Ride("", type);
            var facts = rows.Select(Line).Where(x => x != null).ToList();
            Test(rows.Count == 4 && Line(rows[0]) == null && facts.Count == 3 && facts.All(x => x.SessionType == type
                && x.EndMs - x.StartMs == 10000 && x.StartMl - x.EndMl == 3000 && x.Regime == "free"), type + " complete passages");
            Test(facts.Count == 3 && facts[0].StartMs == 10000 && facts[0].StartMl == 57000 && facts[2].EndMs == 40000
                && facts[2].EndMl == 48000 && facts[0].StartGapMs == 20 && facts[2].EndGapMs == 111
                && facts.Zip(facts.Skip(1), (a,b) => a.EndMs == b.StartMs && a.EndMl == b.StartMl && a.EndGapMs == b.StartGapMs).All(x => x), type + " exact shared boundary");
        }
        foreach (var mode in new[] { "gap", "swap", "pit", "fill", "approach", "incident", "tow", "clock", "flags", "parade",
            "identity", "late", "revoked", "transition", "off", "v1", "ambiguous", "index", "stale", "red", "start", "null-stall",
            "duplicate-pit", "driver-gap", "reset", "rollback", "source-null", "weak", "player", "uid", "int-flags", "driver-unknown" })
            Test(Second(mode) == null, "veto: " + mode);
        Test(Ride("late").Where(x => Line(x) != null).Select(x => x.LapNumber).SequenceEqual(new[] { 4 }), "late counter breaks both sides");
        var partial = Ride("edge-missing").Select(Line).Where(x => x != null).ToList();
        Test(partial.Count == 3 && partial[0].EndMs == partial[1].StartMs && partial.Take(2).All(x => x.StartMl == null && x.EndMl == null)
            && partial[2].StartMl == 51000, "missing bracket fuel: no borrowing on either side");
        Test(Second("sdk-uid")?.EndMs == 20000, "SDK session uid, not transport");
        Test(Ride("", "Qualify").All(x => Line(x) == null), "unsupported session type");
        foreach (var mode in new[] { "yellow", "wave", "raw-yellow" }) Test(Second(mode)?.Regime == "caution", mode);
        Test(Second("service")?.Regime == "free" && Second("no-green")?.Regime == "unknown", "hidden start lights and service permission are not green");
        foreach (var mode in new[] { "unit", "electric", "wrong-car", "no-ev", "duplicate" })
        {
            var timeOnly = Second(mode);
            Test(timeOnly?.StartMs == 10000 && timeOnly.StartMl == null && timeOnly.EndMl == null, mode);
        }
        Test(Second("traffic")?.Regime == "traffic" && Second("field")?.Regime == "unknown", "traffic and missing field");
        Test(Second("pit-approach")?.Regime == "traffic", "approach is still potential proximity");
        Test(Second("far")?.Regime == "free", "continuously covered distant car");
        Test(Second("blink")?.Regime == "unknown", "missing for one raw tick");
        Test(Second("flash")?.Regime == "unknown", "visible for only one raw tick");
        Test(Second("wide-gap")?.Regime == "unknown", "slot 127 missing with slot 63 still present");
        Test(Ride("gone").Select(Line).Where(x => x != null).Select(x => x.Regime)
            .SequenceEqual(new[] { "unknown", "unknown", "unknown" }), "passing the line does not erase field gaps");
        Test(Second("stall") == null, "direct stall overrides false SimHub");
        Test(Second("masked-name") == null, "stale snapshot and stable ID cannot hide changed player name");
        Test(Second("missing-stall") == null, "unknown direct stall");
        Test(Second("lag20") == null, "no guessed anchor on counter disagreement");
        Test(Second("")?.CoastMs > 900 && Second("")?.CoastMs < 1050 && Second("pedal")?.CoastMs == null && Second("pedal")?.StartMl == 57000, "pedals independent");
        var dry = Ride("dry").Single(x => x.LapNumber == 2);
        Test(!dry.Complete && Line(dry)?.EndMs == 20000 && Line(dry).StartMl == null && Line(dry).EndMl == null, "no fuel still timed, old coverage unchanged");
        var stop = Ride("stop");
        Test(stop.Where(x => Line(x) != null).Select(x => x.LapNumber).SequenceEqual(new[]{4}) && Line(stop.Last()).StartMl == 61000, "stop and change, fresh anchors only");
        return n;
    }
}
