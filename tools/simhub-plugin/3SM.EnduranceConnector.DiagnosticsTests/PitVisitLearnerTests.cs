using System;
using ThreeSM.EnduranceConnector;

/// <summary>
/// Gedragstests voor het leren van pitbezoeken: entry/exit-detectie, stilstaan,
/// tow-verwerping, poorten en de stretch. Alles met vaste tijdstippen, zodat een
/// fout in de logica meteen zichtbaar is en niet van een echte sessie afhangt.
/// </summary>
internal static class PitVisitLearnerTests
{
    private const double GreenStep = 1.0 / 120.0;

    public static int Run(Action<string, bool, string> check)
    {
        var passed = 0;
        Action<string, bool, string> c = (id, condition, evidence) =>
        {
            if (condition) passed++;
            check(id, condition, evidence);
        };

        Try(c, "pitvisit_round_trip", () =>
        {
            var learner = new PitVisitLearner();
            learner.BeginTrack("sebring|International");
            double t = 0, pct = 0;
            Lap(learner, ref t, ref pct, 0.10);

            var evidence = Visit(learner, ref t, ref pct, 40.0, 5.0, 55.0);
            c("pitvisit_round_trip/1", evidence != null, "bezoek eindigt");
            if (evidence == null) return;
            c("pitvisit_round_trip/2", evidence.Accepted, "eerste bezoek is een geldige meting");
            c("pitvisit_round_trip/3", Math.Abs(evidence.LaneSeconds - 46.0) < 0.001, "pitstraattijd 46 s");
            c("pitvisit_round_trip/4", Math.Abs(evidence.StandingSeconds - 40.0) < 0.001, "40 s stilstaan");
            c("pitvisit_round_trip/5", evidence.StretchSeconds == null, "stretch bestaat pas na 3 metingen");
            c("pitvisit_round_trip/6", learner.Visits == 1, "bezoek is bewaard");
        });

        Try(c, "pitvisit_tow_is_refused", () =>
        {
            var learner = new PitVisitLearner();
            learner.BeginTrack("sebring|International");
            learner.Update(0.0, 0.40, 180.0, false);
            // Zeven seconden geen waarneming en dan meteen in de pitstraat: een tow.
            learner.Update(7.0, 0.40, 60.0, true);
            learner.Update(8.0, 0.40, 0.0, true);
            learner.Update(9.0, 0.40, 0.0, true);
            var evidence = learner.Update(10.0, 0.4001, 70.0, false);
            c("pitvisit_tow_is_refused/1", evidence == null, "na meetgat geen voltooid bezoek");
            c("pitvisit_tow_is_refused/2", learner.Visits == 0, "bezoek wordt niet bewaard");
        });

        Try(c, "pitvisit_lane_time_gate", () =>
        {
            var learner = new PitVisitLearner();
            learner.BeginTrack("sebring|International");
            double t = 0, pct = 0;
            Lap(learner, ref t, ref pct, 0.30);
            var evidence = Visit(learner, ref t, ref pct, 0.0, 320.0, 50.0);
            c("pitvisit_lane_time_gate/1", evidence != null && evidence.Skipped == "lane_time",
                "te lang in de pitstraat telt niet");
        });

        Try(c, "pitvisit_standing_gate", () =>
        {
            var learner = new PitVisitLearner();
            learner.BeginTrack("sebring|International");
            double t = 0, pct = 0;
            Lap(learner, ref t, ref pct, 0.30);
            var evidence = Visit(learner, ref t, ref pct, 181.0, 2.0, 50.0);
            c("pitvisit_standing_gate/1", evidence != null && evidence.Skipped == "standing_time",
                "te lang stilstaan telt niet");
        });

        Try(c, "pitvisit_slow_lane_gate", () =>
        {
            var learner = new PitVisitLearner();
            learner.BeginTrack("sebring|International");
            double t = 0, pct = 0;
            for (var visit = 0; visit < 3; visit++)
            {
                Lap(learner, ref t, ref pct, 0.30);
                var normal = Visit(learner, ref t, ref pct, 0.0, 20.0, 55.0);
                c("pitvisit_slow_lane_gate/normal" + visit, normal != null && normal.Accepted, "normaal bezoek telt");
            }
            Lap(learner, ref t, ref pct, 0.30);
            var slow = Visit(learner, ref t, ref pct, 0.0, 60.0, 20.0);
            c("pitvisit_slow_lane_gate/slow", slow != null && slow.Skipped == "slow_in_lane",
                "traag door de pitstraat telt niet");
            c("pitvisit_slow_lane_gate/count", learner.Visits == 3, "alleen de drie normale bezoeken zijn bewaard");
        });

        Try(c, "pitvisit_missing_sample_invents_nothing", () =>
        {
            var learner = new PitVisitLearner();
            learner.BeginTrack("sebring|International");
            learner.Update(0.0, 0.40, 180.0, false);
            c("pitvisit_missing_sample_invents_nothing/1", learner.Update(1.0, double.NaN, 180.0, false) == null,
                "ongeldige positie levert niets op");
            learner.Update(2.0, 0.4008, 180.0, false);
            c("pitvisit_missing_sample_invents_nothing/2", learner.Visits == 0, "geen bezoek verzonnen");
        });

        Try(c, "pitvisit_new_track_resets", () =>
        {
            var learner = new PitVisitLearner();
            learner.BeginTrack("sebring|International");
            double t = 0, pct = 0;
            Lap(learner, ref t, ref pct, 0.30);
            Visit(learner, ref t, ref pct, 0.0, 20.0, 55.0);
            c("pitvisit_new_track_resets/1", learner.Visits == 1, "bezoek bewaard op circuit A");
            learner.BeginTrack("spa|Grand Prix");
            c("pitvisit_new_track_resets/2", learner.Visits == 0, "circuitwissel wist de punten");
            c("pitvisit_new_track_resets/3", learner.StretchSeconds == null, "stretch hoort bij het circuit");
        });

        Try(c, "pitvisit_race_only", () =>
        {
            var learner = new PitVisitLearner();
            Func<string, string, double, bool, PitVisitEvidence> tick = (type, session, time, pit) =>
                learner.ObserveRace(type, session, "imola|gp|car", time, .35, 50, pit);
            foreach (var type in new[] { "Practice", "Qualify", "Offline Testing", "Race-like", null })
            {
                tick(type, "practice", 0, false);
                for (var i = 1; i <= 6; i++) tick(type, "practice", i, true);
                c("pitvisit_race_only/deny-" + type, tick(type, "practice", 7, false) == null && learner.Visits == 0,
                    "niet-race levert geen meting of leerpunt");
            }
            tick("Race", "race-1", 0, false);
            for (var i = 1; i <= 6; i++) tick("Race", "race-1", i, true);
            c("pitvisit_race_only/race", tick("Race", "race-1", 7, false)?.Accepted == true && learner.Visits == 1,
                "echte race mag meten");
            tick("Race", "race-1", 8, true);
            tick("Race", "race-1", 9, true);
            tick("Practice", "practice", 10, true);
            c("pitvisit_race_only/session-crossing", tick("Race", "race-2", 11, false) == null && learner.Visits == 1,
                "open bezoek vervalt; bewezen eerdere racemeting blijft behouden");
        });

        Try(c, "pitvisit_first", () =>
        {
            var frame = Replay();
            var result = frame.PitVisits?[0];
            c("pitvisit_first/wrap", result?.StretchSeconds == 16 && result.EntryPct == .905 && result.ExitPct == .065,
                "eerste bezoek: 16 s bij 0,905 → 0,065");
            c("pitvisit_first/gross", result?.LaneSeconds == 50 && result.StandingSeconds == 10, "stilstaan zit al in de pitstraattijd");
            var json = V3PayloadFixtureTests.Serialize(frame);
            using (var doc = System.Text.Json.JsonDocument.Parse(json))
            {
                var visits = doc.RootElement.GetProperty("pitVisits");
                c("pitvisit_first/wire", doc.RootElement.GetProperty("pitService").ValueKind == System.Text.Json.JsonValueKind.Object
                    && visits.GetArrayLength() == 1 && visits[0].GetProperty("stretchSeconds").GetDouble() == 16,
                    "één gemeten bezoek op de V3-draad");
            }
            var path = System.IO.Path.Combine(AppContext.BaseDirectory, "pit-visit-v3.json");
            System.IO.File.WriteAllText(path, json);
            c("pitvisit_first/no-wrap", Replay("straight").PitVisits?[0].StretchSeconds == 16, "zelfde ronde, beide punten tussen samples");
            c("pitvisit_first/median", Replay("outlier").PitVisits?[0].StretchSeconds == 16, "één trage passage bepaalt niet de mediaan");
            c("pitvisit_first/fast", Replay("fast").PitVisits?[0].StretchSeconds == 8, "500 ms meetinterval");
            c("pitvisit_first/shift", Replay("shift").PitVisits?[0].StretchSeconds == 15.7, "deze uitrit, niet een vast pitpunt");
            foreach (var fault in new[] { "two", "invalid", "unknown", "yellow", "caution", "incident", "jump", "reverse", "gap",
                "counter", "stale", "tow", "driver", "car", "track", "config", "session", "transport", "interrupt", "pit", "stopped", "phase",
                "retention", "late-invalid", "no-flags", "invalid-time", "wrong-time", "no-time" })
            {
                var gross = Replay(fault).PitVisits?[0];
                c("pitvisit_first/" + fault, gross?.LaneSeconds == 50 && gross.StretchSeconds == null, "geen onbetrouwbare stretch");
            }
            foreach (var fault in new[] { "pit-tow", "pit-driver", "pit-gap", "pit-jump", "no-id", "practice", "pit-reverse", "pit-counter" })
                c("pitvisit_first/" + fault, Replay(fault).PitVisits == null, "ongeldig bezoek gaat niet mee");
        });
        return passed;
    }

