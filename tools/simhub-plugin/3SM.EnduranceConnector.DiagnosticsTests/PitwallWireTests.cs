using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json;
using ThreeSM.EnduranceConnector;

internal static class PitwallWireTests
{
    private static RawChannelReader Channels(object value, object old = null, object phase = null)
    {
        return new RawChannelReader(new { RawData = new { Telemetry = new { SessionState = value } } },
            key => key == "DataCorePlugin.GameRawData.SessionData.SessionState" ? old
                : key == "DataCorePlugin.GameRawData.GamePhase" ? phase : null);
    }

    private static TelemetryEnvelopeV3 Frame(int state)
    {
        var frame = V3PayloadFixtureTests.BuildMinimalFrame();
        frame.Session.SessionState = Channels(state).ReadSessionPhase();
        frame.Session.PrimaryFlag = null;
        frame.Session.SessionType = "Race";
        frame.Session.ObservedSessionId = "sim-sub20-s1";
        frame.Track.OnPitRoad = false;
        return frame;
    }

    private static TelemetryEnvelopeV3 StopFrame()
    {
        var f = Frame(4);
        f.Capabilities = V3Capabilities.From(ConnectorCapabilities.Implemented());
        f.Session.SessionTimeRemainingSeconds = null;
        f.Session.SessionLapsRemaining = 60;
        f.Session.Flags = new[] { "green" };
        f.Fuel.FuelCapacityLitres = 100;
        f.Fuel.FuelLitres = 30;
        f.Fuel.FuelPct = 0.3;
        f.Fuel.FuelPerLapLitres = 3;
        f.Track.LapDistancePct = 0.4;
        f.Timing.CompletedLaps = 10;
        return f;
    }

    private sealed class SdkSession
    {
        public string Raw;
        public object DriverInfo { get; set; }
    }

    private static RawChannelReader Raw(TelemetryEnvelopeV3 f, int player = 2, object electric = null,
        object fraction = null, object stall = null, bool active = false, double box = 0.05,
        object fuel = null, object position = null, string yaml = null, int slot = 2)
    {
        var driver = new { DriverCarIdx = slot, DriverCarIsElectric = electric ?? 0, DriverCarFuelMaxLtr = 100,
            DriverCarMaxFuelPct = fraction ?? 0.5, DriverPitTrkPct = box,
            Drivers = new[] { new { CarIdx = 1, CarClassMaxFuelPct = "1.000 %" },
                new { CarIdx = slot, CarClassMaxFuelPct = "0.500 %" } } };
        var raw = new { SessionNum = 1, SessionState = 4, PlayerCarIdx = player, PitSvFuel = 97,
            FuelLevel = fuel ?? f.Fuel.FuelLitres, FuelLevelPct = 0.3, PitsOpen = true, PlayerCarTowTime = 0,
            IsOnTrack = true, IsOnTrackCar = true, OnPitRoad = f.Track.OnPitRoad, PitstopActive = active,
            PlayerCarInPitStall = stall ?? false, LapDistPct = position ?? f.Track.LapDistancePct,
            LapCompleted = f.Timing.CompletedLaps, SessionTime = f.Session.SessionTimeSeconds };
        if (yaml != null)
        {
            var session = new SdkSession { Raw = yaml, DriverInfo = new { driver.DriverCarIdx,
                driver.DriverCarFuelMaxLtr, driver.DriverCarMaxFuelPct, driver.DriverPitTrkPct, driver.Drivers } };
            return new RawChannelReader(new { RawData = new { Telemetry = raw, SessionData = session } }, null);
        }
        return new RawChannelReader(new { RawData = new { Telemetry = raw, SessionData = new { DriverInfo = driver } } }, null);
    }

