"""Run real plugin callers and helper handshake offline with controlled OS/WPF boundaries."""
from pathlib import Path
import subprocess
import tempfile

root = Path(__file__).resolve().parent
plugin = root / '3SM.EnduranceConnector'
source = (plugin / 'EnduranceConnectorPlugin.cs').read_text()
helper = (root / '3SM.EnduranceConnector.Updater/Program.cs').read_text()


def between(text, start, end):
    a = text.index(start)
    return text[a:text.index(end, a)]


# Replace only the named kernel events (unsupported on Linux), host paths and clock.
callers = (between(source, 'public async Task InstallAvailableUpdateAsync', '// Download + verifieer')
           + between(source, 'private bool AutoUpdateOn()', 'private static string StagedDllFor')
           + between(source, 'private bool CanAutoRestart()', 'private async Task CheckForUpdateAsync'))
callers = callers.replace('this.GetType().Assembly.Location', '"3SM.EnduranceConnector.dll"').replace('System.Threading.EventWaitHandle', 'EventWaitHandle').replace('DateTime.UtcNow', 'UtcNow')
# Only in the harness: suspend one caller before CAS and count even rejected launches.
anchor = 'if (!File.Exists(staged)) return;'
entry = 'string expectedHash; long expectedLength;'
assert callers.count(anchor) == callers.count(entry) == 1
callers = callers.replace(anchor, anchor + ' BeforeClaim?.Invoke();').replace(entry, 'Launches++; ' + entry)
timer, = [line.strip() for line in source.splitlines() if 'TryAutoApplyUpdate(!CanAutoRestart(), true);' in line]
minute = between(source, 'var nowUnixMs = DateTime.UtcNow.Ticks', '// Houd de versie fris')
callers += 'void Timer(){' + timer + '} void Minute(){' + minute.replace('DateTime.UtcNow', 'UtcNow').replace('_ = Task.Run(', 'tickWorker = Task.Run(') + '}}'
handshake = between(helper, 'simHubProcess = AcquireSimHubProcess(', 'ValidatePaths(target, staged, simHubPath);')
signal = helper[helper.rindex('private static ', 0, helper.index('SignalReady(string')):helper.index('private static void WaitForSimHubExit')]

