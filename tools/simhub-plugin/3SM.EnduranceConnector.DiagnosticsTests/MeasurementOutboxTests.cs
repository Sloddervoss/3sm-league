using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using ThreeSM.EnduranceConnector;

// Standalone planner, pipeline and receipt tests have no host. Give them an
// explicit synthetic authority; production construction alone authorizes nothing.
internal static class LegacyFixture
{
    internal static MeasurementOutbox Open(string path, OutboxLimits limits = null)
    {
        var box = new MeasurementOutbox(path, limits);
        box.Bind(() => "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee/11111111-2222-4333-8444-555555555555/7");
        return box;
    }
}

// De outbox zelf: ACK per rij, herstart, overloop, backoff. Eén rij mag pas weg als de
// server hem per bericht heeft bevestigd; een 202 of een opgeslagen:false is dat niet.
internal static class MeasurementOutboxTests
{
    private static readonly DateTime T0 = new DateTime(2026, 10, 31, 14, 0, 0, DateTimeKind.Utc);

    private static string NewDirectory()
    {
        var path = Path.Combine(Path.GetTempPath(), "3sm-outbox-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(path);
        return path;
    }

    private static MeasurementEventRecord Event(MeasurementIdFactory ids, string kind, double wearAfter, string note = null)
    {
        return new MeasurementEventRecord
        {
            EventUid = ids.NewEventUid(),
            EventId = ids.NextEventLabel(),
            Kind = kind,
            SegmentId = "seg-test",
            PitVisitId = "pit-test-1",
            ObservedSessionId = "sessie-1",
            ObservedAtUtc = T0,
            SessionTimeSeconds = 100,
            SdkTick = 42,
            WearBefore = new WearReading(80, 80, 80, 80),
            WearAfter = new WearReading(wearAfter, wearAfter, 80, 80),
            WearBeforeObservedAtUtc = T0.AddSeconds(-10),
            WearAfterObservedAtUtc = T0,
            SetGeneration = new SetGenerationReading(),
            Evidence = new TyreEvidence("wear_channels", new[] { "wear_percent" }, note),
            Confidence = 0.4,
            RecordRevision = 1
        };
    }

    private static MeasurementLapSummaryRecord Lap(MeasurementIdFactory ids, int lapNumber)
    {
        var aggregate = new LapAggregate
        {
            LapNumber = lapNumber,
            StartedAtUtc = T0,
            EndedAtUtc = T0.AddSeconds(90),
            SegmentId = "seg-test",
            DriverName = "Vincent de Vos",
            Complete = true,
            Coverage = new MeasurementLapCoverageDto
            {
                Temperature = new MeasurementCoverageGroupDto { SampleCount = 1800, ValidDurationSeconds = 89.9, MaxGapSeconds = 0.05 },
                Fuel = new MeasurementCoverageGroupDto { SampleCount = 1800, ValidDurationSeconds = 89.9, MaxGapSeconds = 0.05 },
                Load = new MeasurementCoverageGroupDto { SampleCount = 1800, ValidDurationSeconds = 89.9, MaxGapSeconds = 0.05 }
            },
            TrackTempCMean = 31.2,
            TrackTempCMin = 30.8,
            TrackTempCMax = 31.6,
            AirTempCMean = 21.0,
            FuelStartLitres = 60,
            FuelEndLitres = 57.2,
            FuelLevelIntegralLitreSeconds = 5280.5,
            AbsLatAccelIntegralGSeconds = 812.4,
            LatAccelSquaredIntegralG2Seconds = 1204.9,
            MaxAbsLatAccelG = 2.31,
            AbsLongAccelIntegralGSeconds = 210.2,
            SampleCount = 5400,
            MaxGapSeconds = 0.05,
            ValidDurationSeconds = 89.9
        };
        return aggregate.ToSummary(ids.NewSummaryUid(), ids.NextSummaryLabel(lapNumber), "sessie-1");
    }

    private static string Ack(string eventsJson, string lapsJson)
    {
        return "{\"accepted\":true,\"receivedAt\":\"2026-10-31T14:00:01.000Z\",\"measurements\":{\"events\":"
            + eventsJson + ",\"laps\":" + lapsJson + "}}";
    }

    private static string Series(bool stored, string accepted = "", string duplicates = "", string superseded = "",
        string rejected = "", string blockError = "null", int received = 1)
    {
        return "{\"received\":" + received + ",\"accepted\":[" + accepted + "],\"duplicates\":[" + duplicates
            + "],\"superseded\":[" + superseded + "],\"rejected\":[" + rejected + "],\"block_error\":"
            + blockError + ",\"stored\":" + (stored ? "true" : "false") + "}";
    }

    private static string EmptySeries()
    {
        return Series(true, received: 0);
    }

    private static string Id(string uid, int revision)
    {
        return "{\"id\":\"" + uid + "\",\"record_revision\":" + revision + "}";
    }

    public static int Run(Action<string, bool, string> check)
    {
        var count = 0;
        void Check(string id, bool ok, string evidence)
        {
            check(id, ok, evidence);
            count++;
        }

        var ids = new MeasurementIdFactory();

        var plugin = File.ReadAllText(Path.Combine(AppContext.BaseDirectory,
            "../../../../3SM.EnduranceConnector/EnduranceConnectorPlugin.cs"));
        var init = plugin.Substring(plugin.IndexOf("private void InitMeasurementLayer()", StringComparison.Ordinal));
        init = init.Substring(0, init.IndexOf("_observationReadiness =", StringComparison.Ordinal));
        Check("disk-v1-log-wiring", init.Contains("_measurementOutbox.LoadWithDiagnostics(message => SimHub.Logging.Current.Warn(message));")
            && init.Split("_measurementOutbox.Load").Length == 2, "one local warning sink at startup load");

        Check("disk-status-wiring", plugin.Contains("_measurementOutbox?.StatusSuffix")
            && init.Contains("_measurementOutbox.ResetStatusBinding(MeasurementOutbox.BindingKey(Settings.ObservationBinding()))")
            && init.Contains("_measurementOutbox.RequestStatusRefresh =") && init.Contains("OnPropertyChanged(\"Status\")")
            && File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "../../../../3SM.EnduranceConnector/SettingsControl.cs"))
                .Contains("new System.Windows.Data.Binding(\"Status\") { Source = _plugin }"), "outbox → plugin Status → wrapping status field");
        var legacyPath = Path.Combine(NewDirectory(), "legacy.json");
        var legacyBox = LegacyFixture.Open(legacyPath);
        legacyBox.ResetStatusBinding(legacyBox.ActiveBinding);
        const string skipped = " · Bij deze start niet meegenomen: oude meetgegevens zonder koppeling (gebeurtenisregels: 2, ronderegels: 1)";
        const string pendingNotice = " · Rondegegevens lokaal in wachtrij";
        var warnings = new List<string>();
        const string history = "{\"version\":1,\"droppedEvents\":5,\"droppedLaps\":6,\"rejectedEvents\":7,\"rejectedLaps\":8,";
        File.WriteAllText(legacyPath, history + "\"events\":[{\"uid\":\"private\",\"row\":\"secret\"},null],\"laps\":[{}]}");
        var legacyBytes = File.ReadAllBytes(legacyPath);
        legacyBox.LoadWithDiagnostics(warnings.Add);
        Check("disk-v1-log-slots", warnings.SequenceEqual(new[] { "unbound_v1 events=2 laps=1" })
            && legacyBox.DroppedEvents == 7 && legacyBox.DroppedLaps == 7 && legacyBox.Due(T0, 10, 10).IsEmpty
            && File.ReadAllBytes(legacyPath).SequenceEqual(legacyBytes)
            && Directory.GetFileSystemEntries(Path.GetDirectoryName(legacyPath)).Length == 1,
            "only slot counts, not history or contents; no replay or rewrite");
        warnings.Clear();
        legacyBox.LoadWithDiagnostics(message => { warnings.Add(message); throw new IOException(); });
        Check("disk-status-v1", legacyBox.StatusSuffix == skipped, "only current slots despite logging failure");
        int notices = 0;
        legacyBox.RequestStatusRefresh = () => { notices++; throw new InvalidOperationException(); };
        Check("disk-v1-log-fault", warnings.SequenceEqual(new[] { "unbound_v1 events=2 laps=1" })
            && legacyBox.LastPersistenceError == "unbound_v1" && legacyBox.EnqueueLap(Lap(ids, 4), out _),
            "a failed local warning cannot block the first v2 write");
        legacyBox.Save();
        Check("disk-status-both", legacyBox.StatusSuffix == skipped + pendingNotice && notices == 1,
            "both notices once despite failed UI dispatch and repeated save");
        legacyBox.ResetStatusBinding(legacyBox.ActiveBinding, samePairing: true);
        Check("disk-status-same", legacyBox.StatusSuffix == skipped + pendingNotice, "prospective upgrade preserves startup notice");
        legacyBox.ResetStatusBinding(null);
        Check("disk-status-forget", legacyBox.StatusSuffix == "", "unpair hides both notices");
        legacyBox.ResetStatusBinding(legacyBox.ActiveBinding + "0");
        Check("disk-status-rebind", legacyBox.StatusSuffix == "", "old snapshot is not the next identity's queue");
        legacyBox.ResetStatusBinding(legacyBox.ActiveBinding);
        warnings.Clear();
        legacyBox.LoadWithDiagnostics(warnings.Add);
        Check("disk-v1-log-v2", warnings.Count == 0 && legacyBox.LastDropReason == "unbound_v1" && legacyBox.LapCount == 1,
            "a persisted reason is not a new loss");
        var restarted = LegacyFixture.Open(legacyPath);
        restarted.ResetStatusBinding(restarted.ActiveBinding);
        restarted.LoadWithDiagnostics(warnings.Add);
        var sentLaps = restarted.Due(T0.AddDays(1), 0, 1);
        var sentLap = sentLaps.Laps.Single();
        restarted.ApplyAck(MeasurementAckParser.Parse("{}", sentLaps), T0);
        Check("disk-status-restart", restarted.StatusSuffix == pendingNotice, "missing ACK is not clearance");
        int refreshes = 0;
        restarted.RequestStatusRefresh = () => refreshes++;
        var lapAck = MeasurementAckParser.Parse(Ack(EmptySeries(), Series(true, accepted: Id(sentLap.Uid, sentLap.RecordRevision))), sentLaps);
        Directory.CreateDirectory(legacyPath + ".tmp");
        Check("disk-status-failed-ack", !restarted.ApplyAck(lapAck, T0).Stored && restarted.StatusSuffix == pendingNotice && refreshes == 0,
            "failed replacement keeps the last published status");
        Directory.Delete(legacyPath + ".tmp");
        Check("disk-status-ack", restarted.ApplyAck(lapAck, T0).ConfirmedLaps == 1 && restarted.StatusSuffix == "" && refreshes == 1,
            "committed ACK clears the notice");
        File.WriteAllText(legacyPath, history + "\"events\":[{}]}");
        legacyBox.LoadWithDiagnostics(warnings.Add);
        File.WriteAllText(legacyPath, history + "\"laps\":[{},{}]}");
        legacyBox.LoadWithDiagnostics(warnings.Add);
        File.WriteAllText(legacyPath, history + "\"events\":[],\"laps\":[]}");
        legacyBox.LoadWithDiagnostics(warnings.Add);
        File.Delete(legacyPath);
        legacyBox.LoadWithDiagnostics(warnings.Add);
        File.WriteAllText(legacyPath, "{broken");
        legacyBox.LoadWithDiagnostics(warnings.Add);
        Check("disk-v1-log-reset", warnings.SequenceEqual(new[] { "unbound_v1 events=1 laps=0", "unbound_v1 events=0 laps=2" })
            && legacyBox.LastPersistenceError.StartsWith("load_failed:"), "no stale warning on empty, missing or broken file");
        Check("disk-status-reset", legacyBox.StatusSuffix == "", "broken file has neither notice");