    private static TelemetryEnvelopeV3 Visit(PitwallWire wire, bool confirm = true, bool reject = false, int skipAt = -1, bool between = false)
    {
        var f = StopFrame();
        var learner = new PitVisitLearner();
        // Forward around start/finish; actual learner, no direct geometry injection.
        for (int i = 0; i <= 16; ++i)
        {
            if (i == skipAt) f.Sequence++;
            var p = (94 + i) % 100 / 100d;
            var lane = i > 0 && i < 16;
            f.Sequence++;
            f.Session.SessionTimeSeconds = 700 + i;
            f.Track.LapDistancePct = p;
            f.Timing.CompletedLaps = i >= 6 ? 9 : 8;
            f.Track.OnPitRoad = lane;
            var delay = between ? (i == 1 ? .3 : i == 16 ? .7 : 0) : 0;
            var visit = learner.ObserveRace("Race", "same", "track", 700 + i - delay, p, 60, lane);
            if (visit != null && reject) visit.Jumped = true;
            wire.Observe(f, Raw(f, stall: confirm && i == 11), visit);
        }
        // Continue through the line without teleporting from exit to the decision.
        for (int i = 1; i <= 130; ++i)
        {
            f.Sequence++;
            f.Timing.CompletedLaps = i >= 90 ? 10 : 9;
            f.Session.SessionTimeSeconds = 716 + i;
            f.Track.LapDistancePct = (10 + i) % 100 / 100d;
            f.StopEvidence = wire.Observe(f, Raw(f), null);
        }
        return f;
    }

    private static string Wire(TelemetryEnvelopeV3 f)
    {
        var core = V3PayloadFixtureTests.Serialize(f);
        return PitwallWire.AppendWithinBudget(core, f.StopEvidence, 24000);
    }

