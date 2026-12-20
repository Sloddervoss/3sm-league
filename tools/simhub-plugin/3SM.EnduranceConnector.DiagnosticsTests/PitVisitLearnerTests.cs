using System;
using System.Linq;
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

        Try(c, "pitvisit_same_endpoint", () =>
        {
            var learner = new PitVisitLearner();
            // Bij draadprecisie vallen deze punten samen, ook over start/finish.
            foreach (var entry in new[] { .35, .999999 })
            {
                learner.Interrupt();
                learner.Update(0, entry - .001, 50, false);
                for (int i = 1; i <= 5; i++) learner.Update(i, entry, 0, true);
                var visit = learner.Update(6, (entry + .000002) % 1, 50, false);
                c("pitvisit_same_endpoint/" + entry, visit?.Skipped == "pit_lane_ends" && learner.Visits == 0,
                    "geen kalibratie uit een door V2 afgekeurd bezoek");
            }
        });

        Try(c, "pitvisit_race_only", () =>
        {
            var learner = new PitVisitLearner();
            Func<string, string, double, bool, PitVisitEvidence> tick = (type, session, time, pit) =>
                learner.ObserveRace(type, session, "imola|gp|car", time, .35 + .001 * time, 50, pit);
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

        Try(c, "pitvisit_rewind", () =>
        {
            var learner = new PitVisitLearner();
            PitVisitEvidence Pass(string session, int start)
            {
                PitVisitEvidence result = null;
                for (int i = 0; i <= 8; i++)
                    result = learner.ObserveRace("Race", session, "track", start + i, .3 + .005 * i, 50, i >= 2 && i < 8);
                return result;
            }
            c("pitvisit_rewind/first", Pass("a", 100)?.Accepted == true, "eerste bezoek");
            c("pitvisit_rewind/repeat", Pass("a", 100) == null && learner.Visits == 1, "terugspoelen levert geen tweede meting");
            learner.Interrupt();
            c("pitvisit_rewind/interrupted", Pass("a", 100) == null && learner.Visits == 1, "onderbreking wist de klokgrens niet");
            c("pitvisit_rewind/later", Pass("a", 200)?.Accepted == true && learner.Visits == 2, "nieuw bezoek na inhalen klok");
            c("pitvisit_rewind/new-session", Pass("b", 0)?.Accepted == true && learner.Visits == 3, "nieuwe sessie mag opnieuw beginnen");

            learner = new PitVisitLearner();
            const string original = "sim-sub77-s0";
            c("pitvisit_rewind/original", Pass(original, 100)?.Accepted == true, "eerste bezoek met SubSessionID");
            learner.ObserveRace("Race", "sim-event88-s0", "track", 109, .35, 50, false);
            c("pitvisit_rewind/fallback", Pass(original, 100) == null && learner.Visits == 1,
                "één tick zonder SubSessionID wist de klokgrens niet");
            c("pitvisit_rewind/resume", Pass(original, 110)?.Accepted == true && learner.Visits == 2,
                "na terugspoelen telt een nieuw bezoek weer mee");
            c("pitvisit_rewind/fresh", Pass("sim-sub78-s0", 0)?.Accepted == true && learner.Visits == 3,
                "andere SubSessionID begint met eigen klok");
            c("pitvisit_rewind/return", Pass(original, 110) == null && learner.Visits == 3,
                "ook na een ander bezoek blijft de bijgewerkte klokgrens geldig");
            c("pitvisit_rewind/independent", Pass("sim-sub78-s0", 10)?.Accepted == true && learner.Visits == 4,
                "de jongere sessie hoeft de oudere klok niet in te halen");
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
        Try(c, "pitvisit_tick", () =>
        {
            var source = System.IO.File.ReadAllText(System.IO.Path.Combine(AppContext.BaseDirectory,
                "../../../../3SM.EnduranceConnector/EnduranceConnectorPlugin.cs"));
            var sample = source.IndexOf("ObservePitTick(pluginManager, data", StringComparison.Ordinal);
            c("pitvisit_tick/wiring", sample > source.IndexOf("PublishFlags(pluginManager);", StringComparison.Ordinal)
                && sample < source.IndexOf("now - _lastQueuedMilliseconds", StringComparison.Ordinal)
                && source.Contains("_pitVisits.AttachPending(frame)"), "meten vóór interval en sendBusy, meegeven in CaptureV3");
            foreach (var problem in new[] { "idxchange", "mismatch", "fraction", "missing-index", "rowname" })
            {
                var gross = Replay(problem).PitVisits?[0];
                c("pitvisit_tick/ref-" + problem, gross?.LaneSeconds == 50 && gross.StretchSeconds == null, "geen kalibratie uit andere auto");
                c("pitvisit_tick/pit-" + problem, Replay("pit-" + problem).PitVisits == null, "geen bezoek over identiteitsbreuk");
                c("pitvisit_tick/held-" + problem, Replay("held-" + problem).PitVisits == null, "geen overdracht over identiteitsbreuk");
            }
            c("pitvisit_tick/name", Replay("name").PitVisits?[0].StretchSeconds == null, "andere naam met hetzelfde ID");
            c("pitvisit_tick/pit-name", Replay("pit-name").PitVisits == null, "naamwissel tijdens stop");
            c("pitvisit_tick/stale", Replay("frozen").PitVisits?[0].StretchSeconds == null, "oude tijd binnen tolerantie is geen bevestiging");
            c("pitvisit_tick/sentinel", Replay("sentinel").PitVisits?[0].StretchSeconds == null, "tijdelijk -1 maakt oude tijd niet nieuw");
            var missing = Replay("full-sentinel").PitVisits?[0];
            c("pitvisit_tick/full-sentinel", missing?.LaneSeconds == 50 && missing.StretchSeconds == null,
                "oude tijd na een hele ronde -1 is geen bevestiging");
            c("pitvisit_tick/cold-start", Replay("cold-start").PitVisits?[0].StretchSeconds == 16,
                "na een ronde zonder referentie leveren latere verse tijden alsnog voldoende bewijs");
            c("pitvisit_tick/fallback", Replay("fallback").PitVisits?[0].StretchSeconds == 16, "verse SimHub-tijd bij afwezige SDK-tijd");
            c("pitvisit_tick/switch", Replay("switch").PitVisits?[0].StretchSeconds == null, "bronwisseling is geen verversing");
            c("pitvisit_tick/late", Replay("late").PitVisits?[0].StretchSeconds == null, "update buiten bevestigingsvenster");
            c("pitvisit_tick/delayed", Replay("delayed").PitVisits?[0].StretchSeconds == 16, "verse tijd na twee samples");
            var held = Replay("held").PitVisits;
            c("pitvisit_tick/held", held?.Count == 1 && held[0].StretchSeconds == 8 && held[0].LaneSeconds == 50,
                "ongelijke ticks, ongeldige voorronde, 3 s geen upload rond uitrit");
            c("pitvisit_tick/brief-yellow", Replay("brief-yellow").PitVisits?[0].StretchSeconds == null, "één gele tick tussen uploads");
            foreach (var problem in new[] { "name", "session", "transport", "config", "driver", "car", "track", "yellow", "interrupt", "frame", "expired" })
                c("pitvisit_tick/held-" + problem, Replay("held-" + problem).PitVisits == null, "geen overdracht na wissel");
        });
        Try(c, "pitvisit_delivery", () =>
        {
            var source = System.IO.File.ReadAllText(System.IO.Path.Combine(AppContext.BaseDirectory,
                "../../../../3SM.EnduranceConnector/EnduranceConnectorPlugin.cs"));
            c("pitvisit_delivery/wiring", source.Contains("new PitVisitDelivery(") && source.Contains(".Enqueue(bindingKey, body)")
                && source.Contains("_measurementPipeline.SegmentId") && source.Contains(".ObserveResponse(")
                && source.Contains("_visitDelivery.Pump()") && source.Contains("_visitDelivery.Dispose()"), "werkelijke pluginroute");
            var pair = new ObservationPairingBinding("AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA", "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", 3, true);
            c("pitvisit_delivery/key", PitVisitTick.Key(pair) == "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb/3"
                && PitVisitTick.Key(new ObservationPairingBinding(pair.CaptureDeviceId, pair.CaptureOwnerUserId, 3, false)) == null, "alleen bekende generatie");
            var bodies = new System.Collections.Generic.List<string>();
            PitVisitEvidence stop = null;
            var frame = Replay("", bodies.Add, e => stop = e);
            c("pitvisit_delivery/route", bodies.Count == 1 && frame.PitVisits == null && stop?.LaneSeconds == 50,
                "eenmaal op uitrit, stopbewijs blijft beschikbaar zonder legacykopie");
            var json = bodies[0];
            var body = MeasurementJson.Deserialize<PitVisitBody>(json);
            c("pitvisit_delivery/edges", body.entry.capturedAt == "2026-10-31T09:14:10.123456Z" && body.exit.capturedAt == "2026-10-31T09:15:00.123456Z"
                && body.entry.sessionTimeSeconds == 591 && body.exit.sessionTimeSeconds == 641 && body.entry.onPitRoad && !body.exit.onPitRoad
                && body.entry.lapDistancePct == .905 && body.exit.lapDistancePct == .065 && body.stretchSeconds == 16 && body.standingSeconds == 10,
                "oorspronkelijke UTC, simtijd, positie en gemeten duur");
            c("pitvisit_delivery/schema", MeasurementJson.DeserializeDictionary(json).Count == 24 && json.Contains("\"skipped\":null")
                && json.Contains("\"jumped\":false") && json.Contains("\"isStartSequence\":false") && json.Contains("\"onPitRoad\":false")
                && !json.Contains("Name") && body.policyUpdatedAt == "2026-10-30T00:00:00.123456Z" && body.visitUid[14] == '4', "expliciete null en false");
            System.IO.File.WriteAllText(System.IO.Path.Combine(AppContext.BaseDirectory, "pit-visit-v1.json"), json);
            foreach (var problem in new[] { "binding", "epoch", "segment", "lost-segment", "policy", "stale-policy", "deny", "start", "unknown-start",
                "no-flags", "driver", "tow", "transport", "session", "idxchange", "interrupt", "jump", "counter", "gap", "lost-utc", "config" })
            {
                bodies.Clear();
                var invalid = Replay("pit-" + problem, bodies.Add);
                c("pitvisit_delivery/" + problem, bodies.Count == 0 && invalid.PitVisits == null, "contextbreuk, geen downgrade");
            }
            bodies.Clear();
            c("pitvisit_delivery/legacy", Replay("old", bodies.Add).PitVisits?[0].LaneSeconds == 50 && bodies.Count == 0, ".11 zonder capability");
            c("pitvisit_delivery/no-retro", Replay("upgrade", bodies.Add).PitVisits?[0].LaneSeconds == 50 && bodies.Count == 0, "geen conversie na inrit");
            bodies.Clear();
            Replay("consent", bodies.Add);
            c("pitvisit_delivery/no-traces", bodies.Count == 1 && bodies[0].Contains("\"stretchSeconds\":null"), "geen materiaal van voor toestemming");
            bodies.Clear();
            Replay("held-driver", bodies.Add);
            c("pitvisit_delivery/closed", bodies.Count == 1 && !bodies[0].Contains("another"), "na uitrit geen verrijking uit nieuw frame");
            bodies.Clear();
            stop = null;
            var downgraded = Replay("held-deny", bodies.Add, e => stop = e);
            c("pitvisit_delivery/closed-downgrade", bodies.Count == 1 && downgraded.PitVisits == null && stop?.Dedicated == true,
                "capabilityverlies na uitrit maakt geen tweede route en wist het stopbewijs niet");
            foreach (var problem in new[] { "future-grant", "bad-grant", "weak-session", "no-segment", "frozen-utc" })
            {
                bodies.Clear();
                var invalid = Replay(problem, bodies.Add);
                c("pitvisit_delivery/" + problem, bodies.Count == 0 && invalid.PitVisits == null, "geen aannames over ontbrekend bewijs");
            }
        });
        Try(c, "pitwait", () => VisitParts(c));
        Try(c, "pitcaller", () => GateReplay(c));
        return passed;
    }

    private sealed class ParentAck : System.Net.Http.HttpMessageHandler
    {
        internal string Body;
        protected override async System.Threading.Tasks.Task<System.Net.Http.HttpResponseMessage> SendAsync(
            System.Net.Http.HttpRequestMessage request, System.Threading.CancellationToken cancellation)
        {
            Body = await request.Content.ReadAsStringAsync();
            var parent = MeasurementJson.Deserialize<PitVisitBody>(Body);
            return new System.Net.Http.HttpResponseMessage(System.Net.HttpStatusCode.OK) {
                Content = new System.Net.Http.StringContent(System.Text.Json.JsonSerializer.Serialize(new {
                    stored = true, parent.visitUid, revision = 1, result = "inserted" })) };
        }
    }

    // Same physical position on the SDK and SimHub sides, including the stop.
    private static IrSdkImage GateImage(int ms, int lap, float pct, bool pit, bool still, string mode)
    {
        var fields = new System.Collections.Generic.List<(string name, int type, byte[] bytes)>();
        void Int(string name, int value) => fields.Add((name, IrSdkImage.TypeInt, BitConverter.GetBytes(value)));
        void Flag(string name, bool value) => fields.Add((name, IrSdkImage.TypeBool, BitConverter.GetBytes(value)));
        Int("Lap", lap + 1); Int("LapCompleted", lap); Int("SessionUniqueID", 42); Int("SessionNum", 3);
        Int("PlayerTrackSurface", still ? 1 : pit ? 2 : 3); Int("SessionState", 4);
        Int("PlayerCarMyIncidentCount", 0); Int("PlayerCarIdx", 0);
        Int("TrackWetness", mode == "wet" ? 4 : 1);
        Flag("IsOnTrack", true); Flag("IsOnTrackCar", true); Flag("OnPitRoad", pit); Flag("PlayerCarInPitStall", still);
        fields.Add(("PlayerCarTowTime", IrSdkImage.TypeFloat, BitConverter.GetBytes(mode == "tow" ? 1f : 0f)));
        fields.Add(("SessionTime", IrSdkImage.TypeDouble, BitConverter.GetBytes(ms / 1000d)));
        fields.Add(("SessionFlags", IrSdkImage.TypeBitField, BitConverter.GetBytes(mode == "caution" ? 0x104 : 4)));
        fields.Add(("LapDistPct", IrSdkImage.TypeFloat, BitConverter.GetBytes(pct)));
        var surface = Enumerable.Repeat(-1, 64).ToArray(); surface[0] = still ? 1 : pit ? 2 : 3;
        var positions = Enumerable.Repeat(-1f, 64).ToArray(); positions[0] = pct;
        if (mode == "traffic") { surface[1] = 3; positions[1] = (pct + .001f) % 1; }
        fields.Add(("CarIdxTrackSurface", IrSdkImage.TypeInt, surface.SelectMany(BitConverter.GetBytes).ToArray()));
        fields.Add(("CarIdxLapDistPct", IrSdkImage.TypeFloat, positions.SelectMany(BitConverter.GetBytes).ToArray()));
        int data = IrSdkImage.HeaderSize + fields.Count * IrSdkImage.VariableHeaderSize, size = fields.Sum(f => f.bytes.Length);
        var bytes = new byte[data + size];
        void Put(int pos, int v) => BitConverter.GetBytes(v).CopyTo(bytes, pos);
        Put(0, 2); Put(4, 1); Put(8, 60); Put(24, fields.Count); Put(28, IrSdkImage.HeaderSize);
        Put(32, 1); Put(36, size); Put(48, ms / 100 * 6); Put(52, data);
        int offset = 0, header = IrSdkImage.HeaderSize;
        foreach (var field in fields)
        {
            Put(header, field.type); Put(header + 4, offset); Put(header + 8, field.bytes.Length / IrSdkImage.SizeOf(field.type));
            System.Text.Encoding.ASCII.GetBytes(field.name).CopyTo(bytes, header + 16);
            field.bytes.CopyTo(bytes, data + offset); offset += field.bytes.Length; header += IrSdkImage.VariableHeaderSize;
        }
        return IrSdkImage.Parse(bytes, bytes.Length);
    }

    // Named fixture: generic anonymous reflection keys otherwise dominate allocations.
    private sealed record Snapshot(Raw RawData);
    private sealed record Raw(Session SessionData, Channels Telemetry);
    private sealed record Session(Driver DriverInfo);
    private sealed record Driver(int DriverCarIdx);
    private sealed record Channels(int PlayerCarIdx, bool IsOnTrackCar, bool IsOnTrack, int PlayerCarTowTime,
        bool OnPitRoad, int LapCompleted, double LapDistPct, double LapLastLapTime, int TrackWetness);

    private static void GateReplay(Action<string, bool, string> check)
    {
        var source = System.IO.File.ReadAllText(System.IO.Path.Combine(AppContext.BaseDirectory,
            "../../../../3SM.EnduranceConnector/EnduranceConnectorPlugin.cs"));
        check("pitcaller/wiring", source.Contains("_pitVisits.ObserveTick(") && source.Contains("tick, capture)")
            && source.Contains("_visitSdk = PitGateSdk.Read(sdk)") && source.Contains("_visitSample = observed;")
            && source.Contains("OfferSupplement(capture.Stop)") && source.Contains("OfferSupplement(capture.Gate)")
            && source.Contains("new PitVisitCapture(_visitSample") && !source.Contains("_measurementPipeline.Sampler.InterruptLine()")
            && source.Split("_measurementPipeline.Observe(null)").Length == 3, "caller en beide korte onderbrekingen");
        const string device = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", owner = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
        const string key = device + "/" + owner + "/1", policy = "2026-10-30T00:00:00.123456Z";
        var grant = System.Text.Json.JsonSerializer.Serialize(new { accepted = true, observation = new { enabled = true, available = true, mode = "on",
            policy = new { captureAllowed = true, policyVersion = 1 }, identity = new { deviceId = device, ownerUserId = owner }, pitVisitsV1 = new { policyUpdatedAt = policy } } });
        var start = new DateTime(2026, 10, 31, 10, 0, 0, DateTimeKind.Utc).AddTicks(1234567);
        var limits = new PitVisitTick { Binding = key, Segment = "seg-0123456789ab", Version = "0.8.0.0",
            PolicyTime = policy, PolicyVersion = 1, StartSequence = false, Utc = start };
        var identity = V3PayloadFixtureTests.BuildRepresentativeFrame().Identity;
        bool ValidRace(string race) => limits.Valid("simhub-0123456789abcdef0123456789abcdef",
            new V3Session { SessionType = "Race", SessionTimeSeconds = 1, ObservedSessionId = race }, identity);
        foreach (var prefix in new[] { "sim-uid", "sim-sub", "sim-event" })
            check("pitcaller/range-" + prefix, ValidRace(prefix + "2147483647-s1000") && !ValidRace(prefix + "2147483648-s0")
                && !ValidRace(prefix + "1-s1001") && !ValidRace(prefix + "01-s3"), "session bounds");
        // A host can evict every shared regex between callbacks. No parsing
        // machinery should need rebuilding to check the next live identity.
        const string transport = "simhub-0123456789abcdef0123456789abcdef";
        var raceSession = new V3Session { SessionType = "Race", SessionTimeSeconds = 1, ObservedSessionId = "sim-sub11-s3" };
        int cacheSize = System.Text.RegularExpressions.Regex.CacheSize;
        try
        {
            System.Text.RegularExpressions.Regex.CacheSize = 0;
            long beforeValidation = GC.GetAllocatedBytesForCurrentThread();
            bool admitted = limits.Valid(transport, raceSession, identity);
            long validationBytes = GC.GetAllocatedBytesForCurrentThread() - beforeValidation;
            check("pitcaller/validation", admitted && validationBytes < 1024, "validation bytes " + validationBytes);
        }
        finally { System.Text.RegularExpressions.Regex.CacheSize = cacheSize; }
        check("pitcaller/transport", !limits.Valid(transport + "\n", raceSession, identity)
            && !limits.Valid(transport.Replace('a', 'A'), raceSession, identity), "exact lower hex");
        var changed = limits.Snapshot();
        changed.Segment = "seg-0123456789aG";
        check("pitcaller/segment", !changed.Valid(transport, raceSession, identity), "exact segment");
        changed.Segment = limits.Segment;
        changed.Version = "00000.99999.0.1";
        check("pitcaller/version-width", changed.Valid(transport, raceSession, identity), "four decimal groups");
        foreach (var bad in new[] { "1.2.3", "1.2.3.4.", "1..2.3", "1.2.３.4", "1.2.3.000000" })
        {
            changed.Version = bad;
            check("pitcaller/version-" + bad, !changed.Valid(transport, raceSession, identity), "strict version");
        }
        foreach (var bad in new[] { "sim-uid0-s0", "sim-sub1-s00", "sim-event1-s0100", "sim-event1-s1000\n", "sim-sub1-s", "sim-uid1-s٣" })
            check("pitcaller/race-" + bad.Trim(), !ValidRace(bad), "strict session");
        // Change policy and UTC independently on the same tick object. Keep
        // platform-specific ParseExact behavior even outside canonical wire text.
        changed.Version = limits.Version;
        changed.Utc = new DateTime(2024, 2, 29, 23, 59, 59, DateTimeKind.Utc).AddTicks(1234560);
        foreach (var stamp in new[] { "2024-02-29T23:59:59.123456Z", "2024-02-29T23:59:59.123457Z",
            "2023-02-29T12:00:00.000000Z", "0001-01-01T00:00:00.000000Z", "0000-01-01T00:00:00.000000Z",
            "2022-10-10T24:00:00.000000Z", "2022-10-10T10:60:00.000000Z", "2016-12-31T23:59:60.000000Z",
            "2022-10-10T10:00:00.00000xZ", "2022-10-10T10:00:00.000000Z\0", "2022-10-10T10:00:00.000000z", null })
        {
            changed.PolicyTime = stamp;
            bool expected = DateTime.TryParseExact(stamp, PitVisitTick.Stamp, System.Globalization.CultureInfo.InvariantCulture,
                System.Globalization.DateTimeStyles.AssumeUniversal | System.Globalization.DateTimeStyles.AdjustToUniversal,
                out var parsed) && parsed <= changed.Utc;
            check("pitcaller/policy-" + stamp?.TrimEnd('\0'), changed.Valid(transport, raceSession, identity) == expected, "policy time");
        }
        changed.PolicyTime = "2024-02-29T23:59:59.123456Z";
        changed.Utc = changed.Utc.AddTicks(-1);
        check("pitcaller/future-policy", !changed.Valid(transport, raceSession, identity), "one tick before grant");
        foreach (var mode in new[] { "ok", "traffic", "no-grant", "failed", "epoch", "gap", "interrupt", "tow", "wet", "clock", "driver", "no-sdk", "caution", "revoked", "late-grant", "counter", "counter-repeat", "sdk-clock",
            "early", "sdkback", "reverse", "shift", "partial", "conflict", "unknown-service", "drive", "drive-conflict", "direct-time" })
        {
            var dir = System.IO.Path.Combine(System.IO.Path.GetTempPath(), Guid.NewGuid().ToString("N"));
            try
            {
                var relay = new ParentAck();
                var box = LegacyFixture.Open(System.IO.Path.Combine(dir, "outbox.json"));
                var pipeline = new MeasurementPipeline(box, new MeasurementIdFactory(),
                    new SamplerOptions { ObservationCaptureEnabled = true }, lap => true);
                var learner = new PitVisitLearner();
                var f = V3PayloadFixtureTests.BuildRepresentativeFrame();
                f.TransportSessionId = "simhub-0123456789abcdef0123456789abcdef";
                f.Session = new V3Session { SessionType = "Race", SessionState = "racing", IsInCar = true, ObservedSessionId = "sim-sub11-s3" };
                var now = start;
                using var journal = new PitVisitDelivery(dir, relay, () => (long)(now - start).TotalMilliseconds, () => now);
                journal.UpdateAuthority(key, true, "https://relay.invalid/functions/v1/simhub-ingest-v3", Guid.NewGuid().ToString("N"));
                PitVisitSupplement stop = null, gate = null;
                bool acked = false;
                // Five normal laps; a stop across the line and enough run-out to cross B.
                bool veto = mode is "early" or "sdkback";
                bool uncertain = mode is "partial" or "conflict" or "unknown-service" or "drive-conflict";
                bool rolling = mode is "drive" or "drive-conflict";
                bool full = veto || uncertain || rolling || mode is "ok" or "traffic" or "shift" or "reverse";
                for (int i = full ? 0 : 5900; i <= 6080; ++i)
                {
                    bool pulse = i == 6062;
                    bool pit = i >= 5950 && i < 6060;
                    bool still = !rolling && i > 5980 && i <= 5990;
                    int motion = rolling ? i : i - Math.Clamp(i - 5980, 0, 10), lap = motion / 1000;
                    int ms = i * 100 + 31;
                    now = start.AddMilliseconds(ms);
                    if (mode != "no-grant" && i % 100 == 0 && (mode != "late-grant" || i >= 6000)
                        || mode == "late-grant" && i == 5945) journal.ObserveResponse(key, grant);
                    if (mode == "revoked" && pulse) journal.ObserveResponse(key, null);
                    if ((mode == "counter" || mode == "counter-repeat") && i == 6010) lap--;
                    var position = (motion % 1000 + .31) / 1000;
                    var direct = position;
                    if (mode == "reverse" && i == 6069 || mode == "sdkback" && i == 1940) direct -= .004;
                    if (mode == "shift") position += .004 * Math.Clamp((12 - Math.Abs(i - 5936)) / 8d, 0, 1)
                        - .004 * Math.Clamp((12 - Math.Abs(i - 6074)) / 8d, 0, 1);
                    bool inStall = still || mode == "unknown-service" && i == 5980;
                    var sdk = GateImage(mode == "direct-time" ? ms + 10 : ms, lap, (float)direct, pit,
                        inStall && mode != "conflict" || mode == "drive-conflict" && i == 5985,
                        mode == "early" && i == 1500 ? "caution" : pulse || mode == "traffic" && i < 5000 ? mode : "");
                    var s = new TelemetrySample { SdkTick = sdk.TickCount, SessionTimeSeconds = ms / 1000d, LapNumber = lap + 1,
                        ObservedAtUtc = now, CurrentDriverId = f.Identity.CurrentDriverId, CurrentDriverName = "A", LineV1Enabled = true,
                        ObservationPairingBinding = new ObservationPairingBinding(device, owner, 1, true),
                        ObservationLapContext = new ObservationLapContext(f.Identity.CarId, f.Identity.TrackId, "Track", f.Identity.TrackConfig, 42, 3),
                        ObservedSessionId = f.Session.ObservedSessionId, ObservationSchemaVersion = 2, OnPitRoad = pit, InPitStall = inStall, TrackTempC = 30 };
                    var raw = new RawChannelReader(new Snapshot(new Raw(new Session(new Driver(0)),
                        new Channels(0, true, true, 0, pit, lap, position, 100 + lap * .001,
                            pulse && mode == "wet" ? 4 : 1))), null);
                    IrSdkImage.PopulateResetEvidence(s, sdk);
                    IrSdkImage.PopulateLineEvidence(s, sdk, "Race", true, lap, raw, "A");
                    f.Session.SessionTimeSeconds = s.SessionTimeSeconds;
                    f.Track.OnPitRoad = pit;
                    if (pulse && mode == "interrupt") learner.Interrupt();
                    if (pulse && mode == "driver") f.Identity.CurrentDriverId = "different";
                    if (pulse && mode == "gap") s.SdkTick = null;
                    if (pulse && mode == "sdk-clock") s.ResetSourceTime -= 1;
                    if (mode == "partial" && still && i > 5982) s.InPitStall = null;
                    pipeline.Observe(s);
                    var tick = new PitVisitTick { Binding = key, Segment = s.SegmentId, StartSequence = false, Version = "0.8.0.0",
                        AuthorityEpoch = pulse && mode == "epoch" ? 2 : 1, PolicyTime = journal.PolicyUpdatedAt, PolicyVersion = journal.PolicyVersion,
                        Utc = pulse && mode == "clock" ? now.AddSeconds(-1) : now, InPitStall = s.InPitStall,
                        FuelLitres = mode == "partial" ? null : rolling || mode == "unknown-service" || i < 5990 ? 20 : 25 };
                    var capture = new PitVisitCapture(s, mode == "no-sdk" ? null : PitGateSdk.Read(sdk), body => mode != "failed" && journal.Enqueue(key, body));
                    var beforeTick = GC.GetAllocatedBytesForCurrentThread();
                    learner.ObserveTick(f.TransportSessionId, f.Identity, f.Session, raw, still ? 0 : 80, true, 4, 0, null, "A", tick, capture);
                    if (mode == "ok" && i == 3456)
                    {
                        var bytes = GC.GetAllocatedBytesForCurrentThread() - beforeTick;
                        check("pitcaller/steady", bytes < 4096, "steady learner bytes " + bytes);
                    }
                    if (mode == "counter-repeat" && i == 6010)
                    {
                        tick.Utc = now.AddMilliseconds(10);
                        var repeat = new PitVisitCapture(s, PitGateSdk.Read(sdk), body => journal.Enqueue(key, body));
                        check("pitlag/gate-repeat", learner.ObserveTick(f.TransportSessionId, f.Identity, f.Session, raw, 80, true, 4, 0, null, "A", tick, repeat) == null
                            && repeat.Stop == null && repeat.Gate == null && journal.Pending == 0, "geen vroege overdracht");
                    }
                    if (capture.Stop != null)
                    {
                        if (i != 6060 || stop != null || journal.Pending != 1) throw new Exception("stop timing");
                        stop = capture.Stop;
                        var pending = learner.AttachPending(f);
                        journal.Pump(); journal.Work.Wait();
                        acked = journal.Pending == 0 && relay.Body == stop.ParentJson && pending?.VisitUid == stop.VisitUid && f.PitVisits == null;
                    }
                    if (capture.Gate != null)
                    {
                        if (gate != null || !acked || i <= 6060) throw new Exception("gate timing");
                        gate = capture.Gate;
                    }
                }
                bool saved = mode != "no-grant" && mode != "failed";
                check("pitcaller/stop-" + mode, saved ? acked && (mode == "partial"
                    ? stop.FuelBeforeLitres == null && stop.FuelAfterLitres == null && stop.UnknownStandingSeconds == .9
                    : stop.FuelBeforeLitres == 20 && stop.FuelAfterLitres == (rolling || mode == "unknown-service" ? 20 : 25)) : stop == null, "F2 ACK en peilen");
                if (mode == "ok")
                {
                    var first = PitFactWire.FromSupplement(stop, start, 0, limits.Version);
                    long before = GC.GetAllocatedBytesForCurrentThread();
                    var second = PitFactWire.FromSupplement(gate, start, 0, limits.Version);
                    long bytes = GC.GetAllocatedBytesForCurrentThread() - before;
                    check("pitcaller/shared-parent-" + bytes, first is PitFactWire.Stop && second is PitFactWire.Gate && bytes < 4096,
                        "stop en gate delen uitsluitend bevroren oudergegevens");
                    check("pitcaller/recheck-origin", PitFactWire.FromSupplement(gate, now, 0, limits.Version) == null
                        && PitFactWire.FromSupplement(gate, start, 600, limits.Version) == null
                        && PitFactWire.FromSupplement(gate, start, 0, "0.8.0.1") == null, "nieuwe grenzen ook na stop");
                }
                var g = gate?.Result;
                if (mode == "direct-time")
                {
                    using var parent = System.Text.Json.JsonDocument.Parse(relay.Body);
                    check("pitcaller/direct-time", g != null && g.A.Lo.Seconds == 593.941 && g.B.Hi.Seconds == 607.041
                        && parent.RootElement.GetProperty("entry").GetProperty("sessionTimeSeconds").GetDouble() == 595.031,
                        "SDK-klok voor passage, ruwe klok voor ouder");
                    continue;
                }
                if (uncertain || rolling || veto)
                {
                    check("pitcaller/gate-" + mode, g != null && gate.ParentJson == relay.Body && g.GrossSeconds == 11 && g.NetMedianSeconds == null
                        && (mode != "unknown-service" || stop.StallStandingSeconds == 1 && stop.UnknownStandingSeconds == 0)
                        && (veto ? g.ReferenceCount == 2 && g.NormalSegmentSeconds == null && g.PairCount == 0
                            : g.ReferenceCount == 3 && (uncertain ? g.PairCount == 0 && g.Service != PitGateService.Stop
                                : g.PairCount == 1 && g.Service == PitGateService.DriveThrough)), "alleen schone ronden en bewezen cohort");
                    continue;
                }
                check("pitcaller/gate-" + mode, mode == "ok" || mode == "traffic" || mode == "counter" || mode == "counter-repeat" ? g != null && gate.ParentJson == relay.Body
                    && g.VisitUid.ToString("D") == stop.VisitUid && g.Provisional && g.NetMedianSeconds == null
                    && (mode != "ok" ? g.NormalSegmentSeconds == null : g.ReferenceCount >= 3 && Math.Abs(g.PitSegmentSeconds - g.NormalSegmentSeconds.Value - 1) < .001)
                    && g.A.Lo.Utc == start.AddMilliseconds(593931) && g.A.Lo.Seconds == 593.931 && g.A.Lo.Pct == .93931f
                    && g.A.Hi.Utc == start.AddMilliseconds(594031) && g.A.Hi.Seconds == 594.031 && g.A.Hi.Pct == .94031f
                    && g.B.Lo.Utc == start.AddMilliseconds(606931) && g.B.Lo.Seconds == 606.931 && g.B.Lo.Pct == .05931f
                    && g.B.Hi.Utc == start.AddMilliseconds(607031) && g.B.Hi.Seconds == 607.031 && g.B.Hi.Pct == .06031f : gate == null,
                    g == null ? "geen gate" : $"na ACK A={g.APct} B={g.BPct} bruto={g.GrossSeconds:F3} segment={g.PitSegmentSeconds:F3} normaal={g.NormalSegmentSeconds:F3} n={g.ReferenceCount}");
            }
            finally { if (System.IO.Directory.Exists(dir)) System.IO.Directory.Delete(dir, true); }
        }
    }

    private static void VisitParts(Action<string, bool, string> check)
    {
        const string device = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", owner = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
        const string key = device + "/" + owner + "/1", policy = "2026-10-30T00:00:00.123456Z";
        var utc = new DateTime(2026, 10, 31, 10, 0, 0, DateTimeKind.Utc);
        var bodies = new System.Collections.Generic.List<string>();
        PitVisitEvidence Run(string mode, int wrap = 25)
        {
            bodies.Clear();
            var learner = new PitVisitLearner();
            var frame = V3PayloadFixtureTests.BuildRepresentativeFrame();
            frame.TransportSessionId = "simhub-0123456789abcdef0123456789abcdef";
            frame.Session = new V3Session { SessionType = "Race", SessionState = "racing", IsInCar = true, ObservedSessionId = "sim-sub12345-s2" };
            bool rolling = mode.StartsWith("drive");
            for (int i = 0; i <= 42; ++i)
            {
                bool pit = i >= 1 && i < 41;
                bool still = mode == "frozen" || !rolling && i >= 10 && i < 20;
                int Motion(int n) => n - (rolling ? 0 : Math.Clamp(n - 9, 0, 10));
                double pos = (1.0005 + .001 * (Motion(i) - Motion(wrap))) % 1;
                int lap = i < wrap || (i == wrap && mode != "sync" && mode != "frozen") || (i == wrap + 1 && mode == "late") ? 5 : 6;
                if (i == wrap + 1 && mode == "jump") lap++;
                if (i == wrap + 1 && mode == "swap") frame.Identity.CurrentDriverId = "new";
                if (i == wrap + 1 && mode == "reverse") pos = .0001;
                frame.Session.SessionTimeSeconds = 100 + i * .1 + (mode == "gap" && i > wrap ? .5 : 0);
                if (mode == "drive-gap" && i >= 15) frame.Session.SessionTimeSeconds += .4;
                frame.Track.OnPitRoad = pit;
                var raw = new RawChannelReader(new { RawData = new { SessionData = new { DriverInfo = new { DriverCarIdx = 1 } }, Telemetry = new {
                    PlayerCarIdx = 1, OnPitRoad = pit, IsOnTrackCar = true, IsOnTrack = true, LapDistPct = pos, LapCompleted = lap, PlayerCarTowTime = 0 } } }, null);
                var tick = new PitVisitTick { Binding = key, Segment = "seg-0123456789ab", Version = "0.8.0.0", StartSequence = false,
                    PolicyVersion = 1, PolicyTime = policy, Utc = utc.AddMilliseconds(i * 100),
                    InPitStall = mode == "unknown" || mode == "drive-missing" && i == 16 ? null : mode == "drive-conflict" && i == 16 || still && i >= 14,
                    FuelLitres = i == 1 ? 20 : i == 41 ? (mode == "missing" ? null : mode == "invalid" ? double.NaN : rolling ? 20 : 24) : 33 };
                if (mode == "no-entry" && i == 1) tick.FuelLitres = null;
                if (mode == "drive-gain" && i == 41) tick.FuelLitres = 30;
                if (mode == "drive-no-entry" && i == 1 || mode == "drive-no-exit" && i == 41) tick.FuelLitres = null;
                if (mode == "drive-frozen" && i > 1 && pit) still = true;
                if (mode == "confirm-timeout" && i > wrap) tick.Utc = tick.Utc.AddSeconds(2);
                if (mode == "epoch" && i == wrap + 1) tick.AuthorityEpoch++;
                var json = learner.ObserveTick(frame.TransportSessionId, frame.Identity, frame.Session, raw, still ? 0 : 50, true, 32, 0, null, "A", tick);
                if (json != null) bodies.Add(json);
                if (i == wrap && mode.StartsWith("repeat"))
                {
                    if (mode == "repeat-fuel") tick.FuelLitres++;
                    if (mode == "repeat-stall") tick.InPitStall = true;
                    if (mode == "repeat-epoch") tick.AuthorityEpoch++;
                    for (int n = 0; n < (mode == "repeat-limit" ? 100 : 2); n++)
                    {
                        tick.Utc = tick.Utc.AddMilliseconds(mode == "repeat-timeout" ? 600 : 1);
                        var duplicate = learner.ObserveTick(frame.TransportSessionId, frame.Identity, frame.Session, raw,
                            mode == "repeat-speed" ? 51 : 50, mode != "repeat-valid", mode == "repeat-flags" ? 4u : 32u, 0, null, "A", tick);
                        if (duplicate != null || learner.AttachPending(frame) != null) throw new Exception("premature repeat");
                        if (mode == "repeat-epoch") tick.AuthorityEpoch = 0;
                    }
                }
                if (i == wrap && mode != "sync" && (learner.Visits != 0 || bodies.Count != 0)) throw new Exception("premature visit");
            }
            var result = learner.AttachPending(frame);
            if (learner.AttachPending(frame) != null || frame.PitVisits != null || learner.Visits != bodies.Count) throw new Exception("duplicate route");
            return result;
        }
        var stop = Run("sync");
        check("pitwait/parts", stop?.LaneSeconds == 4 && stop.StandingSeconds == 1 && stop.WaitingSeconds == .4 && stop.StallStandingSeconds == .5
            && stop.UnknownStandingSeconds == .1 && stop.FuelDeltaLitres == 4 && stop.DriveThrough == false && stop.StretchSeconds == null, "overgang onbekend; netto peilverschil");
        foreach (var mode in new[] { "missing", "invalid" })
        {
            stop = Run(mode);
            check("pitwait/" + mode, stop?.LaneSeconds == 4 && stop.FuelDeltaLitres == null && stop.FuelAfterLitres == null, "geen laatste peil hergebruiken");
        }
        check("pitwait/drive", Run("drive") is { DriveThrough: true, FuelDeltaLitres: 0, StandingSeconds: 0 }, "doorrit met dekking");
        foreach (var mode in new[] { "drive-no-entry", "drive-no-exit" })
            check("pitlag/" + mode, Run(mode) is { DriveThrough: null, FuelDeltaLitres: null, LaneSeconds: 4 }, "onbekende serviceklasse");
        foreach (var mode in new[] { "drive-frozen", "repeat-speed", "repeat-valid", "repeat-flags", "repeat-stall", "repeat-fuel", "repeat-epoch", "repeat-limit", "repeat-timeout", "confirm-timeout" })
            check("pitlag/" + mode, Run(mode, 41) == null && bodies.Count == 0, "geen conflicterend bewijs");
        foreach (int wrap in new[] { 1, 25, 41 })
        {
            var repeated = Run("repeat", wrap);
            check("pitlag/repeat-" + wrap, repeated is { LaneSeconds: 4, StandingSeconds: 1, FuelDeltaLitres: 4 }
                && repeated.ExitUtc == utc.AddMilliseconds(4100) && bodies.Count == 1
                && MeasurementJson.Deserialize<PitVisitBody>(bodies[0]).visitUid == repeated.VisitUid, "eerste flank en één UID");
        }
        check("pitwait/no-entry", Run("no-entry") is { FuelBeforeLitres: null, FuelAfterLitres: 24, FuelDeltaLitres: null }, "geen startpeil");
        check("pitwait/unknown", Run("unknown") is { UnknownStandingSeconds: 1, StallStandingSeconds: 0, WaitingSeconds: 0 }, "geen vakbewijs");
        check("pitwait/drive-gap", Run("drive-gap") is { DriveThrough: null, LaneSeconds: 4.4 }, "geen doorrit bij meetgat");
        check("pitwait/drive-gain", Run("drive-gain") is { DriveThrough: null, FuelDeltaLitres: 10 }, "peilstijging strijdig met doorrit");
        foreach (var mode in new[] { "drive-missing", "drive-conflict" })
            check("pitwait/" + mode, Run(mode) is { DriveThrough: null, LaneSeconds: 4 }, "geen doorritclaim");
        foreach (var mode in new[] { "late", "gap", "jump", "swap", "reverse", "epoch", "frozen" })
            check("pitwait/" + mode, Run(mode) == null && bodies.Count == 0, "geen bewijs bij twijfel");
        foreach (int wrap in new[] { 1, 25, 41 })
        {
            stop = Run("delay", wrap);
            var body = MeasurementJson.Deserialize<PitVisitBody>(bodies.Single());
            check("pitwait/edge-" + wrap, stop?.VisitUid == body.visitUid && Guid.Parse(body.visitUid).ToString("D")[14] == '4'
                && body.entry.capturedAt == "2026-10-31T10:00:00.100000Z" && body.exit.capturedAt == "2026-10-31T10:00:04.100000Z"
                && body.entry.sessionTimeSeconds == 100.1 && body.exit.sessionTimeSeconds == 104.1 && stop.FuelDeltaLitres == 4
                && body.laneSeconds == 4 && MeasurementJson.DeserializeDictionary(bodies[0]).Count == 24, "oorspronkelijke flank, geen wirewijziging");
        }
        var dir = System.IO.Path.Combine(System.IO.Path.GetTempPath(), Guid.NewGuid().ToString("N"));
        var grant = System.Text.Json.JsonSerializer.Serialize(new { accepted = true, observation = new { enabled = true, available = true, mode = "on",
            policy = new { captureAllowed = true, policyVersion = 1 }, identity = new { deviceId = device, ownerUserId = owner }, pitVisitsV1 = new { policyUpdatedAt = policy } } });
        var token = Guid.NewGuid().ToString("N");
        try
        {
            for (int i = 0; i < 2; i++)
            {
                using var journal = new PitVisitDelivery(dir, new System.Net.Http.HttpClientHandler(), () => 0, () => utc.AddMinutes(1));
                journal.UpdateAuthority(key, true, "https://relay.invalid/functions/v1/simhub-ingest-v3", token);
                journal.ObserveResponse(key, grant);
                check("pitwait/journal-" + i, journal.Pending == i && journal.Enqueue(key, bodies[0]) && journal.Pending == 1, "één UID na heropenen");
            }
        }
        finally { if (System.IO.Directory.Exists(dir)) System.IO.Directory.Delete(dir, true); }
    }

    internal static TelemetryEnvelopeV3 Replay(string fault = "", Action<string> deliver = null, Action<PitVisitEvidence> observeStop = null,
        DateTime? entryUtc = null, string policyTime = "2026-10-30T00:00:00.123456Z", string binding = "key", object visitConsent = null)
    {
        var learner = new PitVisitLearner();
        var f = V3PayloadFixtureTests.BuildRepresentativeFrame();
        if (deliver != null) f.TransportSessionId = "simhub-0123456789abcdef0123456789abcdef";
        f.Session.SessionType = fault == "practice" ? "Practice" : "Race";
        f.Session.ObservedSessionId = "sim-sub12345-s2";
        if (fault == "weak-session") f.Session.ObservedSessionId = "sim-s2";
        f.Session.StartLights = null;
        f.Session.Flags = null;
        f.Tyres = null;
        f.PitService = new V3PitService { PitServiceFlagsRaw = 0, RequiredRepairSeconds = 0, OptionalRepairSeconds = 0 };
        f.Opponents = null;
        f.Vehicle = null;
        if (fault == "no-id") f.Identity.TrackId = null;
        bool held = fault.StartsWith("held") || fault == "brief-yellow";
        double time = 100;
        double index = 0;
        string rowName = "A";
        void Tick(int lap, double position, double speed, bool pit, string problem)
        {
            f.Sequence++;
            f.PitVisits = null;
            f.Session.SessionTimeSeconds = time + (problem == "gap" ? 5 : problem == "stale" ? -1 : 0);
            f.Session.SessionState = problem == "phase" ? "parade_laps" : "racing";
            f.Track.OnPitRoad = pit || problem == "pit";
            f.Track.LapDistancePct = position + (problem == "jump" ? .1 : problem == "reverse" ? -.015 : 0);
            f.Timing.CompletedLaps = lap + (problem == "counter" ? 2 : 0);
            double Timing(int n) => (held || fault == "fast" ? 50 : fault == "outlier" && n == 1 ? 150 : 100) + n * .001;
            f.Timing.LastLapTimeSeconds = fault == "frozen" || fault == "sentinel" ? 100.1 : Timing(lap);
            if (fault == "sentinel" && position == .99) f.Timing.LastLapTimeSeconds = -1;
            if (fault == "full-sentinel" && lap == 1) f.Timing.LastLapTimeSeconds = -1;
            if (fault == "full-sentinel" && lap == 2) f.Timing.LastLapTimeSeconds = Timing(0);
            if (fault == "cold-start" && lap == 0) f.Timing.LastLapTimeSeconds = -1;
            if (lap == 2 && ((fault == "delayed" && position < .02) || (fault == "late" && position < .03)))
                f.Timing.LastLapTimeSeconds = Timing(1);
            if (fault == "no-time" && lap == 2) f.Timing.LastLapTimeSeconds = null;
            if (problem == "driver") f.Identity.CurrentDriverId = "another";
            if (problem == "name") f.Identity.CurrentDriverName = "another";
            if (problem == "track") f.Identity.TrackId++;
            if (problem == "config") f.Identity.TrackConfig = "short";
            if (problem == "car") f.Identity.CarId = "other";
            if (problem == "session") f.Session.ObservedSessionId = "sim-sub12345-s3";
            if (problem == "transport") f.TransportSessionId += "x";
            if (problem == "incident") f.RaceState.Incidents++;
            if (problem == "interrupt") learner.Interrupt();
            if (problem == "idxchange") index = 7;
            if (problem == "rowname") rowName = "B";
            double? driver = problem == "missing-index" ? null : problem == "fraction" ? .5 : index;
            var raw = new RawChannelReader(new { RawData = new { SessionData = new { DriverInfo = new { DriverCarIdx = driver } }, Telemetry = new {
                PlayerCarIdx = problem == "mismatch" ? 7 : driver ?? index,
                OnPitRoad = f.Track.OnPitRoad, IsOnTrackCar = true, IsOnTrack = true,
                LapDistPct = f.Track.LapDistancePct, LapCompleted = f.Timing.CompletedLaps,
                LapLastLapTime = fault == "fallback" || (fault == "switch" && lap == 2) ? null :
                    lap == 2 && fault == "invalid-time" ? -1 : lap == 2 && fault == "wrong-time" ? 99 : f.Timing.LastLapTimeSeconds,
                PlayerCarTowTime = problem == "tow" ? 1 : 0 } } }, null);
            PitVisitTick tick = null;
            if (deliver != null)
            {
                bool old = fault == "old" || fault == "upgrade" && time < 610 || fault == "consent" && time < 580 || problem == "deny";
                tick = new PitVisitTick {
                    VisitConsent = visitConsent,
                    Binding = problem == "binding" ? "other" : binding, AuthorityEpoch = problem == "epoch" ? 2 : 1,
                    Version = "0.8.0.0", Segment = problem == "segment" ? "seg-0123456789ac" : problem == "lost-segment" ? null : "seg-0123456789ab",
                    StartSequence = problem == "unknown-start" ? (bool?)null : problem == "start",
                    Utc = problem == "lost-utc" ? default : (entryUtc ?? new DateTime(2026, 10, 31, 9, 14, 10, DateTimeKind.Utc).AddTicks(1234567)).AddSeconds(time - 591),
                    PolicyTime = old ? null : problem == "stale-policy" ? "2026-10-30T00:00:00.123455Z" : policyTime,
                    PolicyVersion = old ? 0 : problem == "policy" ? 2 : 1
                };
                if (fault == "future-grant") tick.PolicyTime = "2026-10-31T09:14:11.123456Z";
                if (fault == "bad-grant") tick.PolicyTime = "2026-10-30T00:00:00.123Z";
                if (fault == "no-segment") tick.Segment = null;
                if (fault == "frozen-utc") tick.Utc = new DateTime(2026, 10, 31, 10, 0, 0, DateTimeKind.Utc);
            }
            var body = learner.ObserveTick(f.TransportSessionId, f.Identity, f.Session, raw, problem == "stopped" ? 0 : speed,
                problem == "unknown" ? (bool?)null : problem != "invalid",
                problem == "no-flags" ? (uint?)null : problem == "yellow" ? 0x104u : problem == "caution" ? 0x4000u : 0x10000024u,
                f.RaceState.Incidents, f.Timing.LastLapTimeSeconds, rowName, tick);
            if (body != null) deliver(body);
        }
        int laps = fault == "two" ? 3 : fault == "retention" ? 18 : fault == "cold-start" ? 5 : 4;
        int start = fault == "straight" || fault == "full-sentinel" ? 30 : 90;
        if (held)
        {
            laps = 5;
            // 50 s per ronde, 15/18 ms tussen ticks; geen tick precies op de streep.
            var nextUpload = 0;
            for (int ms = 7; ms < 295000; ms += ms % 33 == 7 ? 15 : 18)
            {
                time = 100 + ms / 1000d;
                Tick(ms / 50000, ms % 50000 / 50000d, 220, false,
                    ms < 20000 ? "invalid" : fault == "brief-yellow" && ms == 99007 ? "yellow" : "");
                if (ms >= nextUpload)
                {
                    if (learner.AttachPending(f) != null) throw new Exception("bezoek vóór inrit");
                    nextUpload = ms + 1000;
                }
            }
            time = 395.25;
        }
        else for (int i = 0; i <= laps * 100 + start; i++)
        {
            var invalid = (fault == "retention" && i >= 500 && i % 100 == 50) || (fault == "late-invalid" && i == 370);
            Tick(i / 100, i % 100 / 100d, 180, false, invalid ? "invalid" : i == 195 ? fault : "");
            time += fault == "fast" ? .5 : fault == "outlier" && i < 100 ? 1.5 : 1;
        }
        for (int i = 0; i <= 50; i++)
        {
            // Synthetische tankservice tijdens stilstand. De pitklok gebruikt
            // alleen de gemeten flanken, niet de aanvraag of het aantal liters.
            f.PitService.PitServiceFlagsRaw = i < 20 ? 16 : 0;
            f.Fuel.FuelLitres = 20 + Math.Max(0, Math.Min(10, i - 10));
            var distance = start / 100d + .005 + (i - Math.Max(0, Math.Min(10, i - 10))) * .004;
            if (i == 50 && fault == "shift") distance -= .003;
            Tick(laps + (int)distance, distance % 1, i > 10 && i <= 20 ? 0 : 60, i < 50,
                i == 25 && fault.StartsWith("pit-") ? fault.Substring(4) : "");
            time++;
        }
        if (held)
            for (int i = 1; i <= (fault == "held-expired" ? 120 : 30); i++)
            {
                time = 445.25 + .1 * i;
                Tick(6, .065 + .002 * i, 180, false, i == 1 && fault.StartsWith("held-") ? fault.Substring(5) : "");
            }
        if (fault == "held-frame") f.Identity.CurrentDriverName = "changed-on-send";
        var stop = learner.AttachPending(f);
        observeStop?.Invoke(stop);
        if (learner.AttachPending(f) != null) throw new Exception("dubbele overdracht");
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