        var path = Path.Combine(NewDirectory(), "io.json");
        var unbound = new MeasurementOutbox(path);
        var unicode = Event(ids, "wear_value_changed", 92, new string('é', 90));
        Check("disk-unbound", !unbound.Enqueue(unicode, out _) && !File.Exists(path), "construction grants no authority");
        var io = LegacyFixture.Open(path);
        io.ResetStatusBinding(io.ActiveBinding);
        Check("disk-write", io.Enqueue(unicode, out _), "committed before success");
        var original = File.ReadAllText(path);
        var diskDto = MeasurementJson.Deserialize<OutboxFileDto>(original);
        Check("disk-exact", File.ReadAllBytes(path).SequenceEqual(
            System.Text.Encoding.UTF8.GetBytes(MeasurementJson.Serialize(diskDto))),
            "canonical UTF8 snapshot without BOM");
        var frozenEvent = unicode.ToJson();
        unicode.SegmentId = "mutated";
        io.Save();
        var reopened = LegacyFixture.Open(path);
        reopened.Load();
        Check("disk-frozen", reopened.Due(T0, 1, 0).Events.Single().RowJson == frozenEvent
            && File.ReadAllText(path) == original, "source mutations do not alter a subsequent snapshot");
        unicode.SegmentId = "seg-test";
        var limit = new OutboxLimits { MaxStoredBytes = original.Length };
        var tight = LegacyFixture.Open(path + ".small", limit);
        Check("disk-utf8", new FileInfo(path).Length > limit.MaxStoredBytes && !tight.Enqueue(unicode, out var sizeError)
            && sizeError == "outbox_too_large" && tight.EventCount == 0 && !File.Exists(tight.Path), "bytes, not UTF16 length");
        var offered = io.Due(T0, 1, 0);
        var receipt = MeasurementAckParser.Parse(Ack(Series(true, accepted: Id(unicode.EventUid, 1)), EmptySeries()), offered);
        Directory.CreateDirectory(path + ".tmp");
        Check("disk-enqueue-fault", !io.EnqueueLap(Lap(ids, 4), out var ioError) && ioError.StartsWith("save_failed:")
            && io.LapCount == 0, "failed publication is not admission");
        Check("disk-status-enqueue-fault", io.StatusSuffix == "", "no notice for unpublished lap");
        var failed = io.ApplyAck(receipt, T0);
        io.MarkAttempt(offered.Events, T0, true);
        Check("disk-ack-fault", !failed.Stored && failed.Removed == 0 && !io.LastConfirmedUtc.HasValue
            && io.EventCount == 1 && offered.Events[0].Attempts == 0 && File.ReadAllText(path) == original,
            "failed ACK and retry writes restore original queue");
        Directory.Delete(path + ".tmp");
        var staleWriter = LegacyFixture.Open(path);
        staleWriter.WearSharingEnabled = () => false;
        staleWriter.Load();
        Check("disk-wear", staleWriter.EventCount == 1 && staleWriter.Due(T0, 1, 0).IsEmpty
            && !staleWriter.Enqueue(Event(ids, "wear_value_changed", 84), out var denied) && denied == "wear_disabled",
            "wear permission survives restart and is rechecked on intake and offer");
        Check("disk-retry", io.ApplyAck(receipt, T0).ConfirmedEvents == 1 && io.EventCount == 0, "same offer still valid after fault");
        Check("disk-stale-writer", !staleWriter.EnqueueLap(Lap(ids, 7), out _) && staleWriter.LapCount == 0
            && File.ReadAllText(path) != original && !File.ReadAllText(path).Contains(unicode.EventUid), "stale state cannot overwrite newer commit");
        File.WriteAllText(path, original.Replace("\"version\":2", "\"version\":1"));
        var v1 = LegacyFixture.Open(path);
        v1.Load();
        Check("disk-v1", v1.Due(T0, 10, 10).IsEmpty && v1.DroppedEvents == 1 && v1.LastDropReason == "unbound_v1"
            && v1.EnqueueLap(Lap(ids, 5), out _) && v1.EventCount == 0, "old queue never inherits a login");

