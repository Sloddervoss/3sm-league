using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using ThreeSM.EnduranceConnector;

class BusyGuard
{
    class Data { public bool GameRunning, GameInMenu = false, GameReplay = false; }
    class Clock { public long ElapsedMilliseconds = 15000; }
    class Config
    {
        public bool AutoUpdateEnabled = true;
        public long LastAutoUpdateRestartUtcTicks = 0;
        public string LastKnownRemoteVersion = "2.0.0.0";
    }
    class State
    {
        public string state = "STAGED", pendingUpdateVersion = "2.0.0.0";
        public string pendingStagedDll = typeof(BusyGuard).Assembly.Location;
    }
    readonly Clock _sendClock = new Clock();
    readonly object _settingsGate = new object();
    readonly Config Settings = new Config();
    readonly State _updaterState = new State();
    readonly Version LocalVersion = new Version(1, 0, 0, 0);
    MeasurementOutbox _measurementOutbox;
    int _ending, _sendBusy, _updateInstallBusy, attempts;
    long _autoApplyBlockedUntilUtcTicks, _lastAutoApplyCheckUnixMs = DateTime.UtcNow.Ticks / 10000;
    Task worker = Task.CompletedTask;
    DateTime attemptUtc = DateTime.UtcNow;
    bool closeAllowed;
    static int failures;

    // HOST METHODS

    // Count entry only. A failed attempt must still set the existing cooldown.
    bool LaunchUpdaterAndExit(Version remote, string staged, out string message, out Exception failure)
    {
        attempts++;
        message = "test stop";
        failure = null;
        return false;
    }
    static string StagedDllFor(Version remote) => throw new InvalidOperationException();
    void SetUpdateStatus(string message) { }
    static class SimHub
    {
        public class Logging
        {
            public static readonly Logging Current = new Logging();
            public void Info(string text) => failures++;
            public void Warn(string text) { if (!text.EndsWith("test stop")) failures++; }
        }
    }
    static void Check(string name, bool pass)
    {
        Console.WriteLine((pass ? "PASS " : "FAIL ") + name);
        if (!pass) failures++;
    }
    void Poll()
    {
        _lastAutoApplyCheckUnixMs = 0;
        Tick(new Data());
    }
    void BusyThenFree(string route)
    {
        Tick(new Data { GameRunning = true });
        if (route != "recheck") Interlocked.Exchange(ref _sendBusy, 1);
        _sendClock.ElapsedMilliseconds += 1800000;
        if (route == "minute") Poll();
        else
        {
            Tick(new Data());
            if (route == "timer") Timer();
            else
            {
                Check("initial admission", CanAutoRestart());
                Interlocked.Exchange(ref _sendBusy, 1);
                TryAutoApplyUpdate(false, false); // stale admission, recheck inside
                BeforeClose(true);
                Check("busy before start", !BeforeStart(true));
                Check("busy before close", !closeAllowed);
                BeforeClose(false);
                Check("manual bypass", BeforeStart(false) && closeAllowed);
            }
        }
        Check(route + " busy at 30m", attempts == 0 && _sendBusy == 1 && _updateInstallBusy == 0);
        Check(route + " no cooldown", _autoApplyBlockedUntilUtcTicks == 0 && Settings.LastAutoUpdateRestartUtcTicks == 0);
        Volatile.Write(ref _sendBusy, 0);
        _sendClock.ElapsedMilliseconds += 60000;
        int previous = attempts;
        Poll();
        Check(route + " next poll after release", attempts == previous + 1 && _autoApplyBlockedUntilUtcTicks > 0);
        var deadline = attemptUtc.AddMinutes(30);
        Check(route + " exact cooldown", _autoApplyBlockedUntilUtcTicks == deadline.Ticks);
        attemptUtc = deadline.AddTicks(-1);
        _sendClock.ElapsedMilliseconds += 1799999;
        Tick(new Data());
        Timer();
        Check(route + " blocked before deadline", attempts == previous + 1);
        attemptUtc = deadline;
        _sendClock.ElapsedMilliseconds++;
        Tick(new Data());
        Timer();
        Check(route + " allowed at deadline", attempts == previous + 2);
    }
    void DeferredLap()
    {
        const string path = "queue";
        var q = _measurementOutbox = LegacyFixture.Open(Path.GetFullPath(path));
        var lap = MeasurementTransportTests.Lap(new MeasurementIdFactory(), 1);
        if (!q.EnqueueLap(lap, out var reason)) throw new Exception(reason);
        var now = DateTime.UtcNow;
        var batch = q.Due(now, 0, 1);
        var row = batch.Laps.Single().RowJson;
        q.MarkAttempt(batch.Laps, now, true);
        Check("deferred", q.Due(now, 0, 1).IsEmpty);
        var bytes = File.ReadAllBytes(path);
        Tick(new Data());
        BeforeClose(true);
        Check("free before start and close", BeforeStart(true) && closeAllowed);
        Timer();
        Check("free timer with deferred lap", attempts == 1);
        var reopened = LegacyFixture.Open(Path.GetFullPath(path));
        reopened.Load();
        Check("retry intact", bytes.SequenceEqual(File.ReadAllBytes(path)) && reopened.Due(now, 0, 1).IsEmpty
            && reopened.Due(now.AddDays(1), 0, 1).Laps.Single().RowJson == row);
    }
    static int Main()
    {
        foreach (var route in new[] { "timer", "minute", "recheck" }) new BusyGuard().BusyThenFree(route);
        new BusyGuard().DeferredLap();
        return failures == 0 ? 0 : 1;
    }
}