    private static void StopTests(Action<string, bool> check)
    {
        var wire = new PitwallWire();
        var f = StopFrame();
        foreach (Action<TelemetryEnvelopeV3> mutate in new Action<TelemetryEnvelopeV3>[] {
            x => x.Session.IsInCar=false, x => x.Session.PitLaneOpen=false,
            x => x.Session.SessionState="cool_down", x => x.Session.SessionType="Practice" }) {
            var invalid = StopFrame(); mutate(invalid);
            check("not an active race reading", wire.Observe(invalid, Raw(invalid), null) == null);
        }
        const string ice = "DriverInfo:\n DriverCarIdx: 2\n DriverCarIsElectric: 0\n Drivers:\n";
        check("SDK raw field ICE", wire.Observe(f, Raw(f, yaml: ice), null) != null);
        foreach (var bad in new[] { ice.Replace(": 0", ": 1"), ice.Replace(": 2", ": 4"), ice + ice,
            ice.Replace("Drivers:", "DriverCarIsElectric: 0"), ice.Replace("DriverInfo:", "WeekendInfo:"),
            ice.Replace("DriverCarIsElectric", "Drivers:\n  DriverCarIsElectric"), ice.Replace(": 0", ": 0.1"), "" })
            check("no ambiguous SDK fallback", wire.Observe(f, Raw(f, yaml: bad), null) == null);
        foreach (int i in new[] { 64, 127, 128 })
            check("SDK car index " + i, (wire.Observe(f, Raw(f, player: i, slot: i), null)?.ClassMaxFuelPct == 0.5) == (i < 128));
        check("boolean ICE", wire.Observe(f, Raw(f, electric: false), null) != null);
        check("boolean EV", wire.Observe(f, Raw(f, electric: true), null) == null);
        check("invalid EV flag", wire.Observe(f, Raw(f, electric: 2), null) == null);
        f.Fuel.FuelLitres = RawChannelReader.CaptureNumber(30.1f);
        f.Track.LapDistancePct = RawChannelReader.CaptureNumber(0.4f);
        check("SDK float fuel", wire.Observe(f, Raw(f, fuel: 30.1f), null)?.FuelLitres == (double)30.1f);
        check("SDK float position", wire.Observe(f, Raw(f, position: 0.4f), null)?.LapDistancePct == (double)0.4f);
        check("not rounded to decimal", wire.Observe(f, Raw(f, position: 0.4), null) == null);
        const float sdk = 24.732789993286133f;
        var props = new RawChannelReader(new { RawData = new { Telemetry = new { FuelLevel = 12, PitsOpen = false } } },
            key => key == RawChannelReader.TelemetryPropertyPrefix + "FuelLevel" ? (object)sdk :
                key == RawChannelReader.TelemetryPropertyPrefix + "PitsOpen" ? (object)true : null);
        check("unrounded Single", RawChannelReader.CaptureNumber(sdk) == (double)sdk);
        check("property first", props.MatchesStopReading("FuelLevel", sdk) && props.StopFlag("PitsOpen") == true);
        check("not reflection", !props.MatchesStopReading("FuelLevel", 12));
        check("unrounded capacity", RawChannelReader.CaptureNumber(44.987) == 44.987);
        foreach (object bad in new object[] { null, true, -1, double.NaN, double.PositiveInfinity })
            check("invalid numeric reading", RawChannelReader.CaptureNumber(bad) == null);
        check("different float", wire.Observe(f, Raw(f, fuel: 30.10001f), null) == null);
        check("different double", wire.Observe(f, Raw(f, position: 0.400000001), null) == null);
        f = StopFrame();
        foreach (var skip in new[] { 1, 7, 11, 14, 16 }) {
            var broken = Visit(new PitwallWire(), skipAt: skip).StopEvidence;
            check("interrupted visit " + skip, broken != null && broken.EntryPct == null);
        }
        var prior = Visit(wire);
        foreach (Action<TelemetryEnvelopeV3> interrupt in new Action<TelemetryEnvelopeV3>[] {
            x => x.Session.SessionTimeSeconds += 3, x => x.Track.LapDistancePct = 0.8,
            x => x.Sequence++, x => x.Timing.CompletedLaps++, x => x.Track.LapDistancePct = 0.35 }) {
            var after = Visit(wire);
            check("learned before break", after.StopEvidence?.EntryPct == 0.95);
            after.Sequence++; after.Session.SessionTimeSeconds++;
            interrupt(after);
            var reading = wire.Observe(after, Raw(after), null);
            check("break invalidates geometry only", reading != null && reading.EntryPct == null && reading.ClassMaxFuelPct == 0.5);
            after.Sequence++; after.Session.SessionTimeSeconds++;
            var next = wire.Observe(after, Raw(after), null);
            check("no resurrection", next != null && next.EntryPct == null);
        }
        prior = Visit(wire);
        prior.Sequence++;
        wire.Observe(prior, Raw(prior, player: 3), null);
        prior.Sequence++;
        check("identity gap invalidates prior passage", wire.Observe(prior, Raw(prior), null)?.EntryPct == null);
        var before = wire.Observe(f, Raw(f), null);
        check("raw measurements with no inferred pit entry", before != null && before.EntryPct == null
            && before.ClassMaxFuelPct == 0.5 && before.DriverCarMaxFuelPct == 0.5 && before.DriverPitTrkPct == 0.05);
        check("player mismatch", wire.Observe(f, Raw(f, player: 3), null) == null);
        check("electric", wire.Observe(f, Raw(f, electric: 1), null) == null);
        check("not a percentage", wire.Observe(f, Raw(f, fraction: true), null)?.DriverCarMaxFuelPct == null);
        check("no service in flight", wire.Observe(f, Raw(f, active: true), null) == null);
        check("stall without lane", wire.Observe(f, Raw(f, stall: true), null) == null);
        check("no stall confirmation", Visit(new PitwallWire(), false).StopEvidence?.EntryPct == null);
        check("rejected visit", Visit(new PitwallWire(), true, true).StopEvidence?.EntryPct == null);
        check("edges between sends", Visit(new PitwallWire(), between: true).StopEvidence?.VisitEndSeconds == 715.3);
        f = Visit(wire);
        check("learnt matched passage", f.StopEvidence != null && f.StopEvidence.EntryPct == 0.95
            && f.StopEvidence.ExitPct == 0.1 && f.StopEvidence.StallPct == 0.05);
        var core = MeasurementJson.InjectIntoFrame(V3PayloadFixtureTests.Serialize(f),
            "\"measurementEvents\":[],\"lapSummaries\":[],\"paceCapture\":{\"test\":\"é\"}");
        var final = PitwallWire.AppendWithinBudget(core, f.StopEvidence, 24000);
        check("append last", final != core && final.StartsWith(core.Substring(0,core.Length-1), StringComparison.Ordinal));
        check("byte cap exact", PitwallWire.AppendWithinBudget(core, f.StopEvidence, MeasurementJson.Bytes(final)) == final);
        check("no displacement", PitwallWire.AppendWithinBudget(core, f.StopEvidence, MeasurementJson.Bytes(final)-1) == core);
        check("no duplication", PitwallWire.AppendWithinBudget(final, f.StopEvidence, 24000) == final);
        check("no increment from service amount", !final.Contains("fuelFillStep") && !final.Contains("PitSvFuel"));
        foreach (Action<TelemetryEnvelopeV3> change in new Action<TelemetryEnvelopeV3>[] {
            x => x.Identity.CurrentDriverId="other", x => x.Identity.TrackId=11, x => x.Identity.CarId="other",
            x => x.Session.ObservedSessionId="sim-sub21-s1", x => x.TransportSessionId="other",
            x => x.Session.SessionTimeSeconds=500, x => x.Timing.CompletedLaps=2,
            x => x.Session.SessionState="checkered", x => x.Session.SessionType="Practice" })
        {
            f = Visit(wire);
            check("learned before change", f.StopEvidence?.EntryPct == 0.95);
            f.Sequence++; f.Session.SessionTimeSeconds++;
            change(f);
            check("reset context", wire.Observe(f, Raw(f), null)?.EntryPct == null);
        }
        f = Visit(wire);
        f.Sequence++; f.Session.SessionTimeSeconds++;
        check("box moved", wire.Observe(f, Raw(f, box: 0.06), null)?.EntryPct == null);
    }

