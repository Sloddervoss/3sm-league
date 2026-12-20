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
    protected override void Dispose(bool disposing) { /* shared handles live until test exit */ }
}
class Process : IDisposable {
    public static Process GetCurrentProcess()=>new Process();
    public Process MainModule=>this;
    public string FileName=>"SimHubWPF.exe";
    public int Id=>1;
    public DateTime StartTime=>DateTime.UtcNow;
    public void Dispose(){}
    public static Process Start(ProcessStartInfo info){
        Host.Starts++;
        var name=info.Arguments.Split(new[]{"--ready-event "},StringSplitOptions.None)[1].Trim('"');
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
    public void Info(string s){} public void Warn(string s)=>Console.WriteLine(s); public void Error(string s)=>throw new Exception(s); }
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
    UpdaterState _updaterState=new UpdaterState();
    string LastKnownRemoteVersion="2.0.0.0",LastKnownRemoteSha256="hash",LastKnownRemoteFileName="stage.dll",LastKnownRemoteSignature="signature",LastKnownRemoteDllUrl="https://localhost/stage.dll";
    long LastKnownRemoteByteLength=1;
    Version LocalVersion=new Version(1,0,0,0);
    void SaveCommonSettings(string key,Host value){Saves++;}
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
    static int Main(){
        File.WriteAllText("stage.dll","x");
        foreach(string mode in new[]{"handshake","queued","cancel","normal","waiting","manual"}) new Host().Run(mode);
        foreach(string mode in new[]{"allowed","busy","otherClose","game","disabled","ending","prior","late","throw","missing","ignored","lateIgnored"}) new Host().ClosingRace(mode);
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