harness = r'''
using System;
using System.IO;
using System.Threading;
using System.Threading.Tasks;
using System.ComponentModel;
using System.Diagnostics;
using System.Text.RegularExpressions;
using System.Collections.Concurrent;
using ThreeSM.EnduranceConnector;

class EventWaitHandle : System.Threading.EventWaitHandle {
    static readonly ConcurrentDictionary<string, EventWaitHandle> events = new ConcurrentDictionary<string, EventWaitHandle>();
    public EventWaitHandle(bool initial, EventResetMode mode, string name):base(initial, mode){ events[name]=this; }
    public static new EventWaitHandle OpenExisting(string name) => events[name];
    public bool ThrowOnSet;
    public new bool Set(){if(ThrowOnSet) throw new IOException(); return base.Set();}
    protected override void Dispose(bool disposing) { /* shared handles live until test exit */ }
}
class Stopwatch {
    public static TimeSpan Age;
    public static Stopwatch StartNew(){Age=TimeSpan.Zero;return new Stopwatch();}
    public TimeSpan Elapsed=>Age;
}
class Process : IDisposable {
    public static bool Exited,Unreadable;
    public bool HasExited=>Unreadable?throw new Win32Exception():Exited;
    public static EventWaitHandle Cancel,Closed;
    public static Process GetCurrentProcess()=>new Process();
    public Process MainModule=>this;
    public string FileName=>"SimHubWPF.exe";
    public int Id=>1;
    public DateTime StartTime=>DateTime.UtcNow;
    public void Dispose(){}
    public static Process Start(ProcessStartInfo info){
        Host.Starts++;
        var name=info.Arguments.Split(new[]{"--ready-event "},StringSplitOptions.None)[1].Trim('"');
        if(name.Contains(".AutoReady.")){
            Cancel=EventWaitHandle.OpenExisting(name+".Cancel");
            Closed=EventWaitHandle.OpenExisting(name+".Closed");
        }
        Host.Worker=Task.Run(()=>Host.Helper(name));
        return new Process();
    }
}
class Application {
    public static Application Current=new Application();
    public Application Dispatcher=>this;
    public Application MainWindow=>this;
    public event EventHandler Closed;
    public event CancelEventHandler Closing;
    public bool Detached=>Closed==null && Closing==null;
    public bool SkipClosing,ForceClosed;
    public Action<CancelEventArgs> AfterClosing;
    public bool Cancel;
    public int Calls,Closes;
    public BlockingCollection<Action> Queue=new BlockingCollection<Action>();
    public Application BeginInvoke(Action action){
        completion=new TaskCompletionSource<bool>();
        Queue.Add(()=>{action(); completion.SetResult(true);}); return this;
    }
    TaskCompletionSource<bool> completion;
    public Task Task=>completion.Task;
    public bool Abort()=>throw new Exception("unexpected timeout");
    public void Drain(){if(!Queue.TryTake(out var action,3000)) throw new Exception("no dispatch"); action();}
    public void Close(){
        Calls++;
        var args=new CancelEventArgs(Cancel);
        if(!SkipClosing) Closing?.Invoke(this,args);
        AfterClosing?.Invoke(args);
        if(!args.Cancel || ForceClosed){Closes++; Closed?.Invoke(this,EventArgs.Empty);}
    }
}
class SimHub { public static SimHub Logging=new SimHub(); public SimHub Current=>this;
    public bool ClaimedOpen;
    public bool ReportedSuccess;
    public void Info(string s){ReportedSuccess|=s.Contains("SimHub-venster gesloten voor auto-update");}
    public void Warn(string s){ClaimedOpen|=s.Contains("bleef open");Console.WriteLine(s);} public void Error(string s)=>throw new Exception(s); }
class MessageBox { public static int Show(params object[] args)=>1; }
enum MessageBoxButton {YesNo}
enum MessageBoxImage {Question}
class MessageBoxResult {public const int Yes=1;}
class UpdaterState {public string state="STAGED", pendingUpdateVersion="2.0.0.0",pendingStagedDll="stage.dll",lastUpdateErrorCode,lastUpdateResult;}
class VersionResponse {public string Version,DllUrl,Sha256,FileName,Signature; public long ByteLength;}
class Host {
    Host Settings=>this;
    readonly object _settingsGate=new object();
    readonly CancellationTokenSource _shutdown=new CancellationTokenSource();
    readonly AutoUpdateIdleGate _idle=new AutoUpdateIdleGate(TimeSpan.FromMinutes(30));
    Host _sendClock=>this;
    long ElapsedMilliseconds=16000,LastAutoUpdateRestartUtcTicks,_autoApplyBlockedUntilUtcTicks;
    DateTime UtcNow=DateTime.UtcNow;
    bool AutoUpdateEnabled=true;
    int _ending,_updateInstallBusy,_sendBusy,Saves;
    int Launches;
    Action BeforeClaim;
    long _lastAutoApplyCheckUnixMs;
    Task tickWorker;
    Task Attempt(bool timer){
        if(timer) return Task.Run(Timer);
        tickWorker=null; Minute();
        return tickWorker ?? throw new Exception("minute worker not scheduled");
    }
    UpdaterState _updaterState=new UpdaterState();
    string LastKnownRemoteVersion="2.0.0.0",LastKnownRemoteSha256="hash",LastKnownRemoteFileName="stage.dll",LastKnownRemoteSignature="signature",LastKnownRemoteDllUrl="https://localhost/stage.dll";
    long LastKnownRemoteByteLength=1;
    Version LocalVersion=new Version(1,0,0,0);
    Action DuringSave;
    void SaveCommonSettings(string key,Host value){
        Check(Monitor.IsEntered(_settingsGate),"close budget saved under settings lock");
        Saves++; DuringSave?.Invoke();
        File.WriteAllText(key, value.LastAutoUpdateRestartUtcTicks.ToString());
    }
    void SetUpdateStatus(string text){}
    void SetUpdaterState(UpdaterState state){_updaterState=state;}
    string NormalizeSha256(string hash)=>hash;
    string ComputeSha256(string path)=>"hash";
    string QuoteArgument(string s)=>"\""+s+"\"";
    Uri BuildPluginDownloadUri(Version version)=>new Uri(LastKnownRemoteDllUrl);
    Task<string> StageUpdateAsync(Version v)=>Task.FromResult(StagedDllFor(v));
    bool ValidateReleaseManifest(VersionResponse info,Version v)=>info.Version==v.ToString();
    string StagedDllFor(Version v)=>"stage.dll";
    void ExtractUpdater(string file)=>File.WriteAllText(file,"test");
    public static Task<int> Worker;
    public static int Starts,Waiting,Installs;
    static bool TimeoutExit;
    static ManualResetEventSlim Acquired=new ManualResetEventSlim(),Proceed=new ManualResetEventSlim();
    static Process AcquireSimHubProcess(int id,long ticks,string path,bool noRestart){
        Acquired.Set(); if(!Proceed.Wait(3000)) throw new Exception("handshake blocked"); return new Process();
    }
    static void WaitForSimHubExit(Process p,bool noRestart,TimeSpan timeout){if(TimeoutExit)throw new TimeoutException();}
    static void SetWaitingForRestart(string file,string v,int pid){Waiting++;}
    static void Log(string text){}
    public static int Helper(string readyEventName){
        int pid=1; long startedUtcTicks=1; string simHubPath="SimHubWPF.exe",staged="stage.dll";
        bool noRestart=false; Version expectedVersion=new Version(2,0,0,0); Process simHubProcess;
''' + handshake + '\nInstalls++; return 0; }\n' + signal + callers + r'''
    static int failures;
    static void Check(bool ok,string name){Console.WriteLine((ok?"PASS ":"FAIL ")+name);if(!ok) failures++;}
    void Tick(bool game,long ms){ElapsedMilliseconds+=ms; UtcNow=UtcNow.AddMilliseconds(ms); _idle.Observe(game,ElapsedMilliseconds);}
    void Run(string mode){
        var ui=Application.Current=new Application();
        Starts=Waiting=Installs=0; Worker=null; Acquired.Reset(); Proceed.Reset();
        TimeoutExit=mode!="normal";
        Tick(false,0);
        if(mode=="manual"){
            _updaterState.state="WAITING_FOR_RESTART"; TryAutoApplyUpdate(false,true);
            Check(Starts==0,"WAITING is not automatically launched");
            AutoUpdateEnabled=false; Tick(true,1); Proceed.Set(); InstallAvailableUpdateAsync().GetAwaiter().GetResult(); ui.Drain();
            Check(Worker.Wait(3000) && Waiting==1 && Installs==0 && ui.Closes==1 && Saves==0,"manual confirmation bypasses idle; exit timeout writes WAITING");return;
        }
        ui.Cancel=mode=="cancel";
        var call=Task.Run(()=>TryAutoApplyUpdate(false,true));
        if(!Acquired.Wait(3000))throw new Exception("helper not started");
        if(mode=="handshake")Tick(true,1);
        Proceed.Set();
        if(!SpinWait.SpinUntil(()=>ui.Queue.Count>0 || call.IsCompleted,3000))throw new Exception("dispatch blocked");
        if(mode=="queued")Tick(true,1);
        if(ui.Queue.Count>0){Check(Saves==0 && _updateInstallBusy==1,mode+" pending holds slot without spending budget");ui.Drain();}
        if(!call.Wait(3000)||!Worker.Wait(3000))throw new Exception("worker stuck");
        if(mode=="waiting"){
            Check(Waiting==1 && Installs==0 && ui.Closes==1 && Saves==1,"confirmed auto close but process stays alive: WAITING");
        }else if(mode!="normal"){
            Check(ui.Calls==(ui.Cancel?1:0) && ui.Closes==0 && Saves==0 && LastAutoUpdateRestartUtcTicks==0 && _updateInstallBusy==0,mode+" no close or budget");
            Check(Waiting==0 && Installs==0 && _updaterState.state=="STAGED",mode+" helper withdrawn; no WAITING");
            Tick(false,1799999); TryAutoApplyUpdate(false,false); Check(Starts==1,mode+" no early retry");
            Tick(false,2); TimeoutExit=false; ui.Cancel=false;
            var retry=Task.Run(()=>TryAutoApplyUpdate(false,false));
            SpinWait.SpinUntil(()=>ui.Queue.Count>0 || retry.IsCompleted,3000);
            if(ui.Queue.Count>0)ui.Drain();
            Check(retry.Wait(3000) && Worker.Wait(3000) && Starts==2 && ui.Closes==1 && Saves==1 && Installs==1,mode+" automatic retry after 30m+1ms");
        }else{
            Check(Saves==1 && LastAutoUpdateRestartUtcTicks==UtcNow.Ticks && Installs==1 && ui.Closes==1,"normal close committed once");
            Tick(false,86399999); TryAutoApplyUpdate(false,false); Check(Starts==1,"24h limiter");
            Tick(false,1); var next=Task.Run(()=>TryAutoApplyUpdate(false,false)); ui.Drain();
            Check(next.Wait(3000) && Worker.Wait(3000) && Starts==2 && Saves==2,"24h boundary reopens");
        }
    }
    void ClosingRace(string mode){
        var ui=Application.Current=new Application();
        Starts=Waiting=Installs=0; Worker=null; Acquired.Reset(); Proceed.Reset();
        TimeoutExit=false; Tick(false,0);
        ui.SkipClosing=mode=="missing";
        ui.ForceClosed=mode=="ignored" || mode=="lateIgnored";
        int foreignSlot=mode=="busy"?1:mode=="otherClose"?2:0;
        CancelEventHandler earlier=(sender,args)=>{
            if(foreignSlot!=0) _sendBusy=foreignSlot;
            if(mode=="game" || mode=="ignored") _idle.Observe(true,ElapsedMilliseconds);
            if(mode=="disabled") AutoUpdateEnabled=false;
            if(mode=="ending") _ending=1;
            if(mode=="prior") args.Cancel=true;
        };
        ui.Closing+=earlier;
        int slot=-1;
        bool veto=false;
        ui.AfterClosing=args=>{
            slot=Volatile.Read(ref _sendBusy);
            veto=args.Cancel;
            if(mode=="late" || mode=="lateIgnored") args.Cancel=true;
            if(mode=="throw") throw new InvalidOperationException();
        };
        var call=Task.Run(()=>TryAutoApplyUpdate(false,true));
        if(!Acquired.Wait(3000)) throw new Exception("no helper");
        Check(_sendBusy==0,mode+" no send claim during handshake");
        Proceed.Set(); ui.Drain();
        if(!call.Wait(3000)||!Worker.Wait(3000)) throw new Exception("worker stuck");
        ui.Closing-=earlier;
        bool success=mode=="allowed";
        Check(ui.Calls==1 && veto==(foreignSlot!=0 || mode=="game" || mode=="ignored" || mode=="disabled" || mode=="ending" || mode=="prior"),mode+" Closing veto");
        Check(slot==(mode=="busy"?1:mode=="prior" || mode=="missing"?0:2),mode+" send ownership during close");
        Check(ui.Detached && _updateInstallBusy==0 && _sendBusy==foreignSlot,mode+" cleanup preserves sender");
        Check(ui.Closes==(success || ui.SkipClosing || ui.ForceClosed?1:0) && Installs==(success?1:0) && Waiting==0 && Saves==(success?1:0)
            && LastAutoUpdateRestartUtcTicks==(success?UtcNow.Ticks:0) && _autoApplyBlockedUntilUtcTicks==(success?0:UtcNow.AddMinutes(30).Ticks),mode+" only authorized Closed commits");
    }
    void Handoff(string fault,string phase){
        var ui=Application.Current=new Application();
        SimHub.Logging=new SimHub();
        File.Delete("ConnectorSettings");
        Process.Exited=Process.Unreadable=false;
        Starts=Waiting=Installs=0; Acquired.Reset(); Proceed.Set(); TimeoutExit=false;
        Tick(false,0);
        Action invalidate=()=>{
            if(fault=="exit") Process.Exited=true;
            if(fault=="setThrow") Process.Closed.ThrowOnSet=true;
            if(fault=="unreadable") Process.Unreadable=true;
            if(fault=="cancel") Process.Cancel.Set();
            if(fault=="deadline") Stopwatch.Age=TimeSpan.FromMinutes(2);
        };
        CancelEventHandler earlier=(sender,args)=>invalidate();
        EventHandler closed=(sender,args)=>invalidate();
        if(phase=="closing") ui.Closing+=earlier;
        if(phase=="closed") ui.Closed+=closed;
        bool acceptedDuringSave=false;
        if(phase=="save") DuringSave=()=>{
            // Hold persistence until the real helper handshake has progressed.
            acceptedDuringSave=Worker.Wait(2000) && Installs==1 && LastAutoUpdateRestartUtcTicks==UtcNow.Ticks;
            Stopwatch.Age=TimeSpan.FromMinutes(3);
            if(fault=="throw") throw new IOException();
        };
        var call=Task.Run(()=>TryAutoApplyUpdate(false,true));
        if(!SpinWait.SpinUntil(()=>ui.Queue.Count>0,3000)) throw new Exception("no dispatch");
        if(phase=="dispatch") invalidate();
        ui.Drain();
        if(!call.Wait(3000)||!Worker.Wait(3000)) throw new Exception("worker stuck");
        ui.Closing-=earlier; ui.Closed-=closed;
        bool sent=phase=="save";
        string id=fault+"/"+phase;
        Check(ui.Calls==(phase=="dispatch"?0:1) && ui.Closes==(sent || phase=="closed"?1:0)
            && (ui.Closes==0 || !SimHub.Logging.ClaimedOpen),id+" close and report");
        Check(Process.Closed.WaitOne(0)==sent && Process.Cancel.WaitOne(0)==!sent && Installs==(sent?1:0)
            && Waiting==0 && acceptedDuringSave==sent,id+" helper before Save");
        Check(SimHub.Logging.ReportedSuccess==sent && _autoApplyBlockedUntilUtcTicks==(sent?0:UtcNow.AddMinutes(30).Ticks),id+" signal outcome and backoff");
        bool charged=phase=="closed" || phase=="save";
        Check(Saves==(charged?1:0) && LastAutoUpdateRestartUtcTicks==(charged?UtcNow.Ticks:0),id+" close budget");
        Check(ui.Detached && _sendBusy==0 && _updateInstallBusy==0,id+" cleanup");
        if(phase=="closed"){
            // Preserve the first close's settings even if an early retry wrongly saves again.
            File.Delete("first-close");
            if(File.Exists("ConnectorSettings")) File.Move("ConnectorSettings","first-close");
            new Host().Reopen(id,UtcNow,TimeSpan.FromMinutes(5),false);
            new Host().Reopen(id,UtcNow,TimeSpan.FromHours(24)-TimeSpan.FromTicks(1),false);
            new Host().Reopen(id,UtcNow,TimeSpan.FromHours(24),true);
        }
    }
    void Reopen(string id,DateTime first,TimeSpan delay,bool eligible){
        // Fresh STAGED host: only the saved setting survives, not the 30-minute RAM backoff.
        const string key="first-close";
        LastAutoUpdateRestartUtcTicks=File.Exists(key)?long.Parse(File.ReadAllText(key)):0;
        UtcNow=first+delay;
        id+=" reopen "+delay;
        Check(LastAutoUpdateRestartUtcTicks==first.Ticks,id+" persisted brake");
        var ui=Application.Current=new Application();
        SimHub.Logging=new SimHub();
        Process.Exited=Process.Unreadable=false;
        Starts=Waiting=Installs=0; Worker=null; Acquired.Reset(); Proceed.Set();
        Tick(false,0);
        var call=Task.Run(()=>TryAutoApplyUpdate(!CanAutoRestart(),true));
        if(!SpinWait.SpinUntil(()=>ui.Queue.Count>0 || call.IsCompleted,3000)) throw new Exception("reopen blocked");
        if(ui.Queue.Count>0) ui.Drain();
        if(!call.Wait(3000) || (Worker!=null && !Worker.Wait(3000))) throw new Exception("reopen stuck");
        int expected=eligible?1:0;
        Check(Starts==expected && ui.Calls==expected && ui.Closes==expected && Saves==expected
            && LastAutoUpdateRestartUtcTicks==(eligible?UtcNow:first).Ticks,id+" close budget");
        Check(Installs==expected && Waiting==0 && SimHub.Logging.ReportedSuccess==eligible,id+" handoff");
    }
    void Settle(Task call){
        var ui=Application.Current;
        if(!SpinWait.SpinUntil(()=>ui.Queue.Count>0 || call.IsCompleted,3000)) throw new Exception("no decision");
        if(ui.Queue.Count>0) ui.Drain();
        if(!call.Wait(3000) || (Worker!=null && !Worker.Wait(3000))) throw new Exception("attempt stuck");
    }
    void Overlap(bool parkedTimer,string outcome,bool exact){
        var ui=Application.Current=new Application();
        Process.Exited=Process.Unreadable=false;
        Starts=Waiting=Installs=0; Worker=null; Acquired.Reset(); Proceed.Set(); TimeoutExit=false;
        Tick(false,0);
        string id=(parkedTimer?"timer":"minute")+" parked / "+outcome+(exact?" exact":" early");
        using(var parked=new ManualResetEventSlim()) using(var resume=new ManualResetEventSlim()){
            BeforeClaim=()=>{parked.Set(); resume.Wait();};
            var delayed=Attempt(parkedTimer);
            bool veto=outcome=="veto",lost=outcome=="lost";
            var expiry=UtcNow+(veto?TimeSpan.FromMinutes(30):TimeSpan.FromHours(24));
            long budget=veto?0:UtcNow.Ticks, backoff=veto || lost?UtcNow.AddMinutes(30).Ticks:0;
            try{
                if(!parked.Wait(3000)) throw new Exception("no pre-claim barrier");
                BeforeClaim=null;
                ui.Cancel=veto;
                EventHandler lose=(sender,args)=>Process.Exited=true;
                if(lost) ui.Closed+=lose;
                Settle(Attempt(!parkedTimer));
                ui.Cancel=false; ui.Closed-=lose; Process.Exited=false;
                Check(Launches==1 && Starts==1 && ui.Calls==1 && ui.Closes==(veto?0:1) && Installs==(lost||veto?0:1)
                    && LastAutoUpdateRestartUtcTicks==budget && _autoApplyBlockedUntilUtcTicks==backoff && _updateInstallBusy==0,id+" winner");
                UtcNow=exact?expiry:expiry.AddTicks(-1); Tick(false,0);
            }finally{resume.Set();}
            Settle(delayed);
            if(!exact){
                Check(Launches==1 && Starts==1 && ui.Calls==1 && Saves==(veto?0:1) && _updateInstallBusy==0
                    && LastAutoUpdateRestartUtcTicks==budget && _autoApplyBlockedUntilUtcTicks==backoff,id+" refused without extension");
                UtcNow=expiry; Tick(false,0); Settle(Attempt(true));
            }
            Check(Launches==2 && Starts==2 && ui.Calls==2 && Saves==(veto?1:2) && LastAutoUpdateRestartUtcTicks==expiry.Ticks
                && _updateInstallBusy==0 && _sendBusy==0 && ui.Detached,id+" free at deadline");
        }
    }
    void Withdraw(string reason){
        Tick(false,0);
        BeforeClaim=()=>{
            if(reason=="end") _ending=1;
            if(reason=="off") AutoUpdateEnabled=false;
            if(reason=="game") Tick(true,1);
            if(reason=="busy") _sendBusy=1;
            if(reason=="stale") ElapsedMilliseconds+=5001;
        };
        Timer();
        Check(Launches==0 && _updateInstallBusy==0 && _autoApplyBlockedUntilUtcTicks==0
            && _sendBusy==(reason=="busy"?1:0),reason+" before claim: no attempt or cooldown");
    }
    static int Main(){
        File.WriteAllText("stage.dll","x");
        foreach(string reason in new[]{"end","off","game","busy","stale"}) new Host().Withdraw(reason);
        foreach(string mode in new[]{"handshake","queued","cancel","normal","waiting","manual"}) new Host().Run(mode);
        foreach(string mode in new[]{"allowed","busy","otherClose","game","disabled","ending","prior","late","throw","missing","ignored","lateIgnored"}) new Host().ClosingRace(mode);
        foreach(string fault in new[]{"deadline","exit","unreadable","cancel"})
            foreach(string phase in new[]{"dispatch","closing","closed"}) new Host().Handoff(fault,phase);
        foreach(string fault in new[]{"slow","throw"}) new Host().Handoff(fault,"save");
        new Host().Handoff("setThrow","closed");
        foreach(bool timer in new[]{true,false}) foreach(string outcome in new[]{"veto","closed","lost"})
            foreach(bool exact in new[]{false,true}) new Host().Overlap(timer,outcome,exact);
        return failures;
    }
}
'''
with tempfile.TemporaryDirectory() as tmp:
    path = Path(tmp)
    (path / 'Test.csproj').write_text('<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework><OutputType>Exe</OutputType><LangVersion>7.3</LangVersion></PropertyGroup></Project>')
    (path / 'Test.cs').write_text(harness)
    (path / 'UpdateVersionPolicy.cs').write_bytes((plugin / 'UpdateVersionPolicy.cs').read_bytes())
    raise SystemExit(subprocess.run(['dotnet', 'run'], cwd=tmp, timeout=60).returncode)
