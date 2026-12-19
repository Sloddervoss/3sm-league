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
        B("OnPitRoad", mode == "pit"); B("PlayerCarInPitStall", false);
        channels.Add(("SessionTime", 5, BitConverter.GetBytes(mode == "clock" ? double.NaN : ms / 1000d)));
        if (mode != "flags") channels.Add(("SessionFlags", 3, BitConverter.GetBytes(mode == "yellow" ? 0x4004 : mode == "wave" ? 0x8004 : mode == "start" ? 0x20000000 : mode == "red" ? 0x10 : 4)));
        var distance = (ms % lapMs) / (float)lapMs;
        F("LapDistPct", distance); F("Throttle", mode == "pedal" ? float.NaN : ms % lapMs < 1000 ? 0 : 1); F("Brake", 0);
        if (mode != "dry") F("FuelLevel", 60 - ms * (3f / lapMs) + (mode == "fill" ? 10 : 0));
        I("PlayerCarIdx", 0);
        if (mode != "field")
        {
            var locations = Enumerable.Repeat(-1, 64).ToArray(); locations[0] = 3;
            var positions = Enumerable.Repeat(-1f, 64).ToArray(); positions[0] = distance;
            if (mode == "traffic") { locations[1] = 3; positions[1] = (distance + .001f) % 1; }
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
            if (c.name == "FuelLevel") bytes[header + 112] = (byte)(mode == "unit" ? 'W' : 'l');
            c.bytes.CopyTo(bytes, data + offset); offset += c.bytes.Length; header += 144;
        }
        return IrSdkImage.Parse(bytes, bytes.Length);
    }

    private static List<LapAggregate> Ride(string scenario, string type = "Race")
    {
        var rows = new List<LapAggregate>();
        var box = LegacyFixture.Open(Path.Combine(Path.GetTempPath(), Guid.NewGuid().ToString("N"), "outbox.json"));
        var pipeline = new MeasurementPipeline(box, new MeasurementIdFactory(),
            new SamplerOptions { ObservationCaptureEnabled = true }, lap => { rows.Add(lap); return true; });
        var start = new DateTime(2026, 12, 1, 0, 0, 0, DateTimeKind.Utc);
        for (int ms = 9507; ms <= 40200; ms += ms < 20000 ? 20 : ms < 30000 ? 73 : 111)
        {
            bool pulse = ms == 12527; // between two accepted legacy ticks
            if (scenario == "gap" && ms > 12500 && ms < 12900) continue;
            var mode = pulse || scenario == "dry" ? scenario : "";
            if (scenario == "edge-missing" && ms == 20007) mode = "dry";
            int lap = 1 + ms / 10000;
            if (scenario == "late" && ms >= 20000 && ms < 20100) lap--;
            if (scenario == "stop" && ms >= 19000 && ms < 21500) mode = "pit";
            var sdk = Image(ms, lap, scenario == "stop" && ms >= 20200 ? "fill" : mode);
            var s = new TelemetrySample {
                ObservedAtUtc = start.AddMilliseconds(ms), SdkTick = sdk.TickCount, SessionTimeSeconds = ms / 1000d,
                LapNumber = lap, CurrentDriverId = mode == "swap" || scenario == "stop" && ms >= 20200 ? "B" : "A",
                CurrentDriverName = "Driver", ObservationSchemaVersion = scenario == "v1" ? 1 : 2,
                ObservationPairingBinding = Binding, LineV1Enabled = scenario != "off" && mode != "revoked",
                ObservationLapContext = new ObservationLapContext("car", 4, "Track", "GP", scenario == "sdk-uid" ? (int?)null : 42, 3),
                ObservedSessionId = mode == "identity" ? null : "sim-sub11-s3", OnPitRoad = mode == "pit", InPitStall = false,
                FuelLitres = mode == "dry" ? (double?)null : 60 - ms * .0003 + (scenario == "stop" && ms >= 20200 ? 10 : 0),
                AirTempC = 20, TrackTempC = 30, LatAccelG = 1, LongAccelG = 0
            };
            IrSdkImage.PopulateResetEvidence(s, sdk);
            IrSdkImage.PopulateLineEvidence(s, sdk, mode == "transition" ? "Practice" : type, mode != "ambiguous",
                lap - 1, mode == "index" ? 1 : 0, mode == "raw-yellow" ? 0x104u : 4u, mode == "electric");
            if (mode == "stale") s.SessionTimeSeconds += 1;
            if (mode == "null-stall") s.InPitStall = null;
            if (mode == "duplicate-pit") { s.SdkTick -= 20; s.OnPitRoad = true; }
            if (mode == "driver-gap") s.CurrentDriverId = null;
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
            "duplicate-pit", "driver-gap", "reset", "rollback", "source-null", "weak" })
            Test(Second(mode) == null, "veto: " + mode);
        Test(Ride("late").Where(x => Line(x) != null).Select(x => x.LapNumber).SequenceEqual(new[] { 4 }), "late counter breaks both sides");
        var partial = Ride("edge-missing").Select(Line).Where(x => x != null).ToList();
        Test(partial.Count == 3 && partial[0].EndMs == partial[1].StartMs && partial.Take(2).All(x => x.StartMl == null && x.EndMl == null)
            && partial[2].StartMl == 51000, "missing bracket fuel: no borrowing on either side");
        Test(Second("sdk-uid")?.EndMs == 20000, "SDK session uid, not transport");
        Test(Ride("", "Qualify").All(x => Line(x) == null), "unsupported session type");
        foreach (var mode in new[] { "yellow", "wave", "raw-yellow" }) Test(Second(mode)?.Regime == "caution", mode);
        foreach (var mode in new[] { "unit", "electric" })
        {
            var timeOnly = Second(mode);
            Test(timeOnly?.StartMs == 10000 && timeOnly.StartMl == null && timeOnly.EndMl == null, mode);
        }
        Test(Second("traffic")?.Regime == "traffic" && Second("field")?.Regime == "unknown", "traffic and missing field");
        Test(Second("")?.CoastMs > 900 && Second("")?.CoastMs < 1050 && Second("pedal")?.CoastMs == null && Second("pedal")?.StartMl == 57000, "pedals independent");
        var dry = Ride("dry").Single(x => x.LapNumber == 2);
        Test(!dry.Complete && Line(dry)?.EndMs == 20000 && Line(dry).StartMl == null && Line(dry).EndMl == null, "no fuel still timed, old coverage unchanged");
        var stop = Ride("stop");
        Test(stop.Where(x => Line(x) != null).Select(x => x.LapNumber).SequenceEqual(new[]{4}) && Line(stop.Last()).StartMl == 61000, "stop and change, fresh anchors only");
        return n;
    }
}