    // Only the phase comes from a recording. Never export its driver or session identity.
    internal static string ReplayStates(IEnumerable<int> states)
    {
        return "[" + string.Join(",", states.Select(state => V3PayloadFixtureTests.Serialize(Frame(state)))) + "]";
    }

    internal static string Export()
    {
        var states = Enumerable.Range(0, 7).Select(i => JsonDocument.Parse(V3PayloadFixtureTests.Serialize(Frame(i))).RootElement);
        var first = StopFrame();
        first.StopEvidence = new PitwallWire().Observe(first, Raw(first), null);
        var stops = new[] { first, Visit(new PitwallWire()) }.Select(f => JsonDocument.Parse(Wire(f)).RootElement);
        return JsonSerializer.Serialize(new { states, stops });
    }

    internal static int Run(Action<string, bool, string> check)
    {
        var n = 0;
        void Check(string name, bool pass) { check("WIRE-" + (++n), pass, name); }
        var expected = new[] { "unknown", "not_in_world", "warmup", "parade_laps", "racing", "checkered", "cool_down" };
        for (var i = 0; i < expected.Length; i++)
        {
            Check("telemetry state " + i, Frame(i).Session.SessionState == expected[i]);
            Check("old property " + i, Channels(null, i).ReadSessionPhase() == expected[i]);
        }
        foreach (object bad in new object[] { 5.9, 6.1, -1, 7, double.NaN, double.PositiveInfinity, true, "ended" })
            Check("invalid state cannot fall through to terminal", Channels(bad, 6, 8).ReadSessionPhase() == "unknown");
        Check("no source", Channels(null).ReadSessionPhase() == "unknown");
        Check("old phase 8", Channels(null, null, 8).ReadSessionPhase() == "cool_down");
        Check("do not truncate phase", Channels(null, null, 8.2).ReadSessionPhase() == "unknown");
        Check("prefer telemetry to legacy", Channels(5, 6, 8).ReadSessionPhase() == "checkered");
        Check("property path", new RawChannelReader(null, key => key == RawChannelReader.TelemetryPropertyPrefix + "SessionState"
            ? (object)6 : null).ReadSessionPhase() == "cool_down");
        StopTests(Check);
        return n;
    }
}