    private static TelemetryEnvelopeV3 Replay(string fault = "")
    {
        var learner = new PitVisitLearner();
        var f = V3PayloadFixtureTests.BuildRepresentativeFrame();
        f.Session.SessionType = fault == "practice" ? "Practice" : "Race";
        f.Session.ObservedSessionId = "sim-sub12345-s2";
        f.Session.StartLights = null;
        f.Session.Flags = null;
        f.Tyres = null;
        f.PitService = new V3PitService { PitServiceFlagsRaw = 0, RequiredRepairSeconds = 0, OptionalRepairSeconds = 0 };
        f.Opponents = null;
        f.Vehicle = null;
        if (fault == "no-id") f.Identity.TrackId = null;
        double time = 100;
        void Tick(int lap, double position, double speed, bool pit, string problem)
        {
            f.Sequence++;
            f.PitVisits = null;
            f.Session.SessionTimeSeconds = time + (problem == "gap" ? 5 : problem == "stale" ? -1 : 0);
            f.Session.SessionState = problem == "phase" ? "parade_laps" : "racing";
            f.Track.OnPitRoad = pit || problem == "pit";
            f.Track.LapDistancePct = position + (problem == "jump" ? .1 : problem == "reverse" ? -.015 : 0);
            f.Timing.CompletedLaps = lap + (problem == "counter" ? 2 : 0);
            f.Timing.LastLapTimeSeconds = fault == "fast" ? 50 : fault == "outlier" && lap == 1 ? 150 : 100;
            if (fault == "no-time" && lap == 2) f.Timing.LastLapTimeSeconds = null;
            if (problem == "driver") f.Identity.CurrentDriverId = "another";
            if (problem == "track") f.Identity.TrackId++;
            if (problem == "config") f.Identity.TrackConfig = "short";
            if (problem == "car") f.Identity.CarId = "other";
            if (problem == "session") f.Session.ObservedSessionId = "sim-sub12345-s3";
            if (problem == "transport") f.TransportSessionId += "x";
            if (problem == "incident") f.RaceState.Incidents++;
            if (problem == "interrupt") learner.Interrupt();
            var raw = new RawChannelReader(new { RawData = new { Telemetry = new {
                OnPitRoad = f.Track.OnPitRoad, IsOnTrackCar = true, IsOnTrack = true,
                LapDistPct = f.Track.LapDistancePct, LapCompleted = f.Timing.CompletedLaps,
                LapLastLapTime = lap == 2 && fault == "invalid-time" ? -1 : lap == 2 && fault == "wrong-time" ? 99 : f.Timing.LastLapTimeSeconds,
                PlayerCarTowTime = problem == "tow" ? 1 : 0 } } }, null);
            learner.ObserveFrame(f, raw, problem == "stopped" ? 0 : speed,
                problem == "unknown" ? (bool?)null : problem != "invalid",
                problem == "no-flags" ? (uint?)null : problem == "yellow" ? 0x104u : problem == "caution" ? 0x4000u : 0u);
        }
        int laps = fault == "two" ? 3 : fault == "retention" ? 18 : 4;
        int start = fault == "straight" ? 30 : 90;
        for (int i = 0; i <= laps * 100 + start; i++)
        {
            var invalid = (fault == "retention" && i >= 500 && i % 100 == 50) || (fault == "late-invalid" && i == 370);
            Tick(i / 100, i % 100 / 100d, 180, false, invalid ? "invalid" : i == 195 ? fault : "");
            time += fault == "fast" ? .5 : fault == "outlier" && i < 100 ? 1.5 : 1;
        }
        for (int i = 0; i <= 50; i++)
        {
            var distance = start / 100d + .005 + (i - Math.Max(0, Math.Min(10, i - 10))) * .004;
            if (i == 50 && fault == "shift") distance -= .003;
            Tick(laps + (int)distance, distance % 1, i > 10 && i <= 20 ? 0 : 60, i < 50,
                i == 25 && fault.StartsWith("pit-") ? fault.Substring(4) : "");
            time++;
        }
        return f;
    }