        // --------------------------------------------------------------- ACK
        // Edge projections from the SQL + Edge ackcontract replay.
        string Wire(string name) => File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "Receipts", name + ".json"));
        var edge = LegacyFixture.Open(Path.Combine(NewDirectory(), "outbox.json"));
        var ev = Event(ids, "wear_value_changed", 91);
        var lapEdge = Lap(ids, 1);
        ev.EventUid = "00000000-0000-4000-8000-000000000001";
        lapEdge.SummaryUid = "00000000-0000-4000-8000-000000001001";
        var bound = LegacyFixture.Open(Path.Combine(NewDirectory(), "bound.json"));
        OutboxBatch PlanBound() => MeasurementFramePlanner.Plan(bound.Due(T0, 20, 3), "{}", 10, null).Batch;
        AckOutcome ApplyBoth(OutboxBatch batch) => bound.ApplyAck(MeasurementAckParser.Parse(Wire("both"), batch), T0);
        bound.Enqueue(ev, out _);
        bound.EnqueueLap(lapEdge, out _);
        var previous = PlanBound();
        var nextKey = bound.ActiveBinding.Replace("/7", "/8");
        bound.Bind(() => nextKey);
        bound.MarkAttempt(previous.Events, T0, true);
        Check("bound-inactive", ApplyBoth(previous).BlockError == "stale_offer" && PlanBound().IsEmpty
            && bound.EventCount == 1 && bound.LapCount == 1, "old authority cannot confirm or offer");
        bound.Enqueue(ev, out _);
        bound.EnqueueLap(lapEdge, out _);
        var current = PlanBound();
        bound.MarkAttempt(previous.Laps, T0, true);
        Check("bound-repair", current.Events[0].BindingKey == nextKey && current.Laps[0].BindingKey == nextKey
            && current.Events[0].RowJson == previous.Events[0].RowJson && current.Laps[0].RowJson == previous.Laps[0].RowJson
            && ApplyBoth(previous).BlockError == "stale_offer" && PlanBound().Laps[0].Attempts == 0,
            "same bytes under new generation must survive old success and failure");
        var wrongKey = PlanBound();
        wrongKey.Events[0].BindingKey = previous.Events[0].BindingKey;
        bound.MarkAttempt(wrongKey.Events, T0, true);
        Check("bound-key", ApplyBoth(wrongKey).BlockError == "stale_offer" && PlanBound().Events[0].Attempts == 0,
            "even matching incarnation and bytes require the offered binding");
        bound.Load();
        bound.MarkAttempt(current.Events, T0, true);
        Check("bound-reload", ApplyBoth(current).BlockError == "stale_offer" && PlanBound().Events[0].Attempts == 0,
            "reload changes incarnation even under identical authority");
        var restored = PlanBound();
        var snapshot = File.ReadAllBytes(bound.Path);
        Directory.CreateDirectory(bound.Path + ".tmp");
        var fault = ApplyBoth(restored);
        bound.MarkAttempt(restored.Laps, T0, true);
        Check("bound-rollback", fault.BlockError.StartsWith("save_failed:") && fault.Removed == 0
            && !bound.LastConfirmedUtc.HasValue && PlanBound().Laps[0].Attempts == 0 && bound.EventCount == 1
            && snapshot.SequenceEqual(File.ReadAllBytes(bound.Path)), "frozen ACK and backoff roll back on failed writes");
        Directory.Delete(bound.Path + ".tmp");
        var confirmed = ApplyBoth(restored);
        bound.Load();
        Check("bound-confirm", confirmed.Stored && confirmed.DuplicateEvents == 1 && confirmed.DuplicateLaps == 1
            && bound.EventCount == 0 && bound.LapCount == 0 && bound.LastPersistenceError == null,
            "same frozen offer commits durably with the exact Edge receipt after IO recovery");

        ev.RecordRevision = lapEdge.RecordRevision = 2;
        edge.Enqueue(ev, out _);
        edge.EnqueueLap(lapEdge, out _);
        var offer = edge.Due(T0, 20, 3);
        var old = MeasurementAckParser.Parse(Wire("both"), offer);
        Check("RE01", old.Events.Duplicates[0].RecordRevision == 1 && old.Laps.Duplicates[0].RecordRevision == 1
            && !edge.ApplyAck(old, T0).Stored && edge.EventCount == 1 && edge.LapCount == 1, "old duplicates cannot confirm r2");
        var exact = Wire("both").Replace("Revision\":1", "Revision\":2");
        int probe = 0;
        foreach (var bad in new[] { "3", "null", "true", "2.5", "\"2\"", "2,\"record_revision\":1", "2,\"record_revision\":null" })
        {
            var report = MeasurementAckParser.Parse(exact.Replace("Revision\":2", "Revision\":" + bad), offer);
            Check("RE-type-" + ++probe, edge.ApplyAck(report, T0).Removed == 0, "strict aliases and revision");
        }
        foreach (var bad in new[] { exact.Replace("stored\":true", "stored\":\"true\""),
            exact.Replace("block_error\":null", "block_error\":false"), exact.Replace("accepted\":[]", "accepted\":{}"),
            exact.Replace("block_error\":null", "block_error\":\"not_an_array\"") })
            Check("RE-type-" + ++probe, edge.ApplyAck(MeasurementAckParser.Parse(bad, offer), T0).Removed == 0, "invalid series");
        var sibling = edge.ApplyAck(MeasurementAckParser.Parse(Wire("blocked-events"), offer), T0);
        Check("RE02", !sibling.Stored && sibling.DuplicateLaps == 1 && edge.EventCount == 1, "blocked even with stored=true; sibling independent");
        var eventOnly = edge.Due(T0, 20, 3);
        var id2 = Id(ev.EventUid, 2);
        var duplicateOffer = edge.Due(T0, 20, 3);
        duplicateOffer.Events.Add(duplicateOffer.Events[0]);
        edge.MarkAttempt(duplicateOffer.Events, T0, true);
        Check("RE08", edge.ApplyAck(MeasurementAckParser.Parse(exact, duplicateOffer), T0).Removed == 0
            && edge.Due(T0, 20, 3).Events.Count == 1
            && MeasurementFramePlanner.Plan(duplicateOffer, "{}", 10, null).Batch.Events.Count == 1,
            "duplicate offer cannot mutate and planner does not emit it twice");
        Check("RE09", edge.ApplyAck(MeasurementAckParser.Parse(exact, new OutboxBatch()), T0).Removed == 0
            && edge.ApplyAck(MeasurementAckParser.Parse(Ack(EmptySeries(), Series(true, id2)), eventOnly), T0).Removed == 0
            && edge.ApplyAck(MeasurementAckParser.Parse(Ack(Series(true, id2, id2), EmptySeries()), eventOnly), T0).Removed == 0
            && edge.ApplyAck(MeasurementAckParser.Parse(Ack(Series(true, "\"" + ev.EventUid + "\""), EmptySeries()), eventOnly), T0).Removed == 0,
            "unoffered, wrong series, duplicate decision and historical bare UID");
        var replay = MeasurementAckParser.Parse(exact, eventOnly);
        Check("RE03", edge.ApplyAck(replay, T0).DuplicateEvents == 1, "exact event");
        edge.Enqueue(ev, out _);
        edge.MarkAttempt(eventOnly.Events, T0, true);
        Check("RE04", edge.ApplyAck(replay, T0).Removed == 0 && edge.Due(T0, 20, 3).Events.Count == 1, "same UID re-enqueued is a different offer");
        var partialBox = LegacyFixture.Open(Path.Combine(NewDirectory(), "outbox.json"));
        foreach (var n in new[] { 4, 1, 2 })
        {
            var item = Event(ids, "wear_value_changed", 91);
            item.EventUid = ev.EventUid.Substring(0, 35) + n;
            var summary = Lap(ids, n);
            summary.SummaryUid = lapEdge.SummaryUid.Substring(0, 35) + n;
            if (!partialBox.Enqueue(item, out var why) || !partialBox.EnqueueLap(summary, out why))
                throw new InvalidOperationException(why);
        }
        var sentRows = MeasurementFramePlanner.Plan(partialBox.Due(T0, 20, 3), "{}", 10, null).Batch;
        var collision = Ack(Series(true, accepted: Id(sentRows.Events[0].Uid, 1) + "," + Id(sentRows.Events[1].Uid, 1),
            rejected: "{\"id\":\"" + sentRows.Events[0].Uid + "\",\"index\":1,\"reason\":\"stale_revision\"}", received: 3), EmptySeries());
        Check("RE05", partialBox.ApplyAck(MeasurementAckParser.Parse(collision, sentRows), T0).Removed == 0,
            "contradictory rejection blocks both deliveries");
        var part = partialBox.ApplyAck(MeasurementAckParser.Parse(Wire("partial"), sentRows), T0);
        Check("RE06", !part.Stored && part.ConfirmedEvents == 1 && part.ConfirmedLaps == 1
            && partialBox.EventCount == 2 && partialBox.LapCount == 2 && !partialBox.Contains(sentRows.Events[2].Uid)
            && !partialBox.Contains(sentRows.Laps[2].Uid), "only third row in each Edge series is proven");
        var live = partialBox.Due(T0, 20, 3);
        live.Events[1].RowJson += " ";
        live.Laps[1].RecordRevision = 2;
        live.Laps[1].RowJson = lapEdge.ToJson();
        partialBox.MarkAttempt(sentRows.Events, T0, true);
        partialBox.MarkAttempt(sentRows.Laps, T0, true);
        var staleReceipt = partialBox.ApplyAck(MeasurementAckParser.Parse(Wire("both"), sentRows), T0);
        Check("RE07", staleReceipt.Removed == 0 && live.Events[1].Attempts == 0 && live.Laps[1].Attempts == 0
            && live.Events[0].Attempts == 1 && live.Laps[0].Attempts == 1,
            "late ACK or failure cannot remove or back off changed bytes or revision");
        var ackOutbox = LegacyFixture.Open(Path.Combine(NewDirectory(), "outbox.json"));
        var first = Event(ids, "wear_value_changed", 91);
        var second = Event(ids, "wear_value_changed", 92);
        ackOutbox.Enqueue(first, out string _);
        ackOutbox.Enqueue(second, out string _);
        var ackReport = MeasurementAckParser.Parse(Ack(
            Series(true, accepted: Id(first.EventUid, 1), duplicates: Id(second.EventUid, 1), received: 2),
            EmptySeries()), ackOutbox.Due(T0, 20, 3));
        var ackOutcome = ackOutbox.ApplyAck(ackReport, T0);
        Check("O01", ackOutcome.ConfirmedEvents == 1 && ackOutcome.DuplicateEvents == 1 && ackOutbox.EventCount == 0,
            "accepted en duplicates ruimen de rij op; een duplicaat is ook bevestigd");
        Check("O02", ackReport.Events.Stored && ackOutcome.Stored, "stored:true met rijbevestigingen is leveringsbewijs");

        var again = ackOutbox.ApplyAck(ackReport, T0);
        Check("O03", again.ConfirmedEvents == 0 && again.DuplicateEvents == 0 && ackOutbox.EventCount == 0,
            "een tweede keer hetzelfde ACK telt niets dubbel");

        // stored:false: niets opruimen, reden bewaren.
        ackOutbox.Enqueue(first, out string _);
        var notStored = MeasurementAckParser.Parse(Ack(
            Series(false, blockError: "\"payload_too_large\"", received: 1), EmptySeries()), ackOutbox.Due(T0, 20, 3));
        var notStoredOutcome = ackOutbox.ApplyAck(notStored, T0);
        Check("O04", ackOutbox.EventCount == 1 && !notStoredOutcome.Stored
            && ackOutbox.LastBlockError == "payload_too_large",
            "stored:false laat de rij staan en bewaart de reden");

        // 202 zonder bevestiging per rij.
        var bareOutbox = LegacyFixture.Open(Path.Combine(NewDirectory(), "outbox.json"));
        bareOutbox.Enqueue(Event(ids, "wear_value_changed", 93), out string _);
        var bareReport = MeasurementAckParser.Parse("{\"accepted\":true}", bareOutbox.Due(T0, 20, 3));
        var bareOutcome = bareOutbox.ApplyAck(bareReport, T0);
        Check("O05", bareOutbox.EventCount == 1 && !bareOutcome.Stored
            && bareOutbox.LastBlockError == "ack_without_measurements",
            "een frame-ACK zonder rijbevestiging ruimt niets op");

        // Een ongeversioneerde afwijzing is geen bewijs voor destructieve verwerking.
        var rejectOutbox = LegacyFixture.Open(Path.Combine(NewDirectory(), "outbox.json"));
        var keep = Event(ids, "wear_value_changed", 94);
        var drop = Event(ids, "wear_value_changed", 95);
        rejectOutbox.Enqueue(keep, out string _);
        rejectOutbox.Enqueue(drop, out string _);
        var rejectReport = MeasurementAckParser.Parse(Ack(
            Series(true, accepted: Id(keep.EventUid, 1),
                rejected: "{\"id\":null,\"index\":1,\"reason\":\"wear_after_contract\",\"stage\":\"parser\"}", received: 2),
            EmptySeries()), rejectOutbox.Due(T0, 20, 3));
        var rejectOutcome = rejectOutbox.ApplyAck(rejectReport, T0);
        Check("O06-unproven", !rejectOutcome.Stored && rejectOutcome.Delivered == 1
            && rejectOutbox.Contains(drop.EventUid) && rejectOutbox.EventCount == 1, "index alone cannot discard a row");
        rejectOutcome = rejectOutbox.ApplyAck(MeasurementAckParser.Parse(Ack(
            Series(true, rejected: "{\"id\":\"" + drop.EventUid + "\",\"index\":0,\"recordRevision\":1,\"reason\":\"wear_after_contract\"}"),
            EmptySeries()), rejectOutbox.Due(T0, 20, 3)), T0);
        Check("O06", !rejectOutcome.Stored && rejectOutcome.Delivered == 0 && rejectOutcome.RejectedEvents == 1 && rejectOutcome.LastRejectionReason == "wear_after_contract"
            && rejectOutbox.EventCount == 0 && rejectOutbox.RejectedEvents == 1,
            "alleen exacte afwijzing telt als afwijzing, nooit als aflevering");

        // Bevestiging van een oudere revisie: de nieuwere inhoud blijft staan.
        var reviseOutbox = LegacyFixture.Open(Path.Combine(NewDirectory(), "outbox.json"));
        var revised = Event(ids, "wear_value_changed", 96);
        revised.RecordRevision = 2;
        reviseOutbox.Enqueue(revised, out string _);
        var reviseReport = MeasurementAckParser.Parse(Ack(
            Series(true, accepted: Id(revised.EventUid, 1), received: 1), EmptySeries()), reviseOutbox.Due(T0, 20, 3));
        var reviseOutcome = reviseOutbox.ApplyAck(reviseReport, T0);
        Check("O07", reviseOutbox.EventCount == 1 && reviseOutcome.KeptForNewerRevision == 1,
            "een bevestiging van revisie 1 laat onze revisie 2 staan");

        // ----------------------------------------------------------- herstart
        var restartPath = Path.Combine(NewDirectory(), "outbox.json");
        var beforeRestart = LegacyFixture.Open(restartPath);
        var keptEvent = Event(ids, "wear_refresh_confirmed", 97);
        var keptLap = Lap(ids, 12);
        beforeRestart.Enqueue(keptEvent, out string _);
        beforeRestart.EnqueueLap(keptLap, out string _);
        var afterRestart = LegacyFixture.Open(restartPath);
        afterRestart.Load();
        var dueAfterRestart = afterRestart.Due(T0, 20, 3);
        Check("O08", afterRestart.EventCount == 1 && afterRestart.LapCount == 1
            && dueAfterRestart.Events[0].Uid == keptEvent.EventUid
            && dueAfterRestart.Laps[0].Uid == keptLap.SummaryUid,
            "na een herstart staan dezelfde UUID's weer in de wachtrij");
        var restartAck = MeasurementAckParser.Parse(Ack(
            Series(true, accepted: Id(keptEvent.EventUid, 1)),
            Series(true, accepted: Id(keptLap.SummaryUid, 1))), dueAfterRestart);
        afterRestart.ApplyAck(restartAck, T0);
        var afterAckRestart = LegacyFixture.Open(restartPath);
        afterAckRestart.Load();
        Check("O09", afterRestart.EventCount == 0 && afterRestart.LapCount == 0
            && afterAckRestart.EventCount == 0 && afterAckRestart.LapCount == 0,
            "wat bevestigd is, is ook na een tweede herstart weg");

        // Oude outbox na reconnect: de eerste levering houdt de oorspronkelijke sessie.
        var staleOutbox = LegacyFixture.Open(Path.Combine(NewDirectory(), "outbox.json"));
        var stale = Event(ids, "wear_value_changed", 89);
        stale.ObservedSessionId = "sessie-oud";
        staleOutbox.Enqueue(stale, out string _);
        var reloaded = LegacyFixture.Open(staleOutbox.Path);
        reloaded.Load();
        var staleRow = reloaded.Due(T0, 20, 3).Events[0].RowJson;
        Check("O10", staleRow.Contains("\"observedSessionId\":\"sessie-oud\""),
            "een oude waarneming houdt haar eigen sessie en krijgt niet de afleversessie");

        // ------------------------------------------------------------ overloop
        var smallOutbox = LegacyFixture.Open(Path.Combine(NewDirectory(), "outbox.json"),
            new OutboxLimits { MaxEvents = 3, MaxLaps = 1 });
        var enqueued = new List<string>();
        for (var index = 0; index < 5; index++)
        {
            var record = Event(ids, "wear_value_changed", 70 + index);
            enqueued.Add(record.EventUid);
            Check("capacity-" + index, smallOutbox.Enqueue(record, out string _) == (index < 3), "admission result matches retention");
        }
        Check("O11", smallOutbox.EventCount == 3 && smallOutbox.DroppedEvents == 2,
            "overloop is expliciet verlies: 2 van 5 vervallen en worden geteld");
        Check("O12", !string.IsNullOrEmpty(smallOutbox.LastDropReason)
            && smallOutbox.LastDropReason.StartsWith("outbox_full:events:", StringComparison.Ordinal),
            "het verlies heeft een reden met de UUID erbij");
        var remaining = smallOutbox.Due(T0, 20, 3).Events;
        Check("O13", remaining.Select(row => row.Uid).SequenceEqual(enqueued.Take(3)),
            "de oudste rijen blijven tot bevestiging; de nieuwste worden geweigerd");
        var reloadedSmall = LegacyFixture.Open(smallOutbox.Path);
        reloadedSmall.Load();
        Check("O14", reloadedSmall.DroppedEvents == 2, "het gemelde verlies overleeft een herstart");

        // Dezelfde UUID twee keer aanbieden is geen tweede rij.
        var duplicateOutbox = LegacyFixture.Open(Path.Combine(NewDirectory(), "outbox.json"));
        var once = Lap(ids, 3);
        string reason;
        duplicateOutbox.EnqueueLap(once, out reason);
        var twice = duplicateOutbox.EnqueueLap(once, out reason);
        Check("O15", !twice && reason == "duplicate_uid" && duplicateOutbox.LapCount == 1,
            "dezelfde summaryUid wordt niet twee keer opgeslagen");

        // Een rij die het contract schendt komt er niet in, met reden.
        var invalidOutbox = LegacyFixture.Open(Path.Combine(NewDirectory(), "outbox.json"));
        var invalid = Event(ids, "wear_value_changed", 99);
        invalid.Evidence = null;
        invalid.Confidence = null;
        var acceptedInvalid = invalidOutbox.Enqueue(invalid, out reason);
        Check("O16", !acceptedInvalid && reason == "evidence_missing" && invalidOutbox.EventCount == 0,
            "wear zonder bewijs wordt al lokaal geweigerd (" + reason + ")");

        // Corrupt bestand: geen exception, apart gezet, lege wachtrij.
        var corruptDirectory = NewDirectory();
        var corruptPath = Path.Combine(corruptDirectory, "outbox.json");
        File.WriteAllText(corruptPath, "{dit is geen json");
        var corruptOutbox = LegacyFixture.Open(corruptPath);
        corruptOutbox.Load();
        var quarantined = Directory.GetFiles(corruptDirectory, "outbox.json.corrupt-*");
        Check("O17", corruptOutbox.EventCount == 0 && quarantined.Length == 1
            && !string.IsNullOrEmpty(corruptOutbox.LastPersistenceError),
            "een onleesbaar bestand wordt apart gezet en levert geen exception");

        // ------------------------------------------------------------- backoff
        var schedule = new List<double>();
        var scheduleOutbox = LegacyFixture.Open(Path.Combine(NewDirectory(), "outbox.json"));
        for (var attempt = 1; attempt <= 7; attempt++) schedule.Add(scheduleOutbox.BackoffSeconds(attempt));
        Check("O18", schedule.SequenceEqual(new double[] { 2, 4, 8, 16, 32, 60, 60 }),
            "backoff loopt 2, 4, 8, 16, 32 en stopt bij 60 s (" + string.Join(",", schedule) + ")");

        var attemptOutbox = LegacyFixture.Open(Path.Combine(NewDirectory(), "outbox.json"));
        var attemptEvent = Event(ids, "wear_value_changed", 88);
        attemptOutbox.Enqueue(attemptEvent, out string _);
        var due = attemptOutbox.Due(T0, 20, 3);
        attemptOutbox.MarkAttempt(due.Events, T0, true);
        Check("O19", attemptOutbox.Due(T0, 20, 3).Events.Count == 0
            && attemptOutbox.Due(T0.AddSeconds(2), 20, 3).Events.Count == 1,
            "na een mislukte poging duurt het 2 s voor de rij weer aan de beurt is");
        attemptOutbox.MarkAttempt(attemptOutbox.Due(T0.AddSeconds(2), 20, 3).Events, T0.AddSeconds(2), false);
        Check("O20", attemptOutbox.Due(T0.AddSeconds(2), 20, 3).Events.Count == 1
            && attemptOutbox.Due(T0.AddSeconds(2), 20, 3).Events[0].Attempts == 0,
            "een geslaagde poging zet de teller terug en laat de rij staan tot het ACK");

        // Een rij die de Edge zeker weigert, telt als expliciet geweigerd verlies.
        var refusedLap = Lap(ids, 5);
        refusedLap.Complete = true;
        refusedLap.TrackTempCMean = null;
        refusedLap.Coverage = null;
        refusedLap.ValidDurationSeconds = null;
        refusedLap.SampleCount = null;
        refusedLap.MaxGapSeconds = null;
        var refusedOutbox = LegacyFixture.Open(Path.Combine(NewDirectory(), "outbox.json"));
        var refused = refusedOutbox.EnqueueLap(refusedLap, out reason);
        Check("O21", !refused && refusedOutbox.RefusedLaps == 1
            && !string.IsNullOrEmpty(refusedOutbox.LastRefusalReason),
            "een ronde die niet aan het contract voldoet wordt met reden geweigerd en geteld ("
            + refusedOutbox.LastRefusalReason + ")");

        return count;
    }
}
