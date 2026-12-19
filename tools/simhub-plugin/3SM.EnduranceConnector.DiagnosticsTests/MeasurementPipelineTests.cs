using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using ThreeSM.EnduranceConnector;

// De hele keten zoals de plugin hem per tick aanroept: sampler, pitdetectie,
// ankerdetectie en outbox. Geen SimHub, geen HTTP.
internal static class MeasurementPipelineTests
{
    private static readonly DateTime T0 = new DateTime(2026, 10, 31, 16, 0, 0, DateTimeKind.Utc);

    private static string NewDirectory()
    {
        var path = Path.Combine(Path.GetTempPath(), "3sm-pipeline-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(path);
        return path;
    }

    private static MeasurementPipeline Pipeline(out MeasurementOutbox outbox, string sessionId = "sessie-1")
    {
        outbox = LegacyFixture.Open(Path.Combine(NewDirectory(), "outbox.json"));
        var sequence = 1;
        var ids = new MeasurementIdFactory(() => new Guid(sequence++, 0, 0, new byte[8]));
        var pipeline = new MeasurementPipeline(outbox, ids);
        pipeline.BeginSession(sessionId);
        return pipeline;
    }

    private static void Emit(MeasurementPipeline pipeline, double seconds, int lap, double? fuel, bool onPitRoad,
        int? flags = null, double? wearFl = null, double? wearFr = null, double? wearRl = null, double? wearRr = null,
        int? setsUsed = null, string sessionId = null, long? tick = null)
    {
        var sample = new TelemetrySample
        {
            ObservedAtUtc = T0.AddSeconds(seconds),
            SdkTick = tick ?? (long)(seconds * 20),
            SessionTimeSeconds = 1000 + seconds,
            LapNumber = lap,
            ObservedSessionId = sessionId ?? "sessie-1",
            CurrentDriverName = "Vincent de Vos",
            OnPitRoad = onPitRoad,
            FuelLitres = fuel,
            PitServiceFlagsRaw = flags,
            TrackTempC = 30,
            AirTempC = 20,
            LatAccelG = 1.2,
            LongAccelG = -0.3,
            TyreSetsUsed = setsUsed
        };
        if (wearFl.HasValue)
        {
            sample.Wear = new WearReading(wearFl.Value, wearFr ?? wearFl.Value, wearRl ?? wearFl.Value, wearRr ?? wearFl.Value);
        }
        pipeline.Observe(sample);
    }

    private static MeasurementLapSummaryDto Summary(OutboxEntry entry)
    {
        return MeasurementJson.Deserialize<MeasurementLapSummaryDto>(entry.RowJson);
    }

    public static int Run(Action<string, bool, string> check)
    {
        var count = LineMeasurementTests.Run(check);
        count += LineWireTests.Run(check);
        void Check(string id, bool ok, string evidence)
        {
            check(id, ok, evidence);
            count++;
        }

        // Één ronde van 3 s, daarna een rondewissel.
        var pipeline = Pipeline(out var outbox);
        for (var index = 0; index < 60; index++) Emit(pipeline, index * 0.05, 1, 50, false, wearFl: 95, setsUsed: 1);
        for (var index = 0; index < 5; index++) Emit(pipeline, 3.0 + index * 0.05, 2, 48, false, wearFl: 95, setsUsed: 1);
        var laps = outbox.Due(T0.AddSeconds(10), 20, 5).Laps;
        Check("L01", laps.Count == 1, "één afgeronde ronde staat in de outbox (" + laps.Count + ")");
        var round = laps.Count > 0 ? Summary(laps[0]) : null;
        Check("L02", round != null && round.LapNumber == 1 && round.Complete == true
            && round.SampleCount.HasValue && round.SampleCount.Value >= 30,
            "de ronde is compleet en heeft dekking per groep (" + (round == null ? "-" : round.SampleCount.ToString()) + ")");
        Check("L03", round != null && round.Coverage != null && round.Coverage.Temperature != null
            && round.Coverage.Temperature.SampleCount > 0 && round.Coverage.Temperature.MaxGapSeconds <= 0.06,
            "temperatuurdekking staat per groep in de payload");
        Check("L04", round != null && round.TrackTempCMean.HasValue && Math.Abs(round.TrackTempCMean.Value - 30) < 0.001
            && round.AirTempCMean.HasValue && Math.Abs(round.AirTempCMean.Value - 20) < 0.001,
            "track- en airtemperatuur zijn gemiddelden van de echte samples");
        Check("L05", round != null && round.FuelStartLitres == 50 && round.FuelEndLitres == 50
            && round.FuelLevelIntegralLitreSeconds.HasValue,
            "brandstof start/eind en niveau-integraal zijn gevuld");
        Check("L06", round != null && !string.IsNullOrEmpty(round.SummaryUid)
            && MeasurementIds.IsUid(round.SummaryUid) && round.RecordRevision == 1,
            "de ronde heeft een UUID en begint op revisie 1");
        Check("L07", round != null && round.CurrentDriverName == "Vincent de Vos" && round.DriverChanged == null,
            "de rijder staat als SimHub-naam op de ronde, zonder client-ID");

        var events = outbox.Due(T0.AddSeconds(10), 20, 5).Events;
        var sessionStart = events.Select(e => e.RowJson).FirstOrDefault(json => json.Contains("session_start"));
        Check("L08", sessionStart != null && sessionStart.Contains("remaining_percent"),
            "de eerste wear-lezing is als session_start-event in de outbox gezet");
        Check("L09", round != null && round.WearObservationIds != null && round.WearObservationIds.Length == 1,
            "de ronde verwijst naar de wear-waarneming die erin is gedaan");

        // ------------------------------------------------- tanken op de finishlijn
        pipeline = Pipeline(out var pitOutbox);
        for (var index = 0; index < 40; index++) Emit(pipeline, index * 0.05, 5, 50, false, wearFl: 90, setsUsed: 1);
        // De pitstraat in op ronde 5.
        for (var index = 0; index < 4; index++)
            Emit(pipeline, 2.0 + index * 0.05, 5, 50, true,
                PitServiceFlags.FuelFill | PitServiceFlags.FrontLeftTyre,
                wearFl: 60, wearFr: 90, wearRl: 90, wearRr: 90, setsUsed: 1);
        // De finishlijn wordt gepasseerd terwijl de auto nog in de pitbox staat.
        for (var index = 0; index < 4; index++)
            Emit(pipeline, 2.2 + index * 0.05, 6, 75, true,
                PitServiceFlags.FuelFill | PitServiceFlags.FrontLeftTyre,
                wearFl: 60, wearFr: 90, wearRl: 90, wearRr: 90, setsUsed: 1);
        // En eruit, met een nieuwe linkervoorband.
        Emit(pipeline, 2.4, 6, 75, false, wearFl: 100, wearFr: 90, wearRl: 90, wearRr: 90, setsUsed: 2);
        for (var index = 0; index < 40; index++)
            Emit(pipeline, 2.45 + index * 0.05, 6, 75, false,
                wearFl: 100, wearFr: 90, wearRl: 90, wearRr: 90, setsUsed: 2);
        pipeline.End("test");

        var pitLaps = pitOutbox.Due(T0.AddSeconds(20), 20, 5).Laps.Select(Summary).ToList();
        var saved = pitOutbox.Due(T0.AddSeconds(20), 20, 5).Events.ToArray();
        var enabled = false;
        pitOutbox.WearSharingEnabled = () => enabled;
        var sender = new MeasurementSender(pitOutbox, null, null, null);
        var body = sender.BuildBody("{}", 2, T0.AddSeconds(20), out var filtered);
        Check("L30", body != null && !body.Contains("wearAfter") && !body.Contains("wearBefore")
            && filtered.Batch.Events.Count > 0 && filtered.Batch.Laps.Count == 2 && body.Contains("fuelAddedLitresObserved")
            && pitOutbox.EventCount == saved.Length, "opt-out defers queued wear only, not pit events or fuel summaries");
        enabled = true;
        Check("L31", saved.Any(e => e.RowJson.Contains("wearAfter")) && saved.SequenceEqual(pitOutbox.Due(T0.AddSeconds(20), 20, 5).Events)
            && saved.All(e => e.Attempts == 0), "restoring permission restores the same untouched queue");
        var lapFive = pitLaps.FirstOrDefault(lap => lap.LapNumber == 5);
        var lapSix = pitLaps.FirstOrDefault(lap => lap.LapNumber == 6);
        Check("L10", lapFive != null && lapSix != null, "beide rondes zijn afgerond en bewaard");
        Check("L11", lapFive != null && lapFive.PitLap == true && lapFive.PitVisitIds != null && lapFive.PitVisitIds.Length == 1,
            "de ronde waarin de pitstraat in werd gereden is een pitlap met het bezoek erbij");
        Check("L12", lapSix != null && lapSix.PitLap == true && lapSix.PitVisitIds != null && lapSix.PitVisitIds.Length == 1,
            "hetzelfde bezoek staat ook bij de ronde waarin het eindigde");
        Check("L13", lapFive != null && lapFive.FuelAddedLitresObserved == null && lapSix != null
            && lapSix.FuelAddedLitresObserved.HasValue && Math.Abs(lapSix.FuelAddedLitresObserved.Value - 25) < 0.01,
            "de 25 L is één keer geteld, op de ronde waarin de delta is waargenomen ("
            + (lapSix == null ? "-" : lapSix.FuelAddedLitresObserved.ToString()) + ")");
        Check("L14", lapFive != null && lapSix != null && lapFive.PitVisitIds[0] == lapSix.PitVisitIds[0],
            "beide rondes verwijzen naar hetzelfde pitVisitId");
        var wearEvent = pitOutbox.Due(T0.AddSeconds(20), 20, 5).Events
            .Select(e => e.RowJson).SingleOrDefault(json => json.Contains("wear_value_changed") && json.Contains("\"fl\":100"));
        Check("L15", wearEvent != null && wearEvent.Contains("\"fl\":0") && wearEvent.Contains("\"fr\":0")
            && saved.All(e => !e.RowJson.Contains("wear_refresh_confirmed")),
            "FL increase retained without claiming a fitted tyre from pit intent and total counter");
        Check("L16", lapSix != null && lapSix.WearObservationIds != null
            && lapSix.WearObservationIds.Any(uid => wearEvent != null && wearEvent.Contains(uid)),
            "de ronde verwijst naar die wear-waarneming");

        void FuelWire(string id, double? exit, double? expected, bool interrupt = false, bool thin = false)
        {
            var meter = Pipeline(out var box);
            for (int i = 0; i < 40; i++)
                Emit(meter, i * .05, 5, i < 30 ? 40 : 42, i >= 20, PitServiceFlags.FuelFill, wearFl: 90);
            if (interrupt) meter.Observe(null);
            Emit(meter, thin ? 1.97 : 2, 6, exit, false, PitServiceFlags.FuelFill, wearFl: 90, tick: 40);
            for (int i = 41; i < 80; i++) Emit(meter, i * .05, 6, 70, false, wearFl: 90);
            meter.End("test");
            var rows = box.Due(T0.AddSeconds(20), 20, 5).Laps.Select(Summary).OrderBy(x => x.LapNumber).ToArray();
            var json = new MeasurementSender(box, null, null, null).BuildBody("{}", 2, T0.AddSeconds(20), out var batch);
            Check("PF-wire-" + id, rows.Length == 2 && rows[0].FuelAddedLitresObserved == null
                && rows[1].FuelAddedLitresObserved == expected && rows[1].PitLap == true
                && rows[0].PitVisitIds.Single() == rows[1].PitVisitIds.Single()
                && json != null && batch.Batch.Laps.Count == 2 && !json.Contains("pit_service_completed")
                && json.Split("\"fuelAddedLitresObserved\"").Length == (expected.HasValue ? 2 : 1),
                "uitrit op finish: alleen netto op ronde 6, geen uitgevoerde service uit aanvraag");
        }
        FuelWire("missing", null, null);
        FuelWire("negative", 39, null);
        FuelWire("zero", 40, 0);
        FuelWire("positive", 43.0015, 3.002);
        FuelWire("interrupt", 45, null, interrupt: true);
        FuelWire("thin", 45, 5, thin: true);

        MeasurementLapSummaryDto[] Replay(string mode)
        {
            var meter = Pipeline(out var box, "sim-sub11-s3");
            bool two = mode.StartsWith("two");
            bool delayed = mode.StartsWith("delay");
            for (int i = 0; i < 100; i++)
            {
                double seconds = i * .05;
                var s = new TelemetrySample {
                    ObservedAtUtc = T0.AddSeconds(mode == "thinEntry" && i == 20 ? .97 : seconds),
                    ObservedSessionId = "sim-sub11-s3", SdkTick = i, SessionTimeSeconds = 100 + seconds,
                    LapNumber = two || i < (mode == "thinEntry" ? 20 : delayed ? 41 : 40) ? 5 : 6,
                    OnPitRoad = i >= 20 && i < 40 || two && i >= 60 && (i < 80 || mode == "twoOpen"),
                    FuelLitres = i < 40 || mode == "twoUnknown" ? 40 : i >= 80 ? 48 : 45,
                    ResetOrTow = false, CurrentDriverId = "a"
                };
                if (delayed && mode != "delay")
                {
                    s.ResetSourceLap = i < 40 ? 5 : 6;
                    s.ResetSourceTime = mode == "delayStale" && i == 40 ? 50 : s.SessionTimeSeconds;
                    if (mode == "delayLate" && i == 41) s.LapNumber = 5;
                    if (mode == "delaySwap" && i >= 41) s.CurrentDriverId = "b";
                }
                if (i == 80 && (mode == "twoUnknown" || mode == "twoPartial") || i == 40 && mode == "twoFirstUnknown") s.FuelLitres = null;
                if (mode == "gap" && i == 30 || mode == "missingInside" && i == 39 || mode == "missingOutside" && i == 19) s.SessionTimeSeconds = null;
                if (mode == "gap" && i > 30 || mode == "gapEntry" && i >= 20) s.SessionTimeSeconds += 20;
                if (mode == "clockExit" && i == 40 || mode == "clockEntry" && i == 20) s.SessionTimeSeconds = 100 + (i - 1) * .05;
                if (mode == "delayDupLate" && i == 41) s.LapNumber = 5;
                if (mode == "delayDupExpired" && i >= 41) s.ObservedAtUtc = s.ObservedAtUtc.AddMilliseconds(210);
                meter.Observe(s);
                if (i != 40 || !mode.StartsWith("delayDup")) continue;
                int repeats = mode == "delayDupLimit" ? 16 : mode == "delayDupOverflow" ? 17 : 1;
                for (int j = 0; j < repeats; j++)
                {
                    var copy = s.At(s.ObservedAtUtc.AddMilliseconds(10 + j));
                    if (mode == "delayDupConflict") copy.FuelLitres = 0;
                    if (mode == "delayDupSwap") copy.CurrentDriverId = "b";
                    if (mode == "delayDupClock") copy.ResetSourceTime += .001;
                    if (mode == "delayDupRollback") copy.ObservedAtUtc = s.ObservedAtUtc.AddMilliseconds(60);
                    if (mode == "delayDupPosition") copy.Line = new LineSignals { Distance = .01 };
                    if (mode == "delayDupOptOut")
                    {
                        var binding = box.ActiveBinding;
                        box.Bind(() => null);
                        meter.Observe(copy);
                        box.Bind(() => binding);
                    }
                    else meter.Observe(copy);
                }
            }
            meter.End("test");
            return box.Due(T0.AddSeconds(20), 20, 5).Laps.Select(Summary).OrderBy(x => x.LapNumber).ToArray();
        }
        foreach (var mode in new[] { "gap", "gapEntry", "clockEntry", "clockExit", "missingInside", "missingOutside" })
        {
            var pair = Replay(mode);
            Check("PM-" + mode, pair.Length == 2 && pair.All(x => x.PitLap == true && x.FuelAddedLitresObserved == null),
                "geen peilverschil over onbewezen klokflanken");
        }
        foreach (var mode in new[] { "twoUnknown", "twoPartial", "twoFirstUnknown", "twoPlus" })
        {
            var row = Replay(mode).Single();
            Check("PM-" + mode, row.PitVisitIds?.Distinct().Count() == 2 && row.FuelAddedLitresObserved == (mode == "twoPlus" ? 8 : (double?)null),
                "twee vertrekken: volledig totaal of onbekend");
        }
        var openTail = Replay("twoOpen").Single();
        Check("PM-twoOpen", openTail.PitVisitIds?.Length == 2 && openTail.FuelAddedLitresObserved == 5,
            "sessie-einde is geen tweede vertrek");
        var thinRows = Replay("thinEntry");
        Check("PM-thinEntry", thinRows.Length == 2 && thinRows[0].PitLap != true && thinRows[0].PitVisitIds == null
            && thinRows[1].PitVisitIds?.Length == 1 && thinRows[1].FuelAddedLitresObserved == 5, "geen bezoek op vorige ronde");
        foreach (var mode in new[] { "delay", "delaySdk", "delayStale", "delayLate", "delaySwap" })
        {
            var pair = Replay(mode);
            bool sdk = mode == "delaySdk";
            Check("PM-" + mode, pair.Length == 2 && pair[0].PitLap == true && (pair[1].PitLap == true) == sdk
                && pair[0].FuelAddedLitresObserved == (mode == "delay" ? 5 : (double?)null)
                && pair[1].FuelAddedLitresObserved == (sdk ? 5 : (double?)null), "correctie alleen met verse SDK-stap én tellerbevestiging");
        }

        foreach (var mode in new[] { "delayDup", "delayDupLimit" })
        {
            var pair = Replay(mode);
            Check("PM-" + mode, pair.Length == 2 && pair[0].LapNumber == 5 && pair[1].LapNumber == 6
                && pair.All(x => x.PitLap == true && x.PitVisitIds?.Length == 1)
                && pair[0].PitVisitIds[0] == pair[1].PitVisitIds[0]
                && pair[0].FuelAddedLitresObserved == null && pair[1].FuelAddedLitresObserved == 5,
                "herhaalde uitrittick: hetzelfde bezoek, alleen vertrekronde +5");
        }
        foreach (var mode in new[] { "delayDupConflict", "delayDupSwap", "delayDupClock", "delayDupLate",
            "delayDupExpired", "delayDupOverflow", "delayDupOptOut", "delayDupRollback", "delayDupPosition" })
        {
            var rejected = Replay(mode);
            Check("PM-" + mode, rejected.All(x => x.FuelAddedLitresObserved == null)
                && rejected.Any(x => x.LapNumber == 6 && x.PitLap != true && x.PitVisitIds == null),
                "geen overgedragen uitrit bij conflict, verlopen bevestiging of intrekking");
        }

        // A complete, measured crossing followed by a pit entry 20 ms later.
        var lineRows = new List<LapAggregate>();
        var lineMeter = new MeasurementPipeline(LegacyFixture.Open(Path.Combine(NewDirectory(), "outbox.json")),
            new MeasurementIdFactory(), new SamplerOptions { ObservationCaptureEnabled = true },
            lap => { lineRows.Add(lap); return true; });
        var pairing = new ObservationPairingBinding("aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", "11111111-2222-4333-8444-555555555555", 7, true);
        for (int ms = 9900; ms <= 21000; ms += ms == 20000 ? 20 : 50)
        {
            bool pit = ms > 20000 && ms < 20500;
            var sample = new TelemetrySample {
                ObservedAtUtc = T0.AddMilliseconds(ms), SdkTick = ms, SessionTimeSeconds = ms / 1000d,
                LapNumber = 1 + ms / 10000, CurrentDriverId = "a", CurrentDriverName = "Driver",
                ObservationSchemaVersion = 2, ObservationPairingBinding = pairing, LineV1Enabled = true,
                ObservationLapContext = new ObservationLapContext("car", 4, "Track", "GP", 42, 3),
                ObservedSessionId = "sim-sub11-s3", OnPitRoad = pit, InPitStall = false,
                FuelLitres = 60 - ms * .0003, AirTempC = 20, TrackTempC = 30, LatAccelG = 1, LongAccelG = 0
            };
            IrSdkImage.PopulateResetEvidence(sample, LineMeasurementTests.Image(ms, sample.LapNumber.Value, pit ? "pit" : ""));
            if (!pit) sample.Line = new LineSignals { SessionType = "Race", Distance = ms % 10000 / 10000d,
                Flags = 4, Traffic = false, Fuel = sample.FuelLitres };
            lineMeter.Observe(sample);
        }
        lineMeter.End("test");
        var clean = lineRows.Single(x => x.LapNumber == 2);
        var passage = clean.ObservationResult?.Observation?.LineV1;
        Check("PM-line", clean.PitLap != true && clean.PitVisitIds == null && passage?.StartMs == 10000
            && passage.EndMs == 20000 && passage.StartMl == 57000 && passage.EndMl == 54000
            && lineRows.Single(x => x.LapNumber == 3).PitLap == true, "voltooide lineV1 blijft intact vóór uitgedunde inrit");

        // -------------------------------------------------- sessiewissel zonder restart
        pipeline = Pipeline(out var switchOutbox);
        for (var index = 0; index < 40; index++) Emit(pipeline, index * 0.05, 3, 40, false, wearFl: 95, setsUsed: 1);
        var segmentBefore = pipeline.SegmentId;
        for (var index = 0; index < 40; index++)
            Emit(pipeline, 2.0 + index * 0.05, 0, 30, false, wearFl: 95, setsUsed: 1, sessionId: "sessie-2");
        var switchedLaps = switchOutbox.Due(T0.AddSeconds(20), 20, 5).Laps.Select(Summary).ToList();
        Check("L17", pipeline.SegmentId != segmentBefore, "een sessiewissel levert een nieuw segment");
        Check("L18", switchedLaps.Count >= 1 && switchedLaps[0].ObservedSessionId == "sessie-1"
            && switchedLaps[0].InvalidReasons != null && switchedLaps[0].InvalidReasons.Contains("session_changed")
            && switchedLaps[0].Complete == false,
            "de oude ronde wordt met reden afgesloten, niet doorgeteld");
        Check("L19", switchedLaps.Any(lap => lap.ObservedSessionId == "sessie-2") == false,
            "de nieuwe sessie levert nog geen afgeronde ronde op (die loopt nog)");
        var startEvents = switchOutbox.Due(T0.AddSeconds(20), 20, 5).Events
            .Count(entry => entry.RowJson.Contains("session_start"));
        Check("L20", startEvents == 2, "elke sessie begint met een eigen session_start-anker (" + startEvents + ")");

        // ------------------------------------------------------- dubbbele ticks
        pipeline = Pipeline(out var duplicateOutbox);
        for (var index = 0; index < 60; index++) Emit(pipeline, index * 0.05, 1, 50, false, wearFl: 95, setsUsed: 1, tick: 100 + index);
        // Dezelfde tick tien keer opnieuw: geen extra samples, geen extra dekking.
        for (var index = 0; index < 10; index++) Emit(pipeline, 3.0, 2, 50, false, wearFl: 95, setsUsed: 1, tick: 159);
        // Pas een echt nieuwe tick sluit de ronde af.
        Emit(pipeline, 3.05, 2, 50, false, wearFl: 95, setsUsed: 1, tick: 160);
        var duplicateLaps = duplicateOutbox.Due(T0.AddSeconds(10), 20, 5).Laps.Select(Summary).ToList();
        var measured = duplicateLaps.FirstOrDefault(lap => lap.LapNumber == 1);
        Check("L21", measured != null && measured.Coverage != null
            && measured.Coverage.Temperature.SampleCount == 60,
            "tien keer dezelfde SDK-tick telt niet als tien samples ("
            + (measured == null || measured.Coverage == null ? "-" : measured.Coverage.Temperature.SampleCount.ToString()) + ")");

        // ------------------------------------------------------------- afsluiten
        pipeline = Pipeline(out var endOutbox);
        for (var index = 0; index < 40; index++) Emit(pipeline, index * 0.05, 9, 45, false, wearFl: 88, setsUsed: 1);
        Emit(pipeline, 2.0, 9, 45, true, PitServiceFlags.FuelFill);
        pipeline.End("plugin_shutdown");
        var endLaps = endOutbox.Due(T0.AddSeconds(10), 20, 5).Laps.Select(Summary).ToList();
        var endVisits = endOutbox.EventCount + endOutbox.LapCount;
        Check("L22", endLaps.Count == 1 && endLaps[0].InvalidReasons != null
            && endLaps[0].InvalidReasons.Contains("plugin_shutdown") && endLaps[0].Complete == false,
            "afsluiten levert een expliciet onvolledige ronde op in plaats van verlies");
        Check("L23", pipeline.Status().PitVisits == 1 && endOutbox.EventCount >= 1,
            "het open pitbezoek is gesloten en de ankers zijn bewaard");

        // ------------------------------------------------------------ statusregel
        var status = pipeline.Status();
        Check("L24", status.AcceptedSamples == 41 && status.QueuedEvents + status.QueuedLaps == endVisits
            && status.Summary.Contains("samples=41"),
            "de statusregel telt wat er echt is waargenomen en bewaard (" + status.Summary + ")");

        // Lange ronde: dezelfde dekkingseisen, ook aan de finishlijn.
        pipeline = Pipeline(out var longOutbox);
        for (var i = 0; i < 10800; i++) Emit(pipeline, i * 0.05, 2, 45, false);
        Emit(pipeline, 540, 3, 44, false);
        for (var i = 1; i <= 536; i++) Emit(pipeline, 540 + i, 3, 44, false);
        Emit(pipeline, 1080, 4, 43, false);
        Emit(pipeline, 1081, 5, 43, false);
        var rows = longOutbox.Due(T0.AddSeconds(1100), 20, 5).Laps.Select(Summary).ToList();
        Check("L25", rows.Any(x => x.LapNumber == 2 && x.Complete == true && x.SampleCount == 32400),
            "negen minuten op 20 Hz bereiken de outbox zonder afkapping");
        Check("L26", rows.Any(x => x.LapNumber == 3 && x.Complete == false && x.MaxGapSeconds == 4
            && x.InvalidReasons.Contains("coverage_gap:fuel")), "vier seconden uitval tot de grens tellen als gat");
        Check("L27", rows.Any(x => x.LapNumber == 4 && x.Complete == false && x.SampleCount == 3
            && x.TrackTempCMean == null && x.MaxAbsLatAccelG == null && x.FuelStartLitres == 43),
            "één tick blijft onvolledig in de outbox zonder statistiek waarvoor dekking ontbreekt");

        pipeline = Pipeline(out var transitions, null);
        pipeline.Observe(new TelemetrySample { ObservedAtUtc = T0, LapNumber = 1, FuelLitres = 42,
            Wear = new WearReading(70, 70, 70, 70), TyreSetsUsed = 1 });
        var unknown = pipeline.SegmentId;
        Emit(pipeline, 1, 1, 41, false, wearFl: 90, setsUsed: 2);
        var known = pipeline.SegmentId;
        Check("L28", known != unknown && pipeline.ObservedSessionId == "sessie-1"
            && transitions.Due(T0.AddSeconds(5), 10, 10).Laps.Select(Summary)
                .Any(x => x.ObservedSessionId == null && x.FuelStartLitres == 42),
            "late ID opens a segment without relabelling fuel from the unknown session");
        pipeline.End("session_end");
        Emit(pipeline, 2, 1, 40, false, wearFl: 99, setsUsed: 3);
        var starts = transitions.Due(T0.AddSeconds(5), 10, 10).Events;
        Check("L29", pipeline.SegmentId != known && starts.Count == 3
            && starts.All(e => e.RowJson.Contains("session_start")),
            "same ID after restart starts fresh; queued anchors survive without cross-session confirmation");
        // Practice → Race: the session clock resets before the new ID is available.
        pipeline = Pipeline(out var loss, "sim-uid132-s1");
        Emit(pipeline, 0, 7, 25, false, wearFl: 80, setsUsed: 1, sessionId: "sim-uid132-s1");
        var practice = pipeline.SegmentId;
        var firstRace = new TelemetrySample { ObservedAtUtc = T0.AddSeconds(1), SessionTimeSeconds = 1,
            LapNumber = 1, FuelLitres = 60, Wear = new WearReading(98, 98, 98, 98), TyreSetsUsed = 2 };
        pipeline.Observe(firstRace);
        var gap = pipeline.SegmentId;
        Check("L30", gap != practice && firstRace.ObservedSessionId == null && pipeline.ObservedSessionId == null,
            "missing Race ID does not inherit Practice identity or wear history");
        pipeline.Observe(new TelemetrySample { ObservedAtUtc = T0.AddSeconds(2), SessionTimeSeconds = 2,
            ObservedSessionId = "  ", LapNumber = 1, FuelLitres = 59, Wear = firstRace.Wear, TyreSetsUsed = 2 });
        Check("L31", pipeline.SegmentId == gap && pipeline.ObservedSessionId == null,
            "blank and absent IDs share one anonymous segment");
        Emit(pipeline, 3, 1, 58, false, wearFl: 98, setsUsed: 2, sessionId: "sim-uid132-s2");
        var race = pipeline.SegmentId;
        Emit(pipeline, 4, 1, 57, false, wearFl: 98, setsUsed: 2, sessionId: "sim-uid132-s2");
        var batch = loss.Due(T0.AddSeconds(5), 10, 10);
        var anchors = batch.Events.Select(e => MeasurementJson.Deserialize<MeasurementEventDto>(e.RowJson)).ToList();
        Check("L32", race != practice && race != gap && pipeline.SegmentId == race
            && anchors.Count == 3 && anchors.All(e => e.Kind == "session_start")
            && anchors.Any(e => e.SegmentId == practice && e.ObservedSessionId == "sim-uid132-s1")
            && anchors.Any(e => e.SegmentId == gap && e.ObservedSessionId == null)
            && anchors.Any(e => e.SegmentId == race && e.ObservedSessionId == "sim-uid132-s2"),
            "one start per segment, no cross-session refresh or duplicate start after recovery");
        Check("L33", batch.Laps.Select(Summary).Any(x => x.SegmentId == gap
            && x.ObservedSessionId == null && x.FuelStartLitres == 60),
            "recovering the Race ID does not backfill the anonymous lap");
        IdentityGaps(Check);
        HostFallbacks(Check);
        return count;
    }

    private static void HostFallbacks(Action<string, bool, string> check)
    {
        const string sub = "sim-sub11-s1";
        using var client = new System.Net.Http.HttpClient();
        ObservationProducerHost Host(out MeasurementOutbox box)
        {
            box = new MeasurementOutbox(Path.Combine(NewDirectory(), "q"));
            var binding = new ObservationPairingBinding("aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
                "11111111-2222-4333-8444-555555555555", 7, true);
            return new ObservationProducerHost(box, new MeasurementIdFactory(),
                new ObservationProducerIdentity("synthetic", binding), () => false, () => false,
                _ => throw new InvalidOperationException(), new HttpObservationSendTransport(client, 16384),
                () => "{}", null, () => T0);
        }
        string Tick(ObservationProducerHost host, int i, string id, int? uid = 42, string car = "car")
        {
            var sample = new TelemetrySample { ObservedAtUtc = T0.AddMilliseconds(i*50), SdkTick = i,
                SessionTimeSeconds = i*.05, LapNumber = i < 220 ? 1 : i < 2200 ? 2 : 3,
                ObservedSessionId = id, FuelLitres = 50-i*.001, CurrentDriverId = "driver",
                TrackTempC = 30, LatAccelG = 1, OnPitRoad = false };
            host.BindSample(sample, new ObservationLapContext(car, 123, "Track", "GP", uid,
                id.EndsWith("-s1") ? 1 : (int?)null));
            host.Observe(sample);
            return sample.SegmentId;
        }

        foreach (var alt in new[] { "sim-event99-s1", "sim-uid42-s1", "sim-event99", "sim-uid42", "sim-sub11" })
        {
            using var host = Host(out var box);
            var first = Tick(host, 0, sub);
            bool isolated = true;
            for (int i = 1; i < 200; i++)
            {
                var segment = Tick(host, i, i%10 == 9 ? alt : sub);
                if (i >= 9 && segment != null) isolated = false;
            }
            check("L42-" + alt, first != null && isolated && box.LapCount == 0 && box.DroppedLaps == 0,
                $"fallback {alt}: queued={box.LapCount} dropped={box.DroppedLaps}");
            for (int i = 200; i <= 2200; i++) Tick(host, i, sub);
            var rows = box.Due(T0.AddHours(1), 5, 32).Laps.Select(Summary).ToList();
            check("L43-" + alt, rows.Count == 1 && rows[0].Complete == true && rows[0].LapNumber == 2
                && rows[0].ObservedSessionId == sub && rows[0].SegmentId != first
                && rows[0].FuelStartLitres == 49.78 && box.DroppedLaps == 0,
                $"99s intact after {alt}: queued={box.LapCount} dropped={box.DroppedLaps}");
        }
        foreach (var id in new[] { "sim-event99-s1", "sim-uid42-s1" })
        {
            using var host = Host(out var box);
            var first = Tick(host, 0, id);
            for (int i = 1; i <= 220; i++) Tick(host, i, id);
            var rows = box.Due(T0.AddHours(1), 5, 5).Laps.Select(Summary).ToList();
            check("L44-" + id, first != null && rows.Count == 1 && rows[0].Complete == true
                && rows[0].SegmentId == first && rows[0].ObservedSessionId == id,
                "stable fallback remains measurable");
            using var switched = Host(out var history);
            var old = Tick(switched, 218, sub);
            Tick(switched, 219, id);
            for (int i = 220; i <= 2200; i++) Tick(switched, i, id);
            var recovered = history.Due(T0.AddHours(1), 5, 5).Laps.Select(Summary).ToList();
            check("L46-" + id, recovered.Count == 1 && recovered[0].Complete == true
                && recovered[0].SegmentId != old && recovered[0].ObservedSessionId == id
                && recovered[0].LapNumber == 2 && recovered[0].FuelStartLitres == 49.78,
                "stable fallback across the line starts its own clean lap");
        }
        using (var host = Host(out _))
        {
            var first = Tick(host, 0, sub);
            var gap = Tick(host, 1, "sim-event99-s1");
            var changed = Tick(host, 2, "sim-event100-s1");
            check("L47", gap == null && changed != null && changed != first,
                "contradictory event during quarantine is a hard boundary");
        }
        foreach (var change in new[] { "number", "uid", "car", "return" })
        {
            using var host = Host(out _);
            var first = Tick(host, 0, sub);
            if (change == "return") Tick(host, 1, "sim-event99", null);
            var next = Tick(host, 2, change == "number" ? "sim-event99-s2" : change == "return" ? sub : "sim-event99-s1",
                change == "uid" || change == "return" ? 43 : 42, change == "car" ? "other" : "car");
            check("L45-" + change, next != null && next != first, "hard context boundary: " + change);
        }
    }

    private static void IdentityGaps(Action<string, bool, string> check)
    {
        const string strong = "sim-sub11-s1";
        // transport/Probe.cs: one open lap, 20 Hz. Use the authorized fixture so
        // that an unbound outbox cannot make a broken pipeline look green.
        foreach (var gap in new[] { false, true })
        {
            var pipe = Pipeline(out var queue, strong);
            for (int i = 0; i < 200; i++)
                pipe.Observe(new TelemetrySample { ObservedAtUtc = T0.AddMilliseconds(50*i),
                    SessionTimeSeconds = i*.05, SdkTick = i, LapNumber = 1,
                    ObservedSessionId = gap && i%10 == 5 ? "sim-s1" : strong, FuelLitres = 40 });
            check(gap ? "L35" : "L34", queue.LapCount == 0 && queue.DroppedLaps == 0
                && (gap || pipe.Sampler.AcceptedCount == 200),
                $"one lap open idDrop={gap} queued={queue.LapCount} dropped={queue.DroppedLaps}");
        }

        TelemetrySample Tick(int i, string id, int lap = 1) => new TelemetrySample {
            ObservedAtUtc = T0.AddMilliseconds(i*50), SessionTimeSeconds = 10 + i*.05,
            SdkTick = 100+i, LapNumber = lap, ObservedSessionId = id,
            ObservationLapContext = new ObservationLapContext("car", 1, "track", "gp", 11, 1),
            CurrentDriverId = "driver", FuelLitres = 60-i*.1, TrackTempC = 30, LatAccelG = 1,
            Wear = new WearReading(90, 90, 90, 90), OnPitRoad = false };
        foreach (var weak in new[] { "sim-s1", "sim-sub11", null })
        {
            var pipe = Pipeline(out var queue, strong);
            pipe.Observe(Tick(0, strong));
            var original = pipe.SegmentId;
            var lost = Tick(1, weak);
            lost.SegmentId = original;
            lost.OnPitRoad = true;
            lost.FuelLitres = 99;
            pipe.Observe(lost);
            check("L36-" + weak, lost.SegmentId == null && pipe.ObservedSessionId != strong,
                "no visit segment or inherited identity while uncertain");
            for (int i = 2; i < 100; ++i) pipe.Observe(Tick(i, strong, i < 40 ? 1 : 2));
            pipe.Observe(Tick(100, strong, 3));
            var rows = queue.Due(T0.AddMinutes(1), 20, 10);
            var clean = rows.Laps.Select(Summary).SingleOrDefault(x => x.LapNumber == 2);
            check("L37-" + weak, pipe.SegmentId != original && rows.Laps.Count == 1
                && clean != null && clean.Complete == true && clean.FuelStartLitres == 56
                && rows.Events.All(e => e.RowJson.Contains("session_start")),
                "no delta across gap; next intact lap still complete");
        }

        var persistent = Pipeline(out var history, strong);
        persistent.Observe(Tick(0, strong));
        for (int i = 1; i < 60; i++) persistent.Observe(Tick(i, "sim-s1"));
        var anonymous = persistent.SegmentId;
        var partial = Tick(60, "sim-s1", 2);
        persistent.Observe(partial);
        persistent.Observe(Tick(61, "sim-sub22-s1", 2));
        check("L38", anonymous != null && partial.SegmentId == null && persistent.SegmentId != anonymous
            && persistent.ObservedSessionId == "sim-sub22-s1"
            && history.Due(T0.AddMinutes(1), 20, 10).Laps.Select(Summary)
                .Any(x => x.SegmentId == anonymous && x.ObservedSessionId == "sim-s1" && x.Complete == false),
            "sustained partial identity gets own segment, never relabelled");

        foreach (var change in new[] { "clock", "tick", "lap", "car", "track", "layout", "driver", "strong" })
        {
            var pipe = Pipeline(out _, strong);
            pipe.Observe(Tick(0, strong, 2));
            var old = pipe.SegmentId;
            pipe.Observe(Tick(1, "sim-s1", 2));
            var next = Tick(2, change == "strong" ? "sim-sub22-s1" : strong, 2);
            if (change == "clock") next.SessionTimeSeconds = 1;
            if (change == "tick") next.SdkTick = 1;
            if (change == "lap") next.LapNumber = 1;
            if (change == "car") next.ObservationLapContext = new ObservationLapContext("other", 1, "track", "gp", 11, 1);
            if (change == "track") next.ObservationLapContext = new ObservationLapContext("car", 2, "track", "gp", 11, 1);
            if (change == "layout") next.ObservationLapContext = new ObservationLapContext("car", 1, "track", "short", 11, 1);
            if (change == "driver") next.CurrentDriverId = "other";
            pipe.Observe(next);
            check("L39-" + change, next.SegmentId != null && next.SegmentId != old
                && next.SegmentId == pipe.SegmentId, "hard boundary during loss: " + change);
        }

        // At 20 Hz the 21st fallback tick restarts the trackers. Returning to
        // the original identity must not grant the remaining tail a fresh lap.
        foreach (var pair in new[] { (strong, "sim-event99-s1"), (strong, "sim-uid42-s1"),
            ("sim-event99-s1", "sim-uid42-s1"), (strong, "sim-s1") })
        foreach (var span in new[] { 21, 30 })
        {
            var pipe = Pipeline(out var queue, pair.Item1);
            for (int i = 0; i <= 160; i++)
            {
                var id = i >= 10 && i < 10 + span ? pair.Item2 : pair.Item1;
                pipe.Observe(Tick(i, id, i < 80 ? 1 : i < 160 ? 2 : 3));
            }
            var laps = queue.Due(T0.AddMinutes(1), 20, 10).Laps.Select(Summary).ToList();
            check($"L48-{pair.Item1}-{pair.Item2}-{span}", laps.Count == 1 && laps[0].LapNumber == 2
                && laps[0].Complete == true && laps[0].ObservedSessionId == pair.Item1
                && laps[0].FuelStartLitres == 52 && queue.DroppedLaps == 0,
                $"only the intact next lap after {span} ticks; queued={laps.Count}");
        }

        foreach (var mode in new[] { "missing", "repeat", "nested", "line", "switch", "event", "rollback" })
        {
            var pipe = Pipeline(out _, strong);
            pipe.Observe(Tick(0, strong));
            for (int i = 1; i <= 50; i++)
            {
                var id = "sim-event99-s1";
                if (mode == "repeat" && i > 21 && i < 25) id = strong;
                if (mode == "nested" && i > 21) id = "sim-uid42-s1";
                var s = Tick(i, id);
                if (mode == "missing" || mode == "line") s.LapNumber = null;
                pipe.Observe(s);
            }
            var key = mode == "switch" ? "sim-sub22-s1" : mode == "event" ? "sim-event100-s1" : strong;
            var recovery = Tick(51, key, mode == "line" ? 2 : 1);
            if (mode == "missing") recovery.LapNumber = null;
            if (mode == "rollback") recovery.SessionTimeSeconds = 1;
            pipe.Observe(recovery);
            bool fresh = mode == "line" || mode == "switch" || mode == "event" || mode == "rollback";
            check("L49-" + mode, (pipe.Sampler.Current != null) == fresh && recovery.SegmentId != null,
                "only a hard change or lap boundary admits a new lap: " + mode);
            if (!fresh)
            {
                pipe.Observe(Tick(52, strong, 2));
                check("L50-" + mode, pipe.Sampler.Current?.LapNumber == 2,
                    "first indexed crossing releases the veto: " + mode);
            }
        }

        var stopped = Pipeline(out var stoppedQueue, strong);
        stopped.Observe(Tick(0, strong));
        var before = stopped.SegmentId;
        stopped.Observe(Tick(1, null));
        stopped.End("signal_lost");
        var restart = Tick(2, strong);
        stopped.Observe(restart);
        check("L40", stoppedQueue.LapCount == 0 && restart.SegmentId != null
            && restart.SegmentId != before && stopped.Sampler.Current != null,
            "signal loss cancels pending recovery; same ID restarts fresh");

        var boundary = Pipeline(out var boundaryQueue, strong);
        boundary.Observe(Tick(0, strong));
        boundary.Observe(Tick(1, "sim-s1", 2));
        for (int i = 2; i < 80; i++) boundary.Observe(Tick(i, strong, 2));
        boundary.Observe(Tick(80, strong, 3));
        check("L41", boundaryQueue.LapCount == 0 && boundary.Sampler.Current.LapNumber == 3,
            "weak crossing cannot promote a partial tail");
    }
}