    /// <summary>Rijdt een groene ronde vanaf de huidige positie tot de gewenste positie.</summary>
    private static void Lap(PitVisitLearner learner, ref double time, ref double pct, double targetPct)
    {
        var steps = 0;
        while (steps++ < 240)
        {
            var remaining = targetPct - pct;
            if (remaining < 0.0) remaining += 1.0;
            if (remaining <= GreenStep) break;
            time += 1.0;
            pct += GreenStep;
            if (pct >= 1.0) pct -= 1.0;
            learner.Update(time, pct, 180.0, false);
        }
        // Laatste stapje landt exact op de doelpositie, zodat elk bezoek op
        // hetzelfde pitpunt begint en de poort niet op ruis afgaat.
        time += 1.0;
        pct = targetPct;
        learner.Update(time, pct, 180.0, false);
    }

    /// <summary>Eén pitbezoek: entry, stilstaan, doorrijden en exit — met kleine positie­stappen.</summary>
    private static PitVisitEvidence Visit(PitVisitLearner learner, ref double time, ref double pct, double stillSeconds, double movingSeconds, double movingSpeed)
    {
        // Elk bezoek legt hetzelfde stuk pitstraat af; alleen de tijdsduur verschilt.
        // Zo meet de test de poorten en niet de toevallige lengte van het bezoek.
        const double PitStretch = 0.004;
        var entry = pct;
        var step = PitStretch / movingSeconds;
        learner.Update(time, entry, 60.0, true);
        for (var i = 0; i < (int)stillSeconds; i++)
        {
            time += 1.0;
            learner.Update(time, entry + step * 0.1, 0.0, true);
        }
        for (var i = 0; i < (int)movingSeconds; i++)
        {
            time += 1.0;
            pct = entry + step * (i + 1);
            learner.Update(time, pct, movingSpeed, true);
        }
        time += 1.0;
        pct = entry + step * (movingSeconds + 1);
        return learner.Update(time, pct, 70.0, false);
    }

    private static void Try(Action<string, bool, string> check, string name, Action body)
    {
        try
        {
            body();
        }
        catch (Exception error)
        {
            check(name + "/harness", false, "HARNESS_EXCEPTION " + error.GetType().Name + ": " + error.Message);
        }
    }
}
