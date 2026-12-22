using GameReaderCommon;
using SimHub.Plugins;
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Reflection;
using System.Runtime.CompilerServices;
using System.Runtime.Serialization.Json;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;

namespace ThreeSM.EnduranceConnector
{
    [PluginDescription("Stuurt laagfrequente iRacing-telemetry adviserend via de beveiligde 3SM-relay; lokale fallback blijft beschikbaar.")]
    [PluginAuthor("3Stripe Motorsport")]
    [PluginName("3SM Endurance Connector")]
    public sealed class EnduranceConnectorPlugin : IPlugin, IDataPlugin, IWPFSettingsV2, INotifyPropertyChanged
    {
        private const string ProductionRelayBaseUrl = "https://api.3stripemotorsport.cc/functions/v1";
        private const string V3IngestFunction = "simhub-ingest-v3";
        // Release channel for the version check. TEST/canary builds append "?channel=canary"
        // so designated testers receive TEST manifest releases; STABLE builds leave this
        // empty (plain GET, stable manifest). Set per release branch — never user-facing.
        private const string ReleaseChannelQuery = "";
        // 0.4.1: hard cap on opponents per snapshot (bounded payload; proven grid headroom).
        private const int MaxOpponentsPerSnapshot = 40;
        // 0.7.0: harde payloadgrens voor één frame. Het bandenblok duwt een vol veld richting
        // de 24.576-grens van de relay, dus boven deze drempel snoeien we in vaste volgorde
        // (zie SerializeWithinBudget). Server en plugin delen dezelfde marge.
        private const int MaxPayloadBytes = 24000;
        private const long MaxUpdateBytes = 5 * 1024 * 1024;
        private const string ReleasePublicKeyXml = "<RSAKeyValue><Modulus>623ziGDiaH7x+n1WwVv4lp+CswGiM4b/+h410wt1IBXZc+xeIoJbS2GnSU+wCgsUD1Ek4Eup0XKumuyuEvkZYUJ7zzLuIV5qBj9jk1lSnZmp4ibMyanmhJOIxsuSzylpNV9ru2QAuJQLpK9Jahk8vbOjSaNaaO1ZxKP0U0Xxy79N/9vutjdO6dW9r2MzQUP5KNGCTBlgHwm5Kn3KujtyV3EB5jeFbwl0L1G5R2taan6wzrcSLtNKrJACbm/bLvOijAvUAjpVH7+ThUPY/w9womXuxtWCPFT0cp7wq9rBieOEFjWxFLSkr9uZ/Z+gWyuBINrGJ7gLGuONvNq3TbqkwRmnPu91hstTQR5EfLDduohdfsRW6g+BHUNgZFo9cheM/NpJx6vpZ61Rzjw46Bu8QVCInRW7W43u4e/Xb9CjlPEf6ou8jnEeUY9ZgDOKhs7oHbDg3072GIPTc/8HJjATN6YlnTU0tqB43zElN2BrWc/aFqqTdrXce9vEEqPclWVT</Modulus><Exponent>AQAB</Exponent></RSAKeyValue>";
        private readonly HttpClient _http;
        private long _v3DispatchTicks = -1;

        public EnduranceConnectorPlugin()
        {
            _http = new HttpClient(new V3ClockHandler(this)) { Timeout = TimeSpan.FromSeconds(4) };
        }

        // Legacy and mixed V3 share this final local handoff, after their launch guards.
        private sealed class V3ClockHandler : DelegatingHandler
        {
            private static readonly Uri Ingest = BuildRelayEndpoint(V3IngestFunction);
            private readonly EnduranceConnectorPlugin _owner;

            internal V3ClockHandler(EnduranceConnectorPlugin owner)
                : base(new HttpClientHandler { AllowAutoRedirect = false }) { _owner = owner; }

            protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
            {
                if (request.Method != HttpMethod.Post || request.RequestUri != Ingest)
                    return base.SendAsync(request, token);

                // Include synchronous launch time (even on throw), not the wait for a reply.
                try { return base.SendAsync(request, token); }
                finally { Interlocked.Exchange(ref _owner._v3DispatchTicks, _owner._sendClock.ElapsedTicks); }
            }
        }

        private readonly CancellationTokenSource _shutdown = new CancellationTokenSource();
        private readonly object _sendGate = new object();
        private readonly object _settingsGate = new object();
        private readonly WearLaunchGate _wearLaunch = new WearLaunchGate();
        private readonly Stopwatch _sendClock = Stopwatch.StartNew();
        private readonly Stopwatch _stintClock = new Stopwatch();
        private readonly SelfRatingSync _selfRating = new SelfRatingSync();
        private readonly PaceCaptureBuffer _paceCapture = new PaceCaptureBuffer();
        private readonly LapAttributionEngine _lapAttribution = new LapAttributionEngine();
        private readonly List<LapTimeDto> _pendingLapTimes = new List<LapTimeDto>();
        private string _lapSessionKey;
        private readonly PaceSourceSelector _paceSources = new PaceSourceSelector();
        private double[] _paceSectorStarts;
        private Dictionary<string,int> _paceCarIndices = new Dictionary<string,int>(StringComparer.Ordinal);
        private string _paceMetadataKey;
        private string _paceClockSource;
        private double _paceLastClock = -1;
        private long? _paceLastTick;
        private int? _paceLastPlayerLap;
        private double _paceMetadataAt = -1, _paceSampleAt = -1;
        private readonly SessionTelemetryReader _sessionTime = new SessionTelemetryReader();
        // 0.7.0: onthoudt de laatst gezien wear/karkas en bevriest die op de pit-entry-flank.
        private readonly TyreSnapshotTracker _tyreTracker = new TyreSnapshotTracker();
        // De inrit kiest één route. Stopbewijs blijft ook bij aparte aflevering beschikbaar.
        private readonly object _visitGate = new object();
        private readonly PitVisitLearner _pitVisits = new PitVisitLearner();
        private PitVisitDelivery _visitDelivery;
        private string _visitBinding;
        private bool _visitInitialized, _visitHadGrant;
        private bool _visitOptedOut;
        private int _visitEdits;
        private bool _visitPurgePending;
        private long _visitRequest, _visitEpoch, _visitRequestGeneration;
        private string _visitVersion;
        private PitVisitDelivery _facts, _requestedFacts, _requestedVisits;
        private long _factRequestGeneration;
        private long? _factWindow;
        private PitVisitTick _factOrigin;
        private string _visitSegment;
        private TelemetrySample _visitSample;
        private PitGateSdk _visitSdk;
        private long? _gateEpoch;
        private long? _factTick;
        private double _factSimSince;
        private readonly PitwallWire _pitwallWire = new PitwallWire();
        private readonly SectorProgressMonitor _sectorProgress = new SectorProgressMonitor();
        private long _lastSectorLayoutProbeMs = -3000;

        private long _sequence = -1;
        private long _lastQueuedMilliseconds;
        private int _sendBusy;
        private readonly IngestRejectionGate _rejections = new IngestRejectionGate();
        private int _ending;
        private Task _activeSend = Task.FromResult(0);
        private Task<bool> _activePairing = Task.FromResult(false);
        private int _pairingBusy;
        private int _updateCheckBusy;
        private int _updateInstallBusy;
        private int _updateStageBusy;
        private readonly AutoUpdateIdleGate _idle = new AutoUpdateIdleGate(TimeSpan.FromMinutes(30));
        private long _lastAutoApplyCheckUnixMs;
        private long _autoApplyBlockedUntilUtcTicks;
        private string _deviceToken = string.Empty;
        private bool _gameWasRunning;
        private string _sessionId;
        private string _status = "Nog niet gestart";
        private string _lastTelemetrySummary = "Nog geen succesvolle telemetryverzending.";
        private string _updateStatus = "Updatecontrole nog niet gestart.";
        private bool _updateAvailable;
        private UpdaterStateStore _updaterStateStore;
        private volatile UpdaterState _updaterState;
        private readonly object _diagnosticsGate = new object();
        private DiagnosticsClient _diagnostics;
        private OverlayPropertyPublisher _overlayPublisher;
        private OverlayClient _overlayClient;
        // Laatst opgeloste vlaggen (wire-namen) voor session.flags. Alleen gebruikt om
        // wijzigingen te loggen; de payload wordt per tick opnieuw bepaald.
        private string[] _lastFlagNames;
        private uint? _pitRaceFlags;
        private string _lastRatingLogSummary;
        private DateTime _lastRatingLogUtc = DateTime.MinValue;
        // 0.7.1: hek voor het bandenblok (wijziging of één keer per interval).
        private readonly TyrePublishGate _tyreGate = new TyrePublishGate();
        // 0.7.2.0: directe lezer van de iRacing-shared-memory, read-only. Lazy: zonder
        // iRacing bestaat de map niet en blijft elke waarde null; de plugin werkt door.
        private IrSdkMemoryReader _irSdk;
        // Meetlaag (0.7.2.0). Vier velden, één keer gevuld in Init. Blijft het geheel null
        // (bijvoorbeeld omdat de map niet beschrijfbaar is), dan loopt de gewone telemetrie
        // gewoon door: meten is een toevoeging, geen voorwaarde.
        private MeasurementOutbox _measurementOutbox;
        private MeasurementPipeline _measurementPipeline;
        private ObservationProducerHost _observationHost;
        // S2E1: memory-only readiness. Created once with the host; no disk, timer,
        // extra POST or control capability. Without a legitimate policy fact every
        // response keeps this false.
        private ObservationReadinessCache _observationReadiness;
        private readonly Stopwatch _readinessClock = Stopwatch.StartNew();
        private string _lastObservationCaptureDiagnostic;
        private MeasurementSender _measurementSender;
        private ConnectorControlClient _controlClient;

        public PluginManager PluginManager { get; set; }
        public ConnectorSettings Settings { get; internal set; }
        private ImageSource _pictureIcon;
        public ImageSource PictureIcon
        {
            get
            {
                if (_pictureIcon == null) _pictureIcon = LoadIconResource("Assets.plugin-icon.png");
                return _pictureIcon;
            }
        }
        public string LeftMenuTitle { get { return "3SM"; } }
        public string InstalledVersion { get { return LocalVersion.ToString(); } }
        // De geladen assemblyversie: het ijkpunt voor de updatevergelijking.
        private Version LocalVersion { get { return GetType().Assembly.GetName().Version; } }
        public string Status
        {
            get { return (UpdateRequired ? "Update verplicht · telemetrie gepauzeerd" : _status) + _measurementOutbox?.StatusSuffix; }
            private set { SetStatus(value); }
        }
        public string LastTelemetrySummary { get { return _lastTelemetrySummary; } }
        public bool UpdateRequired { get { return _rejections.UpdateRequired; } }
        public string UpdateStatus { get { return UpdateRequired && _updateStatus != null && _updateStatus.StartsWith("Actueel", StringComparison.Ordinal)
            ? "Nog geen nieuwere versie aangeboden. Controleer later opnieuw." : _updateStatus; } }
        public bool UpdateAvailable { get { return _updateAvailable; } }
        public bool IsPaired { get { lock (_settingsGate) return !string.IsNullOrWhiteSpace(_deviceToken) && !string.IsNullOrWhiteSpace(Settings.DeviceId) && !string.IsNullOrWhiteSpace(Settings.BoundOwnerUserId); } }
        public event PropertyChangedEventHandler PropertyChanged;

        public void Init(PluginManager pluginManager)
        {
            PluginManager = pluginManager;
            Settings = this.ReadCommonSettings<ConnectorSettings>("ConnectorSettings", () => new ConnectorSettings());
            if (Settings.SchemaVersion < 4)
            {
                if (Settings.SchemaVersion < 2) Settings.UseCentralRelay = false;
                if (Settings.SchemaVersion < 4) Settings.DiagnosticsEnabled = true;
                Settings.SchemaVersion = 4;
                this.SaveCommonSettings("ConnectorSettings", Settings);
            }
            if (Settings.SchemaVersion < 8)
            {
                // 0.7.2.0: de vlaggenmodule (panelen, presets, LED-boxen) en de research-opname
                // zijn vervallen. De oude trappen 5, 6 en 7 pasten alleen instellingen aan
                // die niet meer bestaan; het schemanummer gaat daarom in één keer naar 8.
                // Een bestaande configuratie houdt alles wat er nog toe doet.
                Settings.SchemaVersion = 8;
                this.SaveCommonSettings("ConnectorSettings", Settings);
            }
            InitUpdaterStateStore();
            _deviceToken = UnprotectToken(Settings.DeviceTokenProtected);

            // Overlay: properties publiceren en het Dash Studio-template installeren.
            _overlayPublisher = new OverlayPropertyPublisher(pluginManager, GetType(), "THREESM.Overlay");
            var overlayPropertiesRegistered = _overlayPublisher.Register();
            SimHub.Logging.Current.Info("3SM overlay: properties=" + overlayPropertiesRegistered);
            InstallOverlayTemplate(pluginManager);
            try
            {
                _overlayClient = new OverlayClient(
                    BuildRelayEndpoint("simhub-overlay"),
                    Path.Combine(
                        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                        "3SM", "endurance-overlay.json"));
                _overlayClient.SetToken(_deviceToken);
            }
            catch (Exception overlayError)
            {
                _overlayClient = null;
                SimHub.Logging.Current.Warn("3SM overlay: client kon niet worden gestart: " + overlayError.Message);
            }
            if (!string.IsNullOrWhiteSpace(Settings.DeviceTokenProtected) && string.IsNullOrWhiteSpace(_deviceToken))
            {
                SimHub.Logging.Current.Warn("3SM Endurance: opgeslagen DPAPI-device-token is onleesbaar en wordt lokaal verwijderd.");
                Settings.DeviceTokenProtected = string.Empty;
                Settings.DeviceId = string.Empty;
                Settings.BoundRaceId = string.Empty;
                Settings.BoundTeamId = string.Empty;
                Settings.BoundOwnerUserId = string.Empty;
                Settings.UseCentralRelay = false;
                this.SaveCommonSettings("ConnectorSettings", Settings);
            }
            ApplyDiagnosticsSettings();
            _sessionId = "simhub-" + Guid.NewGuid().ToString("N");
            _tyreTracker.Reset();
            _tyreGate.Reset();
            _irSdk = new IrSdkMemoryReader();
            InitMeasurementLayer();
            // Handshake met de server: beleid, geen voorwaarde. Lukt het niet, dan blijft het
            // vaste V3-profiel gelden en merkt de rest van de plugin er niets van.
            RefreshControlPolicy();
            Status = Settings.UseCentralRelay
                ? (IsPaired ? "Gekoppeld · wacht op iRacing" : "Niet gekoppeld · maak een code op de 3SM-site")
                : "Lokale fallback · wacht op iRacing";
            var cachedRemoteVersion = string.IsNullOrWhiteSpace(Settings.LastKnownRemoteVersion) ? "nog niet bekend" : Settings.LastKnownRemoteVersion;
            SetUpdateStatus("Geïnstalleerd " + InstalledVersion + " · serverversie " + cachedRemoteVersion);
            SimHub.Logging.Current.Info("3SM Endurance Connector gestart");
            SimHub.Logging.Current.Info("3SM ratings: V3-opponentkoppeling aangesloten; bron=SessionData.DriverInfo.Drivers; versie=" + InstalledVersion + "; wacht op sessiesnapshot");
            // Veilige, laagfrequente versie-check (max 1x per 24u); faalt stil.
            if (Settings.UseCentralRelay && !Volatile.Read(ref _ending).Equals(1))
            {
                try { Task.Run(async () => await CheckForUpdateAsync(_shutdown.Token, false).ConfigureAwait(false)); }
                catch { /* fire-and-forget; versie-check mag de plugin nooit breken */ }
            }
            // Auto-update (startmoment): staat er al een gedownloade update klaar, dan
            // passen we die kort na het opstarten toe — nooit tijdens een game en met
            // een herstart-budget van 24 uur.
            try
            {
                Task.Run(async () =>
                {
                    try
                    {
                        await Task.Delay(TimeSpan.FromSeconds(15), _shutdown.Token).ConfigureAwait(false);
                        TryAutoApplyUpdate(!CanAutoRestart(), true);
                    }
                    catch (OperationCanceledException) { }
                    catch (Exception ex) { try { SimHub.Logging.Current.Warn("3SM Endurance: auto-update bij starten mislukt: " + ex.Message); } catch { } }
                });
            }
            catch { }
        }

        public Task CheckForUpdateNowAsync()
        {
            return CheckForUpdateAsync(_shutdown.Token, true);
        }

        public async Task InstallAvailableUpdateAsync()
        {
            if (Interlocked.CompareExchange(ref _updateInstallBusy, 1, 0) != 0)
            {
                SetUpdateStatus("Update-installatie loopt al.");
                return;
            }

            try
            {
                string versionText;
                string expectedHash;
                long expectedLength;
                string expectedFileName;
                string expectedSignature;
                lock (_settingsGate)
                {
                    versionText = Settings.LastKnownRemoteVersion;
                    expectedHash = Settings.LastKnownRemoteSha256;
                    expectedLength = Settings.LastKnownRemoteByteLength;
                    expectedFileName = Settings.LastKnownRemoteFileName;
                    expectedSignature = Settings.LastKnownRemoteSignature;
                }

                // Zelfde regel als altijd (UpdateVersionPolicy): leesbaar én strikt nieuwer.
                Version remoteVersion;
                if (!UpdateVersionPolicy.TryParseNewer(versionText, LocalVersion, out remoteVersion))
                    throw new InvalidOperationException("Er staat geen nieuwere update klaar.");

                // RSA-verificatie van de opgeslagen releasemetadata vóór enige download/staging.
                expectedHash = NormalizeSha256(expectedHash);
                var downloadUri = BuildPluginDownloadUri(remoteVersion);
                var manifest = new VersionResponse
                {
                    Version = versionText,
                    DllUrl = downloadUri.AbsoluteUri,
                    Sha256 = expectedHash,
                    ByteLength = expectedLength,
                    FileName = expectedFileName,
                    Signature = expectedSignature,
                };
                if (!ValidateReleaseManifest(manifest, remoteVersion))
                    throw new InvalidDataException("De ondertekende releasemetadata is ongeldig.");

                var confirmation = MessageBox.Show(
                    "3SM " + remoteVersion + " wordt gecontroleerd gedownload en geïnstalleerd.\n\n" +
                    "SimHub sluit daarna af en start automatisch opnieuw. Doorgaan?",
                    "3SM-plugin bijwerken",
                    MessageBoxButton.YesNo,
                    MessageBoxImage.Question);
                if (confirmation != MessageBoxResult.Yes) return;

                var stagedDll = await StageUpdateAsync(remoteVersion).ConfigureAwait(true);

                string launchMessage;
                Exception launchFailure;
                if (!LaunchUpdaterAndExit(remoteVersion, stagedDll, out launchMessage, out launchFailure, automatic: false))
                {
                    // Originele fout opnieuw gooien: de catch-blokken hieronder regelen de
                    // UAC-annulering en de annulering bij afsluiten exact zoals voorheen.
                    if (launchFailure != null) throw launchFailure;
                    throw new InvalidOperationException(launchMessage);
                }

                SetUpdateStatus("Updater gestart · SimHub wordt afgesloten en opnieuw gestart.");
            }
            catch (OperationCanceledException) when (_shutdown.IsCancellationRequested)
            {
                SetUpdaterState(new UpdaterState { state = "IDLE" });
                SetUpdateStatus("Update geannuleerd door afsluiten van SimHub.");
            }
            catch (Win32Exception error) when (error.NativeErrorCode == 1223)
            {
                SetUpdaterState(new UpdaterState { state = "FAILED", lastUpdateErrorCode = "UPDATE_UAC_CANCELLED" });
                SetUpdateStatus("Update geannuleerd bij de Windows-bevestiging.");
            }
            catch (Exception error)
            {
                SetUpdaterState(new UpdaterState { state = "FAILED", lastUpdateErrorCode = "UPDATE_INSTALL_FAILED", lastUpdateResult = "failure:install" });
                SetUpdateStatus("Update-installatie mislukt · " + error.Message);
                SimHub.Logging.Current.Error("3SM Endurance: update-installatie mislukt: " + error);
            }
            finally
            {
                Volatile.Write(ref _updateInstallBusy, 0);
            }
        }

        // Start de externe updater (elevated) met de ready-handshake en sluit SimHub zodat
        // de DLL vervangen kan worden. Herbruikt door de handmatige én de automatische route.
        // Bij een mislukking geeft failure de originele fout terug, zodat de handmatige route
        // zijn bestaande UAC- en annuleringsafhandeling houdt.
        private bool LaunchUpdaterAndExit(Version remoteVersion, string stagedDll, out string message, out Exception failure, bool automatic = true)
        {
            message = null;
            failure = null;
            string expectedHash; long expectedLength;
            lock (_settingsGate)
            {
                expectedHash = NormalizeSha256(Settings.LastKnownRemoteSha256);
                expectedLength = Settings.LastKnownRemoteByteLength;
                // STAGED can come from an earlier process. Never trust a journal path
                // or cached metadata as proof of a verified newer release.
                var manifest = new VersionResponse {
                    Version = Settings.LastKnownRemoteVersion, DllUrl = Settings.LastKnownRemoteDllUrl,
                    Sha256 = expectedHash, ByteLength = expectedLength,
                    FileName = Settings.LastKnownRemoteFileName, Signature = Settings.LastKnownRemoteSignature
                };
                if (!UpdateVersionPolicy.IsNewer(remoteVersion, LocalVersion)
                    || !string.Equals(stagedDll, StagedDllFor(remoteVersion), StringComparison.OrdinalIgnoreCase)
                    || !ValidateReleaseManifest(manifest, remoteVersion))
                { message = "De opgeslagen update kon niet worden geverifieerd."; return false; }
            }
            try
            {
                var stagingDirectory = Path.GetDirectoryName(stagedDll);
                var updaterExe = Path.Combine(stagingDirectory, "3SM.EnduranceConnector.Updater.exe");
                ExtractUpdater(updaterExe);
                var currentProcess = Process.GetCurrentProcess();
                var simHubPath = Path.GetFullPath(currentProcess.MainModule.FileName);
                if (!string.Equals(Path.GetFileName(simHubPath), "SimHubWPF.exe", StringComparison.OrdinalIgnoreCase))
                { message = "Het actieve SimHub-proces kon niet veilig worden vastgesteld."; return false; }

                var targetDll = Path.GetFullPath(this.GetType().Assembly.Location);
                var expectedTarget = Path.GetFullPath(Path.Combine(Path.GetDirectoryName(simHubPath), "3SM.EnduranceConnector.dll"));
                if (!string.Equals(targetDll, expectedTarget, StringComparison.OrdinalIgnoreCase))
                { message = "De geladen plugin staat niet op het verwachte SimHub-pad; gebruik handmatige installatie."; return false; }
                var installedHash = ComputeSha256(targetDll);
                var readyEventName = "Local\\3SM.EnduranceConnector.Updater."
                    + (automatic ? "AutoReady." : "Ready.") + Guid.NewGuid().ToString("N");
                var arguments =
                    "--pid " + QuoteArgument(currentProcess.Id.ToString()) +
                    " --started-utc-ticks " + QuoteArgument(currentProcess.StartTime.ToUniversalTime().Ticks.ToString()) +
                    " --target " + QuoteArgument(targetDll) +
                    " --staged " + QuoteArgument(stagedDll) +
                    " --sha256 " + QuoteArgument(expectedHash) +
                    " --installed-sha256 " + QuoteArgument(installedHash) +
                    " --length " + QuoteArgument(expectedLength.ToString()) +
                    " --version " + QuoteArgument(remoteVersion.ToString()) +
                    " --simhub " + QuoteArgument(simHubPath) +
                    " --ready-event " + QuoteArgument(readyEventName);

                // Houd de geëxtraheerde helper vast (read-share houdt write/delete-lock af) zodat
                // niemand de helper tussentijds kan vervangen, via dezelfde ready-before-shutdown
                // handshake als de geharde updater verwacht.
                using (var updaterLock = new FileStream(updaterExe, FileMode.Open, FileAccess.Read, FileShare.Read))
                using (var readyEvent = new System.Threading.EventWaitHandle(false, EventResetMode.ManualReset, readyEventName))
                using (var closed = automatic ? new EventWaitHandle(false, EventResetMode.ManualReset, readyEventName + ".Closed") : null)
                using (var cancel = automatic ? new EventWaitHandle(false, EventResetMode.ManualReset, readyEventName + ".Cancel") : null)
                {
                    if (automatic && !CanAutoRestart())
                    { message = "Automatische update uitgesteld tot na de sessie."; return false; }
                    // De helper wacht na Ready twee minuten. Reken conservatief
                    // vanaf vóór Start: ook UAC kan de beschikbare tijd verkorten.
                    var handoff = automatic ? Stopwatch.StartNew() : null;
                    using (var updaterProcess = Process.Start(new ProcessStartInfo
                    {
                        FileName = updaterExe,
                        Arguments = arguments,
                        WorkingDirectory = stagingDirectory,
                        UseShellExecute = true,
                        Verb = "runas",
                    }))
                    {
                        try
                        {
                            if (updaterProcess == null) { message = "De externe updater kon niet worden gestart."; return false; }
                            if (!readyEvent.WaitOne(TimeSpan.FromSeconds(15)))
                            { message = "De externe updater bevestigde zijn proceshandle niet op tijd."; return false; }

                            bool HelperAvailable()
                            {
                                try
                                {
                                    return !updaterProcess.HasExited && !cancel.WaitOne(0)
                                        && handoff.Elapsed < TimeSpan.FromMinutes(2);
                                }
                                catch (Exception) { return false; }
                            }
                            if (RequestUpdateClose(automatic, closed, HelperAvailable)) return true;
                            message = "Update uitgesteld; afsluiten niet bevestigd.";
                            return false;
                        }
                        finally
                        {
                            if (automatic && !closed.WaitOne(0)) cancel.Set();
                        }
                    }
                }
            }
            catch (Exception ex)
            {
                failure = ex;
                message = (ex.InnerException ?? ex).Message;
                return false;
            }
        }

        private bool RequestUpdateClose(bool automatic, EventWaitHandle closed, Func<bool> helperAvailable)
        {
            var application = Application.Current;
            if (application == null || application.Dispatcher == null) return false;
            var dispatcher = application.Dispatcher;
            var operation = dispatcher.BeginInvoke(new Action(() =>
            {
                try
                {
                    var window = application.MainWindow;
                    if (window == null) return;
                    if (automatic && !CanAutoRestart())
                    {
                        SetUpdateStatus("Update uitgesteld · rond eerst je sessie af.");
                        return;
                    }
                    if (!automatic) { window.Close(); return; }

                    // Pas in Closing het zendslot claimen (1 = zender, 2 = sluiten),
                    // na eerdere handlers en nooit tijdens UAC of de ready-handshake.
                    bool claimed = false;
                    CancelEventArgs authorized = null;
                    CancelEventHandler guard = (sender, args) =>
                    {
                        authorized = null;
                        if (args.Cancel) return;
                        if (Interlocked.CompareExchange(ref _sendBusy, 2, 0) != 0)
                        {
                            args.Cancel = true;
                            return;
                        }
                        claimed = true;
                        // Ook na een snelle ACK blijft een nieuwe game een veto.
                        if (!AutoRestartIdle() || !helperAvailable()) args.Cancel = true;
                        else authorized = args;
                    };
                    // Alleen een toegestane, niet geannuleerde sluiting telt.
                    EventHandler commit = (sender, args) =>
                    {
                        if (authorized == null || authorized.Cancel) return;
                        authorized = null;
                        lock (_settingsGate)
                        {
                            // Closed start alleen de exit-wacht, niet de installatie.
                            // Signaleer vóór mogelijk trage opslag; Set is geen ontvangstbewijs.
                            try
                            {
                                if (helperAvailable()) closed.Set();
                            }
                            finally
                            {
                                // De 24u-rem telt elke geautoriseerde automatische sluiting,
                                // ook als de helper wegvalt. Geen bewijs van overdracht of herstart.
                                var now = DateTime.UtcNow;
                                Settings.LastAutoUpdateRestartUtcTicks = now.Ticks;
                                this.SaveCommonSettings("ConnectorSettings", Settings);
                            }
                        }
                    };
                    window.Closed += commit;
                    try
                    {
                        window.Closing += guard;
                        if (helperAvailable()) window.Close();
                    }
                    finally
                    {
                        if (claimed) Interlocked.CompareExchange(ref _sendBusy, 0, 2);
                        window.Closing -= guard;
                        window.Closed -= commit;
                    }
                }
                catch (Exception ex)
                {
                    try { SimHub.Logging.Current.Warn("3SM Endurance: fout bij afsluiten: " + ex.GetType().Name); } catch { }
                }
            }));
            // De handmatige knop draait zelf op de dispatcher; wacht daar nooit.
            if (!automatic) return true;
            if (!operation.Task.Wait(TimeSpan.FromSeconds(15)) && !operation.Abort())
                operation.Task.Wait(); // reeds in uitvoering: houd signalen en installatieslot vast
            return closed.WaitOne(0);
        }

        // Download + verifieer de update naar de staging-map (geen installatie).
        // Gooit een exception met een leesbare melding wanneer iets niet klopt.
        // Het stage-slot zit hier (niet bij de aanroeper), zodat de achtergrond-download
        // en de handmatige knop nooit tegelijk hetzelfde bestand schrijven.
        private async Task<string> StageUpdateAsync(Version remoteVersion)
        {
            if (Interlocked.CompareExchange(ref _updateStageBusy, 1, 0) != 0)
                throw new UpdateStageBusyException();
            try
            {
                return await StageUpdateCoreAsync(remoteVersion).ConfigureAwait(false);
            }
            finally { Volatile.Write(ref _updateStageBusy, 0); }
        }

        private async Task<string> StageUpdateCoreAsync(Version remoteVersion)
        {
            string expectedHash, expectedFileName, expectedSignature; long expectedLength;
            lock (_settingsGate)
            {
                expectedHash = Settings.LastKnownRemoteSha256;
                expectedLength = Settings.LastKnownRemoteByteLength;
                expectedFileName = Settings.LastKnownRemoteFileName;
                expectedSignature = Settings.LastKnownRemoteSignature;
            }
            expectedHash = NormalizeSha256(expectedHash);
            var downloadUri = BuildPluginDownloadUri(remoteVersion);
            var manifest = new VersionResponse
            {
                Version = remoteVersion.ToString(),
                DllUrl = downloadUri.AbsoluteUri,
                Sha256 = expectedHash,
                ByteLength = expectedLength,
                FileName = expectedFileName,
                Signature = expectedSignature,
            };
            if (!ValidateReleaseManifest(manifest, remoteVersion))
                throw new InvalidDataException("De ondertekende releasemetadata is ongeldig.");

            SetUpdateStatus("Update " + remoteVersion + " downloaden…");
            var stagingDirectory = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "3SM", "EnduranceConnector", "Updates", remoteVersion.ToString());
            Directory.CreateDirectory(stagingDirectory);
            var file = Path.Combine(stagingDirectory, "3SM.EnduranceConnector.dll");

            // FSM: download bezig.
            SetUpdaterState(new UpdaterState { state = "DOWNLOADING", pendingUpdateVersion = remoteVersion.ToString(), pendingStagedDll = file });

            var downloadCap = expectedLength > 0 && expectedLength <= int.MaxValue ? (int)expectedLength : 5 * 1024 * 1024;
            await DownloadUpdateAsync(downloadUri, file, downloadCap, _shutdown.Token).ConfigureAwait(false);
            if (new FileInfo(file).Length != expectedLength)
                throw new InvalidDataException("De gedownloade DLL heeft niet de aangekondigde grootte.");
            if (!FixedTimeEquals(ComputeSha256(file), expectedHash))
                throw new InvalidDataException("SHA-256-controle van de update is mislukt.");

            Version payloadVersion;
            if (!Version.TryParse(FileVersionInfo.GetVersionInfo(file).FileVersion, out payloadVersion) || payloadVersion != remoteVersion)
                throw new InvalidDataException("De gedownloade DLL heeft niet de aangekondigde versie.");
            if (System.Reflection.AssemblyName.GetAssemblyName(file).Version != remoteVersion)
                throw new InvalidDataException("De managed assemblyversie komt niet overeen met de aangekondigde versie.");

            // FSM: download verify OK -> STAGED.
            SetUpdaterState(new UpdaterState { state = "STAGED", pendingUpdateVersion = remoteVersion.ToString(), pendingStagedDll = file });
            return file;
        }

        private bool AutoUpdateOn()
        {
            lock (_settingsGate) return Settings != null && Settings.AutoUpdateEnabled;
        }

        private bool TryGetPendingRemoteVersion(out Version remote)
        {
            remote = null;
            string text;
            lock (_settingsGate) text = Settings == null ? null : Settings.LastKnownRemoteVersion;
            Version parsed;
            if (!UpdateVersionPolicy.TryParseNewer(text, LocalVersion, out parsed)) return false;
            remote = parsed;
            return true;
        }

        private static string StagedDllFor(Version remote)
        {
            return Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "3SM", "EnduranceConnector", "Updates", remote.ToString(), "3SM.EnduranceConnector.dll");
        }

        // Achtergrond-download zodra een nieuwe versie beschikbaar is (stil, geen dialoog).
        private async Task StageUpdateAutoAsync(Version remote)
        {
            try
            {
                var state = _updaterState;
                if (state != null && string.Equals(state.state, "STAGED", StringComparison.Ordinal)
                    && string.Equals(state.pendingUpdateVersion, remote.ToString(), StringComparison.Ordinal)) return;
                var staged = await StageUpdateAsync(remote).ConfigureAwait(false);
                SetUpdateStatus("Update " + remote + " gedownload · wordt op een veilig moment geïnstalleerd.");
                SimHub.Logging.Current.Info("3SM Endurance: update " + remote + " op de achtergrond gedownload (" + staged + ").");
            }
            catch (UpdateStageBusyException)
            {
                // Er loopt al een andere download; die zet de FSM/STAGED zelf.
            }
            catch (Exception ex)
            {
                // Terug naar "beschikbaar" zodat de FSM niet in DOWNLOADING blijft hangen.
                SetUpdaterState(new UpdaterState { state = "UPDATE_AVAILABLE", pendingUpdateVersion = remote.ToString() });
                try { SimHub.Logging.Current.Warn("3SM Endurance: achtergrond-download niet gelukt: " + (ex.InnerException ?? ex).Message); } catch { }
            }
        }

        private bool CanAutoRestart()
        {
            return AutoRestartIdle() && Volatile.Read(ref _sendBusy) == 0;
        }

        private bool AutoRestartIdle()
        {
            return Volatile.Read(ref _ending) == 0 && AutoUpdateOn() && _idle.CanRestart(_sendClock.ElapsedMilliseconds);
        }

        private bool AutoApplyBlocked(DateTime now)
        {
            if (now.Ticks < Interlocked.Read(ref _autoApplyBlockedUntilUtcTicks)) return true;
            long lastTicks;
            lock (_settingsGate) lastTicks = Settings.LastAutoUpdateRestartUtcTicks;
            return lastTicks > 0 && now - new DateTime(lastTicks, DateTimeKind.Utc) < TimeSpan.FromHours(24);
        }

        // Veilig moment: nooit tijdens een game; bij starten pas na het herstart-budget
        // (24 uur), bij idle pas na 30 minuten zonder game. Maximaal één herstart per 24 uur.
        private void TryAutoApplyUpdate(bool gameIsAround, bool launchMoment)
        {
            try
            {
                if (Volatile.Read(ref _ending) != 0) return;
                if (!AutoUpdateOn() || gameIsAround) return;
                var state = _updaterState;
                if (state == null || !string.Equals(state.state, "STAGED", StringComparison.Ordinal)) return;
                if (Volatile.Read(ref _updateInstallBusy) != 0) return;

                if (AutoApplyBlocked(DateTime.UtcNow) || !CanAutoRestart()) return;

                Version remote;
                if (!TryGetPendingRemoteVersion(out remote)) return;
                // De FSM-state moet bij de aangekondigde versie horen; zo installeren we nooit
                // per ongeluk een halve of verouderde staging.
                if (!string.IsNullOrWhiteSpace(state.pendingUpdateVersion)
                    && !string.Equals(state.pendingUpdateVersion, remote.ToString(), StringComparison.Ordinal)) return;
                var staged = string.IsNullOrWhiteSpace(state.pendingStagedDll) ? StagedDllFor(remote) : state.pendingStagedDll;
                if (!File.Exists(staged)) return;
                if (Interlocked.CompareExchange(ref _updateInstallBusy, 1, 0) != 0) return;
                try
                {
                    // De timer of DataUpdate kan tussen voorcontrole en claim een hele
                    // poging hebben afgerond. Een weigering verschuift geen van beide grenzen.
                    var now = DateTime.UtcNow;
                    if (AutoApplyBlocked(now) || !CanAutoRestart()) return;

                    string message;
                    Exception failure;
                    if (LaunchUpdaterAndExit(remote, staged, out message, out failure))
                    {
                        SimHub.Logging.Current.Info("3SM Endurance: SimHub-venster gesloten voor auto-update " + remote + (launchMoment ? " bij starten." : " bij idle."));
                    }
                    else
                    {
                        // Niet blijven hangen in een UAC-lus: 30 minuten rust na een mislukte poging.
                        Interlocked.Exchange(ref _autoApplyBlockedUntilUtcTicks, now.AddMinutes(30).Ticks);
                        var uacCancelled = failure is Win32Exception && ((Win32Exception)failure).NativeErrorCode == 1223;
                        SimHub.Logging.Current.Warn(uacCancelled
                            ? "3SM Endurance: auto-update wacht · bevestiging bij Windows is weggeklikt."
                            : "3SM Endurance: auto-update niet toegepast: " + message);
                    }
                }
                finally { Volatile.Write(ref _updateInstallBusy, 0); }
            }
            catch (Exception ex) { try { SimHub.Logging.Current.Warn("3SM Endurance: auto-update mislukt: " + ex.Message); } catch { } }
        }

        private async Task CheckForUpdateAsync(CancellationToken cancellationToken, bool force)
        {
            if (Interlocked.CompareExchange(ref _updateCheckBusy, 1, 0) != 0)
            {
                if (force) SetUpdateStatus("Updatecontrole loopt al.");
                return;
            }
            try
            {
                // De automatische check gebruikt maximaal 1x per 24 uur (6 uur zodra
                // auto-update aanstaat, zodat langere sessies nieuwe versies oppikken);
                // de UI-knop mag bewust forceren.
                DateTime? lastCheck;
                var autoUpdateOn = AutoUpdateOn();
                lock (_settingsGate) lastCheck = Settings.LastVersionCheckUtc;
                if (!force && lastCheck.HasValue && DateTime.UtcNow - lastCheck.Value < TimeSpan.FromHours(autoUpdateOn ? 6 : 24)) return;
                if (force) SetUpdateStatus("Controleren op updates…");
                // Keep a verified staged download available through an offline
                // manifest check. A failed GET must not destroy the startup path.
                var staged = _updaterState;
                if (staged == null || staged.state != "STAGED")
                    SetUpdaterState(new UpdaterState { state = "CHECKING" });

                var localVersion = LocalVersion;
                // TEST/canary builds append their release channel so the version check selects
                // the correct manifest; STABLE builds stay a plain GET (unchanged behavior).
                var endpoint = new Uri(BuildRelayEndpoint("simhub-version").AbsoluteUri + ReleaseChannelQuery);
                using (var request = new HttpRequestMessage(HttpMethod.Get, endpoint))
                using (var response = await _http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cancellationToken).ConfigureAwait(false))
                {
                    if (!response.IsSuccessStatusCode) throw new HttpRequestException("versie-endpoint HTTP " + (int)response.StatusCode);
                    var body = await ReadBoundedResponseAsync(response.Content, 8192, cancellationToken).ConfigureAwait(false);
                    var info = Deserialize<VersionResponse>(body);
                    if (info == null || string.IsNullOrWhiteSpace(info.Version)) throw new HttpRequestException("versie-endpoint gaf geen versie terug");
                    var remote = Version.TryParse(info.Version.Trim(), out var parsed) ? parsed : null;
                    if (remote == null) throw new HttpRequestException("serverversie is ongeldig: " + info.Version.Trim());
                    if (UpdateVersionPolicy.IsNewer(remote, localVersion))
                    {
                        var metadataValid = ValidateReleaseManifest(info, remote);
                        lock (_settingsGate)
                        {
                            Settings.LastKnownRemoteVersion = info.Version.Trim();
                            Settings.LastKnownRemoteDllUrl = metadataValid ? BuildPluginDownloadUri(remote).AbsoluteUri : string.Empty;
                            Settings.LastKnownRemoteSha256 = metadataValid ? NormalizeSha256(info.Sha256) : string.Empty;
                            Settings.LastKnownRemoteByteLength = metadataValid ? info.ByteLength : 0;
                            Settings.LastKnownRemoteFileName = metadataValid ? (info.FileName ?? string.Empty).Trim() : string.Empty;
                            Settings.LastKnownRemoteSignature = metadataValid ? (info.Signature ?? string.Empty).Trim() : string.Empty;
                            Settings.LastVersionCheckUtc = DateTime.UtcNow;
                            this.SaveCommonSettings("ConnectorSettings", Settings);
                        }
                        SetUpdateAvailable(metadataValid);
                        if (metadataValid)
                        {
                            SetUpdaterState(new UpdaterState { state = "UPDATE_AVAILABLE", pendingUpdateVersion = remote.ToString() });
                            SetUpdateStatus("Nieuwe versie " + remote + " beschikbaar · klaar voor éénklik-installatie.");
                            // Auto-update: download alvast stil op de achtergrond; toepassen
                            // gebeurt later op een veilig moment (nooit tijdens een game).
                            if (AutoUpdateOn())
                            {
                                _ = Task.Run(async () => await StageUpdateAutoAsync(remote).ConfigureAwait(false));
                            }
                        }
                        else
                        {
                            SetUpdaterState(new UpdaterState { state = "IDLE" });
                            SetUpdateStatus("Nieuwe versie " + remote + " beschikbaar, maar veilige installatiemetadata ontbreekt.");
                        }
                        if (Volatile.Read(ref _ending) == 0) Status = metadataValid
                            ? "Nieuwe versie beschikbaar · klaar voor installatie"
                            : "Nieuwe versie beschikbaar · metadata ongeldig";
                    }
                    else
                    {
                        lock (_settingsGate)
                        {
                            Settings.LastKnownRemoteVersion = info.Version.Trim();
                            Settings.LastKnownRemoteDllUrl = string.Empty;
                            Settings.LastKnownRemoteSha256 = string.Empty;
                            Settings.LastKnownRemoteByteLength = 0;
                            Settings.LastKnownRemoteFileName = string.Empty;
                            Settings.LastKnownRemoteSignature = string.Empty;
                            Settings.LastVersionCheckUtc = DateTime.UtcNow;
                            this.SaveCommonSettings("ConnectorSettings", Settings);
                        }
                        SetUpdateAvailable(false);
                        SetUpdaterState(new UpdaterState { state = "IDLE" });
                        SetUpdateStatus("Actueel · geïnstalleerd " + localVersion + " · server " + remote + " · gecontroleerd " + DateTime.Now.ToString("HH:mm:ss"));
                    }
                }
            }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
            {
                // Normale shutdown; versie-check wordt gestaakt.
            }
            catch (Exception error)
            {
                if (force) SetUpdateStatus("Updatecontrole mislukt · " + error.Message);
                SimHub.Logging.Current.Warn("3SM Endurance: versie-check mislukt (niet-blokkerend): " + error.Message);
            }
            finally
            {
                Volatile.Write(ref _updateCheckBusy, 0);
            }
        }

        public void DataUpdate(PluginManager pluginManager, ref GameData data)
        {
            bool ownsSendSlot = false;
            try
            {
                if (Volatile.Read(ref _ending) != 0) return;
                _idle.Observe(data.GameRunning || data.GameInMenu || data.GameReplay, _sendClock.ElapsedMilliseconds);
                var isIRacing = string.Equals(data.GameName, "IRacing", StringComparison.OrdinalIgnoreCase);
                var running = isIRacing && data.GameRunning;
                var isInCar = running && data.NewData != null && !data.NewData.Spectating && !data.GameInMenu && !data.GameReplay;
                if (running && !_gameWasRunning)
                {
                    _stintClock.Restart();
                    _sessionId = "simhub-" + Guid.NewGuid().ToString("N");
                    _tyreTracker.Reset();
                    _tyreGate.Reset();
                    _sectorProgress.Interrupt();
                    _pitVisits.Interrupt();
                    Interlocked.Exchange(ref _sequence, -1);
                }
                if (!running && _gameWasRunning)
                {
                    _stintClock.Stop();
                    // Einde van de sessie: open pitbezoek, lopende ronde en de laatste ankers
                    // gaan er met een expliciete reden uit in plaats van te blijven hangen.
                    EndMeasurementSession("session_end");
                }
                if (!isInCar)
                {
                    _sectorProgress.Interrupt();
                    _pitVisits.Interrupt();
                    _pitwallWire.Reset();
                }
                _gameWasRunning = running;
                // Meetlaag: elke tick een monster, vóór de pairing- en intervalpoort. Of er
                // gemeten wordt hangt niet van IsPaired of _sendBusy af; dat was precies de
                // fout waardoor de bandentracker pas na de poorten werd bijgewerkt.
                _visitSegment = null;
                _visitSample = null;
                _visitSdk = null;
                BeginFactTick(isInCar);
                ObserveMeasurements(pluginManager, data, running, isInCar);
                ObservePace(pluginManager, data, running && isInCar);
                // Vlaggen elke tick oplossen/publiceren (los van het verzendinterval),
                // zodat een flagbox/overlay direct reageert.
                PublishFlags(pluginManager);
                PublishOverlay(running, isInCar);
                // Auto-update op een veilig moment: nooit tijdens een game en bij idle
                // pas na 30 minuten zonder game (verder max. één herstart per 24 uur).
                var pendingUpdate = _updaterState;
                if (UpdateRequired && (pendingUpdate == null || pendingUpdate.state != "STAGED")
                    && Volatile.Read(ref _updateCheckBusy) == 0
                    && Volatile.Read(ref _updateInstallBusy) == 0 && Volatile.Read(ref _updateStageBusy) == 0
                    && _rejections.TakeUpdateCheck(_sendClock.ElapsedMilliseconds))
                    _ = Task.Run(async () => await CheckForUpdateAsync(_shutdown.Token, true).ConfigureAwait(false));
                var nowUnixMs = DateTime.UtcNow.Ticks / TimeSpan.TicksPerMillisecond;
                if (nowUnixMs - Interlocked.Read(ref _lastAutoApplyCheckUnixMs) >= 60000)
                {
                    Interlocked.Exchange(ref _lastAutoApplyCheckUnixMs, nowUnixMs);
                    // UAC and the ready handshake may block. Keep game ticks flowing
                    // so the dispatcher sees a session that starts in the meantime.
                    if (CanAutoRestart())
                        _ = Task.Run(() => TryAutoApplyUpdate(!CanAutoRestart(), false));
                    // Houd de versie fris tijdens langere sessies (de check zelf is
                    // afgeknepen op 6 uur wanneer auto-update aanstaat).
                    bool centralRelay;
                    DateTime? lastCheck;
                    lock (_settingsGate)
                    {
                        centralRelay = Settings != null && Settings.UseCentralRelay;
                        lastCheck = Settings == null ? null : Settings.LastVersionCheckUtc;
                    }
                    if (centralRelay && AutoUpdateOn()
                        && (!lastCheck.HasValue || DateTime.UtcNow - lastCheck.Value >= TimeSpan.FromHours(6)))
                    {
                        _ = Task.Run(async () => await CheckForUpdateAsync(_shutdown.Token, false).ConfigureAwait(false));
                    }
                }
                if (!running || data.NewData == null)
                {
                    ObserveDiagnostics(new DiagnosticsObservation
                    {
                        GameConnected = running,
                        RawDataAvailable = data.NewData != null,
                        RawTelemetryAvailable = false,
                        SessionTimeReadOk = false,
                        SessionTimeSeconds = null,
                        Sequence = Interlocked.Read(ref _sequence)
                    });
                    Status = isIRacing ? "iRacing gestart · wacht op telemetry" : "Wacht op iRacing";
                    return;
                }
                Uri endpoint;
                string token;
                TelemetryEnvelopeV3 envelope;
                TelemetryEnvelope localEnvelope = null;
                ObservationProducerIdentity producerIdentity = null;
                var visitIdentity = _observationHost?.Snapshot();
                lock (_settingsGate)
                {
                    var central = Settings.UseCentralRelay;
                    RefreshVisitAuthority(visitIdentity);
                    if (central && IsPaired && Settings.ObservationOptIn && Volatile.Read(ref _pairingBusy) == 0
                        && !UpdateRequired && isInCar && PitVisitLearner.RacingFlags(_pitRaceFlags))
                        ObservePitTick(pluginManager, data, isInCar);
                    else _pitVisits.Interrupt();
                    if (central && !IsPaired)
                    {
                        Status = "Niet gekoppeld · voer een 3SM-code in";
                        return;
                    }
                    var interval = Math.Max(500, Settings.SendIntervalMilliseconds);
                    var now = _sendClock.ElapsedMilliseconds;
                    if (now - _lastQueuedMilliseconds < interval) return;
                    // The previous send records its HTTP status before releasing this slot.
                    // Check cooldown only after acquisition so a racing 422 cannot slip past.
                    if (Interlocked.CompareExchange(ref _sendBusy, 1, 0) != 0) return;
                    ownsSendSlot = true;
                    // A delayed launch can compress two otherwise correctly spaced queue ticks.
                    if (central && V3DispatchGap.Defer(Interlocked.Read(ref _v3DispatchTicks),
                        _sendClock.ElapsedTicks, Stopwatch.Frequency))
                    {
                        Volatile.Write(ref _sendBusy, 0);
                        return;
                    }
                    if (central && _rejections.Defer(_sessionId, now))
                    {
                        Volatile.Write(ref _sendBusy, 0);
                        return;
                    }
                    _lastQueuedMilliseconds = now;
                    if (central)
                    {
                        endpoint = BuildRelayEndpoint(V3IngestFunction);
                        token = _deviceToken;
                        if (_observationHost != null) producerIdentity = _observationHost.Snapshot();
                        PumpVisits();
                    }
                    else
                    {
                        Uri baseUri;
                        if (!Uri.TryCreate(Settings.BridgeUrl, UriKind.Absolute, out baseUri) || baseUri.Scheme != Uri.UriSchemeHttp || !baseUri.IsLoopback) throw new InvalidOperationException("lokale bridge moet loopback gebruiken");
                        endpoint = new Uri(baseUri, "/v1/telemetry");
                        token = Settings.PairingToken;
                        if (string.IsNullOrWhiteSpace(token) || token.Length < 12) throw new InvalidOperationException("lokaal pairingtoken is te kort");
                    }
                    DiagnosticsObservation observation;
                    envelope = null;
                    if (central)
                    {
                        envelope = CaptureV3(pluginManager, data, isInCar, out observation);
                        envelope.RatingOffer = _selfRating.Capture(RatingAuthority(producerIdentity), envelope,
                            ReadRatingSdk, _sendClock.ElapsedMilliseconds);
                    }
                    else localEnvelope = Capture(pluginManager, data, false, isInCar, out observation);
                    if(envelope!=null && _controlClient!=null && _controlClient.Current.FeatureEnabled("paceCapture"))
                      {
                          envelope.PaceCapture=_paceCapture.NextFrame();
                          // Wat de engine bewees gaat mee in het eerstvolgende frame en verdwijnt
                          // daarna: geen herhaling, geen dubbele rij aan de serverkant.
                          if(_pendingLapTimes.Count>0)
                          {
                              // Alleen rijen van deze transportsessie. Een rij van een vorige
                              // sessie hoort niet in dit frame, ook niet als de teller toevallig
                              // doorloopt.
                              var prefix = envelope.TransportSessionId + ":";
                              var rowsToSend = new List<LapTimeDto>();
                              foreach (var pending in _pendingLapTimes)
                                  if (pending.SessionKey != null && pending.SessionKey.StartsWith(prefix, StringComparison.Ordinal)) rowsToSend.Add(pending);
                              _pendingLapTimes.Clear();
                              if(rowsToSend.Count>0) envelope.LapTimes=rowsToSend;
                          }
                      }
                    ObserveDiagnostics(observation);
                }
                lock (_sendGate)
                {
                    if (Volatile.Read(ref _ending) != 0)
                    {
                        Volatile.Write(ref _sendBusy, 0);
                        return;
                    }
                    _activeSend = envelope != null
                        ? Task.Run(async () => await SendV3Async(envelope, endpoint, token, producerIdentity, _shutdown.Token).ConfigureAwait(false))
                        : Task.Run(async () => await SendAsync(localEnvelope, endpoint, token, _shutdown.Token).ConfigureAwait(false));
                }
            }
            catch (Exception error)
            {
                if (ownsSendSlot) Volatile.Write(ref _sendBusy, 0);
                _pitVisits.Interrupt();
                Status = "Capturefout · " + error.Message;
                SimHub.Logging.Current.Warn("3SM Endurance capturefout: " + error);
            }
            finally { _visitSample = null; _visitSdk = null; _gateEpoch = null; _factTick = null; }
        }

        public void End(PluginManager pluginManager)
        {
            Task activeSend;
            Task activePairing;
            lock (_sendGate)
            {
                Interlocked.Exchange(ref _ending, 1);
                activeSend = _activeSend;
                activePairing = _activePairing;
            }
            bool editing;
            lock (_visitGate)
            {
                _visitRequest++;
                _visitBinding = null;
                _pitVisits.InterruptGates();
                editing = _visitEdits != 0;
                if (!editing) CloseVisits();
            }
            DisposeDiagnostics();
            // Meetlaag eerst afsluiten: de laatste ronde en een open pitbezoek worden nog
            // bewaard in de outbox voordat de HTTP-client verdwijnt.
            // ChangeSettings owns the host gate. Its callback may itself be
            // waiting for End; settlement still owns the deferred stop below.
            if (editing && _observationHost != null) _ = Task.Run(_observationHost.Stop);
            else if (_observationHost != null) _observationHost.Stop();
            else EndMeasurementSession("plugin_stop");
            _shutdown.Cancel();
            // Directe SDK-lezer: alleen de eigen read-only handle vrijgeven. Nooit een
            // exception laten ontsnappen tijdens SimHub-shutdown.
            try
            {
                var irSdk = _irSdk;
                _irSdk = null;
                if (irSdk != null) irSdk.Dispose();
            }
            catch (Exception irSdkError) { SimHub.Logging.Current.Warn("3SM iRacing-SDK: sluiten mislukt: " + irSdkError.Message); }
            var owned = _observationHost == null ? Task.FromResult(0) : _observationHost.Settlement;
            // End is a synchronous SDK hook, not permission to block the UI thread.
            // Keep HTTP/CTS/settings alive until the ACTUAL callbacks/transports settle,
            // not merely the coordinator's bounded public timeout task.
            _ = Task.Run(async () =>
            {
                try { await Task.WhenAll(activeSend, activePairing, owned).ConfigureAwait(false); }
                catch (Exception error) { SimHub.Logging.Current.Warn("3SM shutdown: " + error.GetType().Name); }
                lock (_settingsGate)
                {
                    try { this.SaveCommonSettings("ConnectorSettings", Settings); }
                    catch (Exception error) { SimHub.Logging.Current.Warn("3SM shutdown settings: " + error.GetType().Name); }
                    _deviceToken = string.Empty;
                }
                _http.Dispose();
                _shutdown.Dispose();
            });
            Status = "Gestopt";
        }

        // ------------------------------------------------------------------- meetlaag 0.7.2.0
        //
        // De meetlaag is SimHub-vrij en volledig getest in 3SM.EnduranceConnector.DiagnosticsTests.
        // Hier staat alleen de bedrading: één keer starten, per tick een monster aanbieden, bij
        // het einde van de sessie afsluiten, en de meetserie meeschuiven in het frame.

        /// <summary>
        /// Start de meetlaag één keer. Lukt dat niet, dan blijft de gewone telemetrie werken:
        /// één regel in het log, geen exception in SimHub's init.
        /// </summary>
        private void InitMeasurementLayer()
        {
            try
            {
                var dataDirectory = VisitDirectory();
                _measurementOutbox = new MeasurementOutbox(Path.Combine(dataDirectory, "measurement-outbox.json"));
                _measurementOutbox.WearLaunch = _wearLaunch;
                _measurementOutbox.WearSharingEnabled = () => Settings != null && Settings.TyreTelemetryEnabled;
                _measurementOutbox.ResetStatusBinding(MeasurementOutbox.BindingKey(Settings.ObservationBinding()));
                _measurementOutbox.LoadWithDiagnostics(message => SimHub.Logging.Current.Warn(message));
                _measurementOutbox.RequestStatusRefresh = () =>
                    Application.Current?.Dispatcher.BeginInvoke(new Action(() => OnPropertyChanged("Status")));
                _observationReadiness = new ObservationReadinessCache(() => _readinessClock.ElapsedMilliseconds);
                _observationReadiness.WearConsent = () => Settings != null && Settings.ObservationOptIn
                    && Settings.TyreTelemetryEnabled && Settings.UseCentralRelay ? _wearLaunch.ConsentEpoch : null;
                _observationHost = new ObservationProducerHost(_measurementOutbox, new MeasurementIdFactory(),
                    new ObservationProducerIdentity(_deviceToken, Settings.ObservationBinding()),
                    () => Settings.ObservationOptIn,
                    () => false, // historical fallback; the binding-aware cache predicate supersedes it
                    fence => new ObservationLedgerStore(Path.Combine(dataDirectory, "observation-ledger-v1.json"), fence),
                    new VisitTransport(this, new ObservationReadinessTransportObserver(
                        new HttpObservationSendTransport(_http, 16384), _observationReadiness)),
                    () => ConnectorCapabilities.Implemented().ToJson(),
                    new MeasurementLimits { MaxFrameBodyBytes = MaxPayloadBytes }, () => DateTime.UtcNow,
                    null, _observationReadiness,
                    id => Settings != null && Settings.UseCentralRelay
                        && string.Equals(id.Token, _deviceToken, StringComparison.Ordinal)
                        && ObservationBindingFence.SameBinding(id.Binding, Settings.ObservationBinding()));
                _measurementPipeline = _observationHost.Pipeline;
                _measurementSender = new MeasurementSender(_measurementOutbox, _http,
                    () => ConnectorCapabilities.Implemented().ToJson(), new MeasurementLimits { MaxFrameBodyBytes = MaxPayloadBytes });
                _controlClient = new ConnectorControlClient(new Uri(ProductionRelayBaseUrl), _http, string.Empty,
                    () => DateTime.UtcNow);
                _controlClient.LoadCache(Path.Combine(dataDirectory, "connector-control.json"));
                try
                {
                    _visitVersion = VersionText(typeof(EnduranceConnectorPlugin).Assembly, 60);
                    _visitDelivery = new PitVisitDelivery(dataDirectory);
                    try { _facts = _visitDelivery.OpenSupplements(dataDirectory); }
                    catch (Exception) { SimHub.Logging.Current.Warn("3SM pit facts: unavailable"); }
                    var identity = _observationHost.Snapshot();
                    lock (_settingsGate) RefreshVisitAuthority(identity);
                }
                catch (Exception) { SimHub.Logging.Current.Warn("3SM pit visits: unavailable"); }
            }
            catch (Exception error)
            {
                if (_observationHost != null) _observationHost.Dispose();
                _observationHost = null;
                _observationReadiness = null;
                _measurementOutbox = null;
                _measurementPipeline = null;
                _measurementSender = null;
                _controlClient = null;
                SimHub.Logging.Current.Warn("3SM meetlaag: niet gestart, telemetrie loopt door: " + error.Message);
            }
        }

        /// <summary>
        /// Biedt deze tick aan de meetlaag aan. Alleen als er echt gereden wordt: zonder
        /// in-car data is er niets te meten en zou een rij nullen een meting suggereren.
        /// </summary>
        private void ObserveMeasurements(PluginManager manager, GameData data, bool running, bool isInCar)
        {
            // Observe once per tick, independent of the outbox and the send gates.
            V3TyreSets tyreSets = null;
            int? compound = null;
            var consent = _wearLaunch.ConsentEpoch;
            if (running && isInCar && data.NewData != null && Settings.TyreTelemetryEnabled)
            {
                try
                {
                    var raw = new RawChannelReader(data.NewData, property => GetRaw(manager, property));
                    var pit = CaptureValueRules.OnPitRoad(raw.ReadBool("OnPitRoad"), GetNullableBool(manager, Settings.PitLaneProperty));
                    tyreSets = TyreSnapshotTracker.ReadSets(raw);
                    compound = raw.ReadInt("PlayerTireCompound", 0, 255);
                    if (_tyreTracker.Update(TyreZoneReader.Read(raw), _sessionTime.Read(data.NewData),
                        Math.Max(0, GetInt(manager, Settings.CompletedLapsProperty, 0)), tyreSets.Used,
                        pit, DateTime.UtcNow, BuildObservedSessionId(raw) + "|" + ReadSessionType(data.NewData.SessionTypeName, raw)))
                        _tyreGate.Reset();
                }
                catch (Exception)
                {
                    _tyreTracker.Reset();
                    _tyreGate.Reset();
                }
            }
            else
            {
                _tyreTracker.Reset();
                _tyreGate.Reset();
            }
            if (_measurementPipeline == null) return;
            if (!running || !isInCar || data.NewData == null)
            {
                _measurementPipeline.Observe(null);
                return;
            }
            try
            {
                TelemetrySample observed = null;
                if (_observationHost != null) _observationHost.Observe(() => observed = BuildMeasurementSample(manager, data));
                try
                {
                    var grant = _observationReadiness?.WearGrantFor(observed?.ObservationPairingBinding);
                    _tyreTracker.BindEvidence(observed, _sessionId, tyreSets, compound,
                        consent == _wearLaunch.ConsentEpoch ? grant : null);
                }
                catch (Exception) { _tyreTracker.InterruptEvidence(); }
                // End retains the last segment for diagnostics. Require this tick's assignment.
                if (observed != null && observed.SegmentId == _measurementPipeline.SegmentId)
                {
                    _visitSegment = _measurementPipeline.SegmentId;
                    _visitSample = observed;
                }
                ReportObservationCaptureStatus();
            }
            catch (Exception error)
            {
                // Eén onleesbaar kanaal mag de tick niet kosten: dit monster valt weg, de
                // rest van de plugin merkt er niets van.
                _tyreTracker.InterruptEvidence();
                _measurementPipeline.Observe(null);
                SimHub.Logging.Current.Warn("3SM meetlaag: monster overgeslagen: " + error.Message);
            }
        }

        private void ReportObservationCaptureStatus()
        {
            if (_observationHost == null) return;
            var code = _observationHost.LastCaptureDiagnostic;
            if (string.Equals(code, _lastObservationCaptureDiagnostic, StringComparison.Ordinal)) return;
            _lastObservationCaptureDiagnostic = code;
            if (string.IsNullOrEmpty(code) || code == "Captured" || code == "AlreadyCaptured") return;
            // Fixed local categories only, once per state change; no payload/token/IO text.
            SimHub.Logging.Current.Warn("3SM observation capture: " + code);
        }

        /// <summary>Sluit de meetsessie af met een expliciete reden; nooit stilzwijgend laten hangen.</summary>
        private void EndMeasurementSession(string reason)
        {
            if (_measurementPipeline == null) return;
            try
            {
                if (_observationHost != null) _observationHost.EndSession(reason);
                ReportObservationCaptureStatus();
            }
            catch (Exception error) { SimHub.Logging.Current.Warn("3SM meetlaag: afsluiten mislukt: " + error.Message); }
        }

        /// <summary>
        /// Haalt het beleid van <c>GET /simhub-control</c> op de achtergrond op, één keer per
        /// start. De client faalt nooit hard en heeft een eigen korte timeout, dus dit blokkeert
        /// niets; de cache uit de vorige keer geldt tot dit antwoord binnen is.
        /// </summary>
        private void RefreshControlPolicy()
        {
            if (_controlClient == null) return;
            try
            {
                Task.Run(async () =>
                {
                    var state = await _controlClient.RefreshAsync(_shutdown.Token).ConfigureAwait(false);
                    if (Volatile.Read(ref _ending) == 0)
                    {
                        SimHub.Logging.Current.Info("3SM beleid: " + state.Mode + " · interval " + state.SendIntervalMs
                            + " ms · schema " + state.SchemaRevision + (string.IsNullOrEmpty(state.Reason) ? string.Empty : " · " + state.Reason));
                    }
                });
            }
            catch (Exception error)
            {
                SimHub.Logging.Current.Warn("3SM beleid: handshake niet gestart: " + error.Message);
            }
        }

        /// <summary>
        /// Eén meetmonster uit dezelfde tick, met dezelfde lezers als het frame: de directe
        /// iRacing-SDK voor de kanalen die SimHub niet doorgeeft en de ruwe-kanalenlezer voor
        /// de rest. Ontbreekt een kanaal, dan blijft het veld null — 0 is een meting, null is
        /// "de sim zei niets".
        /// </summary>
        private TelemetrySample BuildMeasurementSample(PluginManager manager, GameData data)
        {
            var snapshot = data.NewData;
            if (snapshot == null) return null;
            var channels = new RawChannelReader(snapshot, property => GetRaw(manager, property));
            var sdk = ReadDirectSdk();
            var player = snapshot.Opponents == null
                ? null
                : snapshot.Opponents.FirstOrDefault(opponent => opponent != null && opponent.IsPlayer);

            var trackTemp = RoundTyreValue(channels.ReadNumber("TrackTempCrew", MinAmbientTempC, MaxAmbientTempC), 1);
            if (!trackTemp.HasValue) trackTemp = RoundTyreValue(channels.ReadNumber("TrackTemp", MinAmbientTempC, MaxAmbientTempC), 1);

            var sample = new TelemetrySample
            {
                ObservedAtUtc = DateTime.UtcNow,
                // De SDK-tick is de harde ontdubbeling: SimHub's DataUpdate kan met ongewijzigde
                // ruwe data opnieuw vuren en dat is geen tweede meting.
                SdkTick = sdk == null || !sdk.Connected ? (long?)null : sdk.TickCount,
                SessionTimeSeconds = _sessionTime.Read(snapshot),
                // De huidige ronde is het aantal afgeronde rondes plus één; de grens valt dus
                // precies op de finishlijn en niet op SimHub's eigen teller.
                LapNumber = Math.Max(0, GetInt(manager, Settings.CompletedLapsProperty, 0)) + 1,
                CurrentDriverName = FirstNonEmpty(snapshot.PlayerName,
                    player == null ? null : player.Name,
                    GetNullableString(manager, Settings.CurrentDriverNameProperty)),
                CurrentDriverId = player == null ? null : player.Id,
                ObservedSessionId = BuildObservedSessionId(channels),
                LatAccelG = DirectSdkNumber(sdk, IrSdkChannels.LatAccel, 1.0 / IrSdkUnits.StandardGravity, -10, 10, 3),
                LongAccelG = DirectSdkNumber(sdk, IrSdkChannels.LongAccel, 1.0 / IrSdkUnits.StandardGravity, -10, 10, 3),
                // Intentie van de rijder, geen uitkomst; -1 (geen waarde) wordt null.
                PitServiceFlagsRaw = CaptureValueRules.PitServiceFlags(DirectSdkInt(sdk, "PitSvFlags", int.MinValue, int.MaxValue)),
                RequestedFuelLitres = DirectSdkNumber(sdk, "PitSvFuel", 1, 0, 300, 2),
                TyreSetsUsed = DirectSdkInt(sdk, "TireSetsUsed", 0, 255) ?? channels.ReadInt("TireSetsUsed", 0, 255),
                // Pitstraat: het ruwe SDK-kanaal, zonder SimHub-fallback naar false.
                OnPitRoad = channels.ReadBool("OnPitRoad"),
                InPitStall = channels.ReadBool("PlayerCarInPitStall"),
                TrackTempC = trackTemp,
                AirTempC = RoundTyreValue(channels.ReadNumber("AirTemp", MinAmbientTempC, MaxAmbientTempC), 1),
                FuelLitres = CaptureValueRules.FuelLitres(GetNullableDouble(manager, Settings.FuelProperty, false)),
                Wear = Settings.TyreTelemetryEnabled ? _tyreTracker.MeasurementWear() : null,
            };
            IrSdkImage.PopulateResetEvidence(sample, sdk);
            if (_gateEpoch.HasValue)
            {
                try { _visitSdk = PitGateSdk.Read(sdk); }
                catch (Exception) { _visitSdk = null; }
            }
            if (_observationHost != null) _observationHost.BindSample(sample, new ObservationLapContext(
                FirstNonEmpty(snapshot.CarId, GetNullableString(manager, Settings.CarIdProperty)),
                TrackIdentityReader.Read(snapshot),
                FirstNonEmpty(snapshot.TrackName, GetNullableString(manager, Settings.TrackNameProperty)),
                FirstNonEmpty(snapshot.TrackConfig, GetNullableString(manager, Settings.TrackConfigProperty)),
                GetNullableInt(manager, "DataCorePlugin.GameRawData.SessionData.WeekendInfo.SessionUniqueID"),
                channels.ReadInt("SessionNum", 0, 1000)));
            if (sample.LineV1Enabled)
            {
                IrSdkImage.PopulateLineEvidence(sample, sdk, ReadSessionType(snapshot.SessionTypeName, channels),
                    player != null && snapshot.Opponents.Count(o => o != null && o.IsPlayer) == 1
                        && PaceBool(player, "LapValid") != false,
                    GetNullableInt(manager, Settings.CompletedLapsProperty), channels, player == null ? null : player.Name);
            }
            return sample;
        }

        /// <summary>
        /// De sessie waarin gemeten wordt — niet de transportsessie. iRacing's SessionUniqueID
        /// plus het sessienummer verandert bij practice → qualify → race, en dan begint de
        /// meetlaag een nieuw segment zonder dat de plugin herstart.
        /// </summary>
        private static string BuildObservedSessionId(RawChannelReader channels, bool requireStrong = false)
        {
            var sessionNumber = channels.ReadInt("SessionNum", 0, 1000);
            var subSession = channels.ReadWeekendPositiveId("SubSessionID");
            var session = channels.ReadWeekendPositiveId("SessionID");
            var uniqueId = channels.ReadInt("SessionUniqueID", 1, int.MaxValue);
            var id = subSession.HasValue ? "-sub" + subSession.Value.ToString(System.Globalization.CultureInfo.InvariantCulture)
                : session.HasValue ? "-event" + session.Value.ToString(System.Globalization.CultureInfo.InvariantCulture)
                : uniqueId.HasValue ? "-uid" + uniqueId.Value.ToString(System.Globalization.CultureInfo.InvariantCulture)
                : null;
            if (requireStrong && (id == null || !sessionNumber.HasValue)) return null;
            if (id == null && !sessionNumber.HasValue) return null;
            var text = "sim" + id
                + (sessionNumber.HasValue ? "-s" + sessionNumber.Value.ToString(System.Globalization.CultureInfo.InvariantCulture) : string.Empty);
            return text;
        }


        /// <summary>
        /// Eén integer SDK-kanaal binnen [minimum, maximum]; onleesbaar of buiten de grens is
        /// null. Dezelfde nullable-discipline als <see cref="DirectSdkNumber"/>.
        /// </summary>
        private static int? DirectSdkInt(IrSdkImage image, string channel, int minimum, int maximum)
        {
            if (image == null || string.IsNullOrEmpty(channel)) return null;
            var value = image.ReadNumber(channel);
            if (!value.HasValue || double.IsNaN(value.Value) || double.IsInfinity(value.Value)) return null;
            if (value.Value < int.MinValue || value.Value > int.MaxValue) return null;
            var rounded = (int)Math.Round(value.Value, MidpointRounding.AwayFromZero);
            if (rounded < minimum || rounded > maximum) return null;
            return rounded;
        }

        public Control GetWPFSettingsControl(PluginManager pluginManager) { return new SettingsControl(this); }

        internal void InitUpdaterStateStore()
        {
            try
            {
                var dir = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "3SM", "EnduranceConnector", "Updater");
                _updaterStateStore = new UpdaterStateStore(dir);
                _updaterState = _updaterStateStore.Load();
                // Fallback B: NO automatic install/resume on startup. WAITING state is
                // merely surfaced to the user; install resumes only on an explicit trigger.
                if (_updaterState != null && _updaterState.state == "WAITING_FOR_RESTART")
                {
                    SetUpdateStatus("Er staat een update klaar die wacht op installeren · open Update-installatie opnieuw.");
                }
            }
            catch
            {
                _updaterStateStore = null;
                _updaterState = null;
            }
        }

        internal void SetUpdaterState(UpdaterState next)
        {
            if (_updaterStateStore == null) { _updaterState = next; return; }
            try
            {
                if (_updaterStateStore.TryUpdate(cur => CopyInto(cur, next))) _updaterState = _updaterStateStore.Load();
            }
            catch { _updaterState = next; }
        }

        private static void CopyInto(UpdaterState target, UpdaterState source)
        {
            if (target == null || source == null) return;
            target.schemaVersion = source.schemaVersion;
            target.state = source.state;
            target.stateChangedUtc = source.stateChangedUtc;
            target.pendingUpdateVersion = source.pendingUpdateVersion;
            target.pendingStagedDll = source.pendingStagedDll;
            target.pendingSimHubPid = source.pendingSimHubPid;
            target.lastUpdateResult = source.lastUpdateResult;
            target.lastUpdateUtc = source.lastUpdateUtc;
            target.lastUpdateErrorCode = source.lastUpdateErrorCode;
        }

        internal void UpdateSettings(Action<ConnectorSettings> update)
        {
            if (update == null) return;
            var host = _observationHost;
            if (host == null) Apply(); else host.ChangeSettings(Apply);
            void Apply() => ApplyVisitSettings(host?.Snapshot(), update);
        }

        private void ApplyVisitSettings(ObservationProducerIdentity identity, Action<ConnectorSettings> update)
        {
            lock (_settingsGate)
            {
                // An arbitrary settings callback can revoke consent. Fence queued
                // HTTP starts before invoking it, without deleting completed visits.
                // A fresh ingest must re-authorize even if this edit was unrelated.
                lock (_visitGate)
                {
                    if (Volatile.Read(ref _ending) != 0) return;
                    if (_visitBinding != null) ObserveVisitResponse(++_visitRequest, 0, null);
                    _visitEdits++;
                }
                try
                {
                    // Retry a failed retirement before an edit can reopen the
                    // shared legacy launch gate, not after a transient opt-in.
                    if (_visitPurgePending) RefreshVisitAuthority(identity);
                    _wearLaunch.Update(Settings, s =>
                    {
                        try { update(s); }
                        finally { if (_visitPurgePending) s.ObservationPreference = false; }
                    });
                }
                finally
                {
                    lock (_visitGate)
                    {
                        _visitEdits--;
                        RefreshVisitAuthority(identity);
                        if (_visitEdits == 0 && Volatile.Read(ref _ending) != 0) CloseVisits();
                    }
                }
            }
        }

        // Under _visitGate. An edit that crossed End owns the lease until it
        // has inspected the final preference, even if its callback threw.
        private void CloseVisits()
        {
            try { if (_visitDelivery != null) _visitDelivery.Dispose(); }
            catch (Exception) { SimHub.Logging.Current.Warn("3SM pit visits: shutdown failed"); }
            _visitDelivery = null;
            try { _facts?.Dispose(); }
            catch (Exception) { SimHub.Logging.Current.Warn("3SM pit facts: shutdown failed"); }
            _facts = _requestedFacts = _requestedVisits = null;
            InterruptFacts();
        }

        internal void ApplyDiagnosticsSettings()
        {
            bool enabled;
            string token;
            string deviceId;
            lock (_settingsGate)
            {
                enabled = Settings != null && Settings.DiagnosticsEnabled && Settings.UseCentralRelay &&
                          !string.IsNullOrWhiteSpace(_deviceToken) && !string.IsNullOrWhiteSpace(Settings.DeviceId) &&
                          !string.IsNullOrWhiteSpace(Settings.BoundOwnerUserId);
                token = _deviceToken;
                deviceId = Settings == null ? null : Settings.DeviceId;
            }

            // The diagnostics gate only protects the reference. Dispose can wait for an
            // in-flight diagnostics request, so it must never hold up telemetry's brief read.
            DiagnosticsClient stopped = null;
            lock (_diagnosticsGate)
            {
                if (!enabled || Volatile.Read(ref _ending) != 0)
                {
                    stopped = _diagnostics;
                    _diagnostics = null;
                }
                else if (_diagnostics == null)
                {
                    DiagnosticsClient diagnostics = null;
                    try
                    {
                        var endpoint = BuildRelayEndpoint("simhub-diagnostic");
                        var store = _updaterStateStore;
                        diagnostics = new DiagnosticsClient(endpoint,
                            () => store == null ? UpdaterState.SafeDefaults() : store.LoadReadOnly());
                        diagnostics.Start(token, deviceId, InstalledVersion, typeof(PluginManager).Assembly.GetName().Version.ToString());
                        _diagnostics = diagnostics;
                    }
                    catch
                    {
                        // Diagnostics is optional. A failed init must not affect plugin load or telemetry.
                        stopped = diagnostics;
                        SimHub.Logging.Current.Warn("3SM Endurance diagnostics kon niet veilig starten; diagnostics blijft uit.");
                    }
                }
            }
            if (stopped != null) stopped.Dispose();
        }

        private void ObserveDiagnostics(DiagnosticsObservation observation)
        {
            DiagnosticsClient diagnostics;
            lock (_diagnosticsGate) diagnostics = _diagnostics;
            if (diagnostics != null) diagnostics.Observe(observation);
        }

        private void DisposeDiagnostics()
        {
            DiagnosticsClient diagnostics;
            lock (_diagnosticsGate) { diagnostics = _diagnostics; _diagnostics = null; }
            if (diagnostics != null) diagnostics.Dispose();
        }

        public Task<bool> PairAsync(string code)
        {
            lock (_sendGate)
            {
                if (Volatile.Read(ref _ending) != 0 || Interlocked.CompareExchange(ref _pairingBusy, 1, 0) != 0) return Task.FromResult(false);
                SuspendVisits();
                _activePairing = Task.Run(async () => await PairWithHostAsync(code, _shutdown.Token).ConfigureAwait(false));
                return _activePairing;
            }
        }

        private async Task<bool> PairWithHostAsync(string code, CancellationToken cancellationToken)
        {
            if (_observationHost == null) { Volatile.Write(ref _pairingBusy, 0); return false; }
            var result = await _observationHost.TransitionAsync(async cancel =>
            {
                if (!await PairCoreAsync(code, cancel).ConfigureAwait(false)) return null;
                lock (_settingsGate) return new ObservationProducerIdentity(_deviceToken, Settings.ObservationBinding());
            }, cancellationToken).ConfigureAwait(false);
            if (!result.CallbackInvoked) Volatile.Write(ref _pairingBusy, 0);
            return result.Committed;
        }

        private void ForgetUnprovenAuthorization()
        {
            lock (_settingsGate)
            {
                _measurementOutbox?.ResetStatusBinding(null);
                _deviceToken = string.Empty;
                Settings.DeviceTokenProtected = string.Empty;
                Settings.DeviceId = string.Empty;
                Settings.BoundOwnerUserId = string.Empty;
                Settings.InvalidateObservationGeneration();
                try { this.SaveCommonSettings("ConnectorSettings", Settings); }
                catch (Exception error) { SimHub.Logging.Current.Warn("3SM pairing: authorization invalidation save failed: " + error.GetType().Name); }
            }
        }

        private async Task<bool> PairCoreAsync(string code, CancellationToken cancellationToken)
        {
            // The host has withdrawn the old identity. Do not retain its notices during exchange.
            _measurementOutbox?.ResetStatusBinding(null);
            try
            {
                var normalized = (code ?? string.Empty).ToUpperInvariant().Replace("-", string.Empty).Replace(" ", string.Empty);
                if (normalized.Length != 8) throw new InvalidOperationException("pairingcode moet 8 tekens bevatten");
                var endpoint = BuildRelayEndpoint("simhub-pair");
                string connectorId;
                lock (_settingsGate) connectorId = NonEmpty(Settings.ConnectorId, Environment.MachineName);
                var payload = new PairingRequest
                {
                    Action = "exchange",
                    Code = normalized,
                    ConnectorId = connectorId,
                    DeviceName = Environment.MachineName,
                };
                var body = Serialize(payload, typeof(PairingRequest));
                using (var request = new HttpRequestMessage(HttpMethod.Post, endpoint))
                {
                    request.Content = new StringContent(body, Encoding.UTF8, "application/json");
                    using (var response = await _http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cancellationToken).ConfigureAwait(false))
                    {
                        var contentType = response.Content.Headers.ContentType;
                        if (contentType == null || !string.Equals(contentType.MediaType, "application/json", StringComparison.OrdinalIgnoreCase)) throw new HttpRequestException("pairingresponse is geen JSON");
                        if (response.Content.Headers.ContentLength.HasValue && response.Content.Headers.ContentLength.Value > 16384) throw new HttpRequestException("pairingresponse is te groot");
                        var responseBody = await ReadBoundedResponseAsync(response.Content, 16384, cancellationToken).ConfigureAwait(false);
                        cancellationToken.ThrowIfCancellationRequested();
                        var result = Deserialize<PairingResponse>(responseBody);
                        if (!response.IsSuccessStatusCode || result == null || !result.Paired
                            || !IsDeviceToken(result.DeviceToken)
                            || !IsGuid(result.DeviceId) || !IsGuid(result.OwnerUserId))
                        {
                            throw new HttpRequestException(result != null && !string.IsNullOrWhiteSpace(result.Error) ? result.Error : "pairing HTTP " + (int)response.StatusCode);
                        }
                        lock (_settingsGate)
                        {
                            cancellationToken.ThrowIfCancellationRequested();
                            if (Volatile.Read(ref _ending) != 0) throw new OperationCanceledException(cancellationToken);
                            // Never allocate generation one over unproven data after settings
                            // loss. The combined settings save still permits pairing and core.
                            if (!Settings.ObservationPairingGeneration.HasValue
                                && (!PrepareFreshVisitGeneration() || !_measurementOutbox.PrepareFreshGeneration()))
                                Settings.ObservationPairingGenerationPoisoned = true;
                            _deviceToken = Settings.CommitNewPair(result.DeviceId, result.OwnerUserId,
                                result.DeviceToken, _deviceToken, ProtectToken,
                                () => this.SaveCommonSettings("ConnectorSettings", Settings),
                                rollbackError => SimHub.Logging.Current.Warn("3SM Endurance pairingrollback kon niet worden opgeslagen: " + rollbackError));
                            _measurementOutbox?.ResetStatusBinding(MeasurementOutbox.BindingKey(Settings.ObservationBinding()));
                        }
                    }
                }
                _sessionId = "simhub-" + Guid.NewGuid().ToString("N");
                ResetUpdateWarning();
                Interlocked.Exchange(ref _sequence, -1);
                _tyreTracker.Reset();
                // Nieuw device = nieuw team: het oude plan en de oude cache zijn ongeldig.
                SyncOverlayAuth(true);
                Status = "Gekoppeld · wacht op iRacing";
                OnPropertyChanged("IsPaired");
                ApplyDiagnosticsSettings();
                return true;
            }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
            {
                ForgetUnprovenAuthorization();
                return false;
            }
            catch (Exception error)
            {
                ForgetUnprovenAuthorization();
                Status = "Pairing mislukt · " + error.Message;
                return false;
            }
            finally
            {
                Volatile.Write(ref _pairingBusy, 0);
            }
        }

        public Task<bool> UnpairAsync()
        {
            lock (_sendGate)
            {
                if (_observationHost == null || Volatile.Read(ref _ending) != 0
                    || Interlocked.CompareExchange(ref _pairingBusy, 1, 0) != 0) return Task.FromResult(false);
                SuspendVisits();
                _activePairing = Task.Run(async () =>
                {
                    var result = await _observationHost.TransitionAsync(cancel =>
                    {
                        try
                        {
                            _measurementOutbox?.ResetStatusBinding(null);
                            cancel.ThrowIfCancellationRequested();
                            if (!UnpairCore()) return Task.FromResult<ObservationProducerIdentity>(null);
                            lock (_settingsGate) return Task.FromResult(new ObservationProducerIdentity(_deviceToken, Settings.ObservationBinding()));
                        }
                        finally { Volatile.Write(ref _pairingBusy, 0); }
                    }, _shutdown.Token).ConfigureAwait(false);
                    if (!result.CallbackInvoked) Volatile.Write(ref _pairingBusy, 0);
                    return result.Committed;
                });
                return _activePairing;
            }
        }

        private bool UnpairCore()
        {
            lock (_settingsGate)
            {
                var oldToken = _deviceToken;
                var oldProtected = Settings.DeviceTokenProtected;
                var oldDeviceId = Settings.DeviceId;
                var oldRaceId = Settings.BoundRaceId;
                var oldTeamId = Settings.BoundTeamId;
                var oldOwnerId = Settings.BoundOwnerUserId;
                try
                {
                    _deviceToken = string.Empty;
                    Settings.DeviceTokenProtected = string.Empty;
                    Settings.DeviceId = string.Empty;
                    Settings.BoundRaceId = string.Empty;
                    Settings.BoundTeamId = string.Empty;
                    Settings.BoundOwnerUserId = string.Empty;
                    this.SaveCommonSettings("ConnectorSettings", Settings);
                }
                catch (Exception error)
                {
                    _deviceToken = oldToken;
                    Settings.DeviceTokenProtected = oldProtected;
                    Settings.DeviceId = oldDeviceId;
                    Settings.BoundRaceId = oldRaceId;
                    Settings.BoundTeamId = oldTeamId;
                    Settings.BoundOwnerUserId = oldOwnerId;
                    try { this.SaveCommonSettings("ConnectorSettings", Settings); }
                    catch (Exception rollbackError) { SimHub.Logging.Current.Warn("3SM Endurance unpairrollback kon niet worden opgeslagen: " + rollbackError); }
                    ForgetUnprovenAuthorization();
                    Status = "Lokaal vergeten mislukt · " + error.Message;
                    return false;
                }
            }
            ResetUpdateWarning();
            ApplyDiagnosticsSettings();
            // Token is nu leeg: stop het pollen en wis het plan van dit device, anders
            // blijft het dashboard de oude stint tonen.
            SyncOverlayAuth(true);
            Status = "Lokaal vergeten · trek het device ook op de 3SM-site in";
            OnPropertyChanged("IsPaired");
            return true;
        }

        // De overlay-client wordt één keer in Init gemaakt; pair/unpair wijzigen alleen
        // _deviceToken. Zonder deze sync blijft de overlay met het oude token (of zonder
        // token) pollen: na pair komt er nooit data, na unpair blijft het plan van het
        // vorige device staan. Lockorde: _settingsGate -> OverlayClient._gate (nooit omgekeerd).
        private void SyncOverlayAuth(bool resetPlanning)
        {
            var client = _overlayClient;
            if (client == null) return;
            string token;
            lock (_settingsGate) token = _deviceToken;
            try
            {
                if (resetPlanning) client.Clear();
                client.SetToken(token);
            }
            catch (Exception error)
            {
                SimHub.Logging.Current.Warn("3SM overlay: token kon niet worden bijgewerkt: " + error.Message);
            }
        }

        private TelemetryEnvelope Capture(PluginManager manager, GameData data, bool central, bool isInCar, out DiagnosticsObservation diagnosticObservation)
        {
            var fuel = Math.Max(0, GetDouble(manager, Settings.FuelProperty, 0));
            var fuelPerLap = GetNullableDouble(manager, Settings.FuelPerLapProperty, true);
            var estimatedLaps = GetNullableDouble(manager, Settings.EstimatedLapsProperty, false);
            if (!estimatedLaps.HasValue && fuelPerLap.HasValue && fuelPerLap.Value > 0) estimatedLaps = fuel / fuelPerLap.Value;
            var snapshot = data.NewData;
            var player = snapshot.Opponents == null ? null : snapshot.Opponents.FirstOrDefault(opponent => opponent != null && opponent.IsPlayer);
            var currentDriverId = FirstNonEmpty(player == null ? null : player.Id, GetNullableString(manager, Settings.CurrentDriverIdProperty));
            var currentDriverName = FirstNonEmpty(snapshot.PlayerName, player == null ? null : player.Name, GetNullableString(manager, Settings.CurrentDriverNameProperty));
            var carId = FirstNonEmpty(snapshot.CarId, GetNullableString(manager, Settings.CarIdProperty));
            var carName = FirstNonEmpty(snapshot.CarModel, player == null ? null : player.CarName, GetNullableString(manager, Settings.CarNameProperty));
            var trackName = FirstNonEmpty(snapshot.TrackName, GetNullableString(manager, Settings.TrackNameProperty));
            var trackConfig = FirstNonEmpty(snapshot.TrackConfig, GetNullableString(manager, Settings.TrackConfigProperty));
            var position = PositiveOrNull(snapshot.Position) ?? PositiveOrNull(GetInt(manager, Settings.PositionProperty, 0));
            var classPosition = PositiveOrNull(player == null ? 0 : player.PositionInClass) ?? PositiveOrNull(GetInt(manager, Settings.ClassPositionProperty, 0));
            var flag = ResolveFlag(snapshot, GetRaw(manager, Settings.FlagProperty));
            bool rawTelemetryAvailable;
            var sessionTimeSeconds = _sessionTime.ReadWithHealth(snapshot, out rawTelemetryAvailable);
            var nextSequence = Interlocked.Increment(ref _sequence);
            diagnosticObservation = new DiagnosticsObservation
            {
                GameConnected = true,
                RawDataAvailable = snapshot != null,
                RawTelemetryAvailable = rawTelemetryAvailable,
                SessionTimeReadOk = sessionTimeSeconds.HasValue,
                SessionTimeSeconds = sessionTimeSeconds,
                Sequence = nextSequence
            };
            return new TelemetryEnvelope
            {
                ProtocolVersion = 2,
                Sequence = nextSequence,
                CapturedAt = DateTime.UtcNow.ToString("o"),
                Source = new TelemetrySource { ConnectorId = NonEmpty(Settings.ConnectorId, Environment.MachineName), SimHubVersion = typeof(PluginManager).Assembly.GetName().Version.ToString(), Game = "IRacing" },
                Race = new RaceIdentity
                {
                    EventId = central ? "connection-test" : Settings.EventId,
                    TeamId = central ? "unassigned" : Settings.TeamId,
                    SessionId = _sessionId,
                    DriverId = central ? null : (string.IsNullOrWhiteSpace(Settings.DriverId) ? null : Settings.DriverId),
                    CurrentDriverId = currentDriverId,
                    CurrentDriverName = currentDriverName,
                    CarId = carId,
                    CarName = carName,
                    TrackName = trackName,
                    TrackConfig = trackConfig,
                },
                Telemetry = new TelemetryValues
                {
                    Connected = true,
                    SessionTimeSeconds = sessionTimeSeconds,
                    Lap = Math.Max(0, GetInt(manager, Settings.LapProperty, 0)),
                    CompletedLaps = Math.Max(0, GetInt(manager, Settings.CompletedLapsProperty, 0)),
                    LapTimeSeconds = GetNullableSeconds(manager, Settings.LapTimeProperty),
                    Position = position,
                    ClassPosition = classPosition,
                    SpeedKph = Clamp(GetDouble(manager, Settings.SpeedProperty, 0), 0, 500),
                    FuelLitres = Clamp(fuel, 0, 250),
                    FuelPerLapLitres = fuelPerLap,
                    EstimatedLapsRemaining = estimatedLaps,
                    InPitLane = GetBool(manager, Settings.PitLaneProperty, false),
                    PitLimiter = GetBool(manager, Settings.PitLimiterProperty, false),
                    StintElapsedSeconds = _stintClock.Elapsed.TotalSeconds,
                    Incidents = NonNegativeOrNull(GetNullableInt(manager, Settings.IncidentsProperty)),
                    Flag = flag,
                    IsInCar = isInCar,
                }
            };
        }

        // Stint-berekening: brandstof per ronde (gladgestreken) + resterende ronden.
        private int _fuelTrackLap = -1;
        private double _fuelAtLapStart;
        private double _fuelPerLap;

        private void UpdateFuelStint(double fuelLitres, int completedLaps)
        {
            if (completedLaps <= 0 || fuelLitres <= 0) return;
            if (_fuelTrackLap >= 0 && completedLaps < _fuelTrackLap) { _fuelTrackLap = -1; _fuelPerLap = 0; }
            if (_fuelTrackLap < 0) { _fuelTrackLap = completedLaps; _fuelAtLapStart = fuelLitres; return; }
            if (completedLaps > _fuelTrackLap)
            {
                var laps = completedLaps - _fuelTrackLap;
                var used = _fuelAtLapStart - fuelLitres;
                if (used > 0.05 && used < 300)
                {
                    var perLap = used / laps;
                    _fuelPerLap = _fuelPerLap <= 0 ? perLap : (_fuelPerLap * 0.7 + perLap * 0.3);
                }
                _fuelTrackLap = completedLaps;
                _fuelAtLapStart = fuelLitres;
            }
        }


        private void StartLightsFor(PluginManager manager, out int? startLights, out bool isStartSequence)
        {
            startLights = null;
            isStartSequence = false;
            var bf = (uint)GetDouble(manager, "DataCorePlugin.GameRawData.Telemetry.SessionFlags", 0);
            if (bf == 0u) return;
            if ((bf & 0x80000000u) != 0u) { startLights = 0; isStartSequence = true; }
            else if ((bf & 0x40000000u) != 0u) { startLights = 2; isStartSequence = true; }
            else if ((bf & 0x20000000u) != 0u) { startLights = 1; isStartSequence = true; }
        }


        private V3Identity ReadPitIdentity(PluginManager manager, StatusDataBase snapshot, string playerId, string playerName)
        {
            return new V3Identity
            {
                TrackId = TrackIdentityReader.Read(snapshot),
                CurrentDriverId = FirstNonEmpty(playerId, GetNullableString(manager, Settings.CurrentDriverIdProperty)),
                CurrentDriverName = FirstNonEmpty(snapshot.PlayerName, playerName, GetNullableString(manager, Settings.CurrentDriverNameProperty)),
                CarId = FirstNonEmpty(snapshot.CarId, GetNullableString(manager, Settings.CarIdProperty)),
                TrackConfig = FirstNonEmpty(snapshot.TrackConfig, GetNullableString(manager, Settings.TrackConfigProperty))
            };
        }

        // Host snapshot before settings -> visit gate. Transport callbacks take only
        // the last lock: the host may still own its lease when HTTP completes.
        private void RefreshVisitAuthority(ObservationProducerIdentity identity)
        {
            var binding = Settings?.ObservationBinding();
            lock (_visitGate)
            {
                if (Settings != null && (!Settings.ObservationOptIn || _visitPurgePending))
                {
                    if (!_visitOptedOut)
                    {
                        _visitRequest++;
                        _visitEpoch++;
                        _pitVisits.InterruptGates();
                        _visitBinding = null;
                        _visitInitialized = false;
                        _visitOptedOut = PurgeRevokedVisits();
                        _visitPurgePending = !_visitOptedOut;
                        if (_visitPurgePending) Settings.ObservationPreference = false;
                    }
                    if (!Settings.ObservationOptIn) return;
                }
                // End alone is not a revocation. Never re-arm during shutdown.
                if (_visitDelivery == null || Volatile.Read(ref _ending) != 0) return;
                _visitOptedOut = false;
                var allowed = Volatile.Read(ref _pairingBusy) == 0
                    && Settings != null && Settings.UseCentralRelay
                    && identity != null && identity.HasAuthorization && identity.Token == _deviceToken
                    && ObservationBindingRules.SamePairing(identity.Binding, binding);
                var key = allowed ? PitVisitTick.Key(binding) : null;
                if (_visitInitialized && _visitBinding == key) return;
                if (!allowed) { SuspendVisits(PitVisitTick.Key(binding)); return; }
                try
                {
                    var ingest = BuildRelayEndpoint(V3IngestFunction).AbsoluteUri;
                    _visitDelivery.UpdateAuthority(key, true, ingest, _deviceToken);
                    try { _facts?.UpdateAuthority(key, true, ingest, _deviceToken); }
                    catch (Exception) { SimHub.Logging.Current.Warn("3SM pit facts: authority unavailable"); }
                    _visitBinding = key;
                    _visitInitialized = true;
                    _visitHadGrant = false;
                    _visitRequest++;
                    _visitEpoch++;
                    _pitVisits.InterruptGates();
                }
                catch (Exception) { SuspendVisits(); }
            }
        }

        // Both authenticated bootstrap and Pair can allocate generation one.
        // Never let an old journal with the very same key become current again.
        private bool PrepareFreshVisitGeneration()
        {
            lock (_visitGate)
            {
                if (_visitDelivery == null || Volatile.Read(ref _ending) != 0) return false;
                return PurgeRevokedVisits();
            }
        }

        private static string VisitDirectory() => Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "3SM Endurance Connector");

        // Even a host without a writer lease must leave both revocation markers.
        private bool RetireVisits(PitVisitDelivery worker, bool facts)
        {
            try
            {
                if (worker != null) return worker.PurgeRevoked();
                var folder = _visitDelivery?.JournalDirectory ?? _facts?.JournalDirectory ?? VisitDirectory();
                using (var temporary = facts ? PitVisitDelivery.OpenFacts(folder) : new PitVisitDelivery(folder))
                    return temporary.PurgeRevoked();
            }
            catch (Exception) { return false; }
        }

        // Called only under _visitGate; a failed purge must not break core telemetry.
        private bool PurgeRevokedVisits()
        {
            InterruptFacts();
            if (RetireVisits(_visitDelivery, false) & RetireVisits(_facts, true)) return true;
            SimHub.Logging.Current.Warn("3SM pit visits: purge unavailable");
            return false;
        }

        private void SuspendVisits(string revokedBinding = null)
        {
            lock (_visitGate)
            {
                _visitRequest++;
                _visitEpoch++;
                _pitVisits.InterruptGates();
                bool retire = _visitBinding != null || revokedBinding != null || Volatile.Read(ref _pairingBusy) != 0;
                _visitBinding = null;
                _visitInitialized = true;
                if (retire && !PurgeRevokedVisits())
                {
                    _visitOptedOut = false;
                    _visitPurgePending = true;
                }
            }
        }

        private void PumpVisits()
        {
            lock (_visitGate)
            {
                if (_visitBinding == null || UpdateRequired || Volatile.Read(ref _ending) != 0 || Volatile.Read(ref _pairingBusy) != 0) return;
                // Publish this visit's launch before the linked facts snapshot it.
                try { _visitDelivery.Pump(); }
                catch (Exception) { SimHub.Logging.Current.Warn("3SM pit visits: pump failed"); }
                try { _facts?.Pump(); }
                catch (Exception) { SimHub.Logging.Current.Warn("3SM pit facts: pump failed"); }
            }
        }

        private long BeginVisitRequest(ObservationPairingBinding binding)
        {
            lock (_visitGate)
            {
                if (_visitBinding == null || _visitBinding != PitVisitTick.Key(binding) || _visitDelivery == null) return 0;
                _requestedVisits = _visitDelivery;
                _requestedFacts = _facts;
                _visitRequestGeneration = _visitDelivery.GrantGeneration;
                _factRequestGeneration = _facts?.GrantGeneration ?? 0;
                return ++_visitRequest;
            }
        }

        private void ObserveVisitResponse(long request, int status, string json)
        {
            lock (_visitGate)
            {
                if (request == 0 || request != _visitRequest || _visitBinding == null
                    || Volatile.Read(ref _ending) != 0 || Volatile.Read(ref _pairingBusy) != 0) return;
                _visitRequest++;
                try
                {
                    var before = _visitDelivery.PolicyUpdatedAt;
                    var version = _visitDelivery.PolicyVersion;
                    // Delivery validates server identity against the original key.
                    // A non-202 or transport error can only withdraw the capability.
                    if (status != 202) _visitDelivery.ObserveResponse(_visitBinding, null);
                    else if (_visitDelivery == _requestedVisits)
                        _visitDelivery.ObservePair(_visitBinding, json, _visitRequestGeneration,
                            _requestedFacts, _factRequestGeneration, _visitVersion);
                    if (_factOrigin != null && (_factWindow != _facts?.ReadyGeneration
                        || _factOrigin.PolicyTime != _visitDelivery.PolicyUpdatedAt
                        || _factOrigin.PolicyVersion != _visitDelivery.PolicyVersion)) InterruptFacts();
                    var after = _visitDelivery.PolicyUpdatedAt;
                    if (_visitHadGrant && (before == null || before != after || version != _visitDelivery.PolicyVersion))
                    {
                        _visitEpoch++;
                        _pitVisits.InterruptGates();
                    }
                    _visitHadGrant = after != null;
                }
                catch (Exception) { SuspendVisits(); }
            }
        }

        private void InterruptFacts()
        {
            _factWindow = null;
            _factOrigin = null;
            _pitVisits.InterruptGates();
        }

        private sealed class VisitTransport : IObservationSendTransport
        {
            private readonly EnduranceConnectorPlugin _plugin;
            private readonly IObservationSendTransport _inner;
            internal VisitTransport(EnduranceConnectorPlugin plugin, IObservationSendTransport inner)
            { _plugin = plugin; _inner = inner; }

            public async Task<ObservationTransportResponse> SendAsync(SendEnvelope envelope, Func<bool> guard, CancellationToken cancel)
            {
                var request = _plugin.BeginVisitRequest(envelope?.Binding);
                ObservationTransportResponse response = null;
                try
                {
                    response = await _inner.SendAsync(envelope, guard, cancel).ConfigureAwait(false);
                    return response;
                }
                finally
                {
                    if (response == null || response.Status == ObservationTransportStatus.Response)
                        _plugin.ObserveVisitResponse(request, cancel.IsCancellationRequested ? 0 : response?.HttpStatus ?? 0, response?.Body);
                }
            }
        }

        private void ObservePitTick(PluginManager manager, GameData data, bool isInCar)
        {
            try
            {
                var utc = DateTime.UtcNow;
                var snapshot = data.NewData;
                var raw = new RawChannelReader(snapshot, property => GetRaw(manager, property));
                var player = snapshot.Opponents?.FirstOrDefault(o => o != null && o.IsPlayer);
                int? lights;
                bool start;
                StartLightsFor(manager, out lights, out start);
                var session = new V3Session
                {
                    IsStartSequence = start,
                    StartLights = lights,
                    IsInCar = isInCar,
                    SessionTimeSeconds = _sessionTime.Read(snapshot),
                    SessionState = raw.ReadSessionPhase(),
                    SessionType = ReadSessionType(snapshot.SessionTypeName, raw),
                    ObservedSessionId = BuildObservedSessionId(raw, requireStrong: true)
                };
                PitVisitTick tick;
                lock (_visitGate)
                {
                    if (Volatile.Read(ref _ending) != 0 || Volatile.Read(ref _pairingBusy) != 0) { _pitVisits.Interrupt(); return; }
                    tick = new PitVisitTick {
                        Utc = utc, StartSequence = PitVisitLearner.RacingFlags(_pitRaceFlags) ? (bool?)start : null,
                        Binding = _visitBinding, AuthorityEpoch = _visitEpoch, Version = _visitVersion,
                        VisitConsent = _wearLaunch.VisitConsent,
                        Segment = _measurementPipeline?.ObservedSessionId == session.ObservedSessionId ? _visitSegment : null,
                        PolicyTime = _visitDelivery?.PolicyUpdatedAt, PolicyVersion = _visitDelivery?.PolicyVersion ?? 0
                    };
                }
                tick.InPitStall = raw.StopFlag("PlayerCarInPitStall");
                tick.FuelLitres = CaptureValueRules.FuelLitres(RawChannelReader.CaptureNumber(GetRaw(manager, Settings.FuelProperty)));
                var identity = ReadPitIdentity(manager, snapshot, player?.Id, player?.Name);
                var speed = GetNullableDouble(manager, Settings.SpeedProperty, false);
                var valid = player == null ? null : PaceBool(player, "LapValid");
                var incidents = NonNegativeOrNull(GetNullableInt(manager, Settings.IncidentsProperty));
                var lastLap = GetNullableSeconds(manager, Settings.LastLapTimeProperty);
                try { if (player == null || snapshot.Opponents.Count(o => o != null && o.IsPlayer) != 1) _visitSample = null; }
                catch (Exception) { _visitSample = null; }
                lock (_visitGate)
                {
                    var bindingKey = tick.Binding;
                    bool Current() => bindingKey == _visitBinding && tick.AuthorityEpoch == _visitEpoch && Volatile.Read(ref _ending) == 0
                        && Volatile.Read(ref _pairingBusy) == 0 && !UpdateRequired && Settings.ObservationOptIn && Settings.UseCentralRelay
                        && tick.VisitConsent == _wearLaunch.VisitConsent && tick.PolicyTime == _visitDelivery?.PolicyUpdatedAt
                        && tick.PolicyVersion == (_visitDelivery?.PolicyVersion ?? 0);
                    if (!Current()) { _pitVisits.Interrupt(); return; }
                    var capture = new PitVisitCapture(_visitSample, ContinueFacts(tick, session.SessionTimeSeconds) ? _visitSdk : null, body =>
                    {
                        try
                        {
                            if (Current() && _visitDelivery.Enqueue(bindingKey, body)) return true;
                            SimHub.Logging.Current.Warn("3SM pit visits: not queued");
                        }
                        catch (Exception) { SimHub.Logging.Current.Warn("3SM pit visits: journal unavailable"); }
                        return false;
                    });
                    _pitVisits.ObserveTick(_sessionId, identity, session, raw, speed, valid, _pitRaceFlags, incidents, lastLap, player?.Name, tick, capture);
                    // A later B uses the immutable parent, even after its ACK.
                    if (capture.Stop != null && Current()) OfferSupplement(capture.Stop);
                    if (capture.Gate != null && Current()) OfferSupplement(capture.Gate);
                }
            }
            catch { _pitVisits.Interrupt(); }
        }

        // Snapshot before reading the SDK. A grant arriving while sampling
        // cannot retroactively admit that tick or its left-hand bracket.
        private void BeginFactTick(bool isInCar)
        {
            lock (_visitGate)
            {
                _factTick = isInCar ? _facts?.ReadyGeneration : null;
                _gateEpoch = _factTick.HasValue ? (long?)_visitEpoch : null;
                if (_factWindow != null && _factWindow != _factTick) InterruptFacts();
            }
        }

        private bool ContinueFacts(PitVisitTick tick, double? seconds)
        {
            if (!_factTick.HasValue || _gateEpoch != _visitEpoch || _factTick != _facts?.ReadyGeneration
                || tick.PolicyTime == null || tick.PolicyVersion <= 0 || tick.Binding == null || !(seconds >= 0))
            {
                if (_factWindow.HasValue) InterruptFacts();
                return false;
            }
            if (_factWindow != _factTick || !tick.SameAuthority(_factOrigin) || seconds < _factSimSince)
            {
                InterruptFacts();
                _factWindow = _factTick;
                _factOrigin = tick;
                _factSimSince = seconds.Value;
            }
            return true;
        }

        private void OfferSupplement(PitVisitSupplement supplement)
        {
            if (!_factWindow.HasValue || _facts?.ReadyGeneration != _factWindow) return;
            try
            {
                var payload = PitFactWire.FromSupplement(supplement, _factOrigin.Utc, _factSimSince, _visitVersion);
                if (payload != null && !_facts.EnqueueFact(_visitBinding, _factWindow.Value, supplement.ParentJson, payload))
                    SimHub.Logging.Current.Warn("3SM pit facts: not queued");
            }
            catch (Exception) { SimHub.Logging.Current.Warn("3SM pit visits: supplement unavailable"); }
        }

        internal TelemetryEnvelopeV3 CaptureV3(PluginManager manager, GameData data, bool isInCar, out DiagnosticsObservation diagnosticObservation)
        {
            var snapshot = data.NewData;
            var player = snapshot.Opponents == null ? null : snapshot.Opponents.FirstOrDefault(opponent => opponent != null && opponent.IsPlayer);
            var identity = ReadPitIdentity(manager, snapshot, player?.Id, player?.Name);
            identity.CarName = FirstNonEmpty(snapshot.CarModel, player == null ? null : player.CarName, GetNullableString(manager, Settings.CarNameProperty));
            var trackName = FirstNonEmpty(snapshot.TrackName, GetNullableString(manager, Settings.TrackNameProperty));
            identity.TrackName = trackName;
            var position = PositiveOrNull(snapshot.Position) ?? PositiveOrNull(GetInt(manager, Settings.PositionProperty, 0));
            var classPosition = PositiveOrNull(player == null ? 0 : player.PositionInClass) ?? PositiveOrNull(GetInt(manager, Settings.ClassPositionProperty, 0));
            // Vlaggen komen uit de per-tick resolutie in DataUpdate (PublishFlags).
            var flagNames = _lastFlagNames;
            var completedLaps = Math.Max(0, GetInt(manager, Settings.CompletedLapsProperty, 0));
            var lapTimeSeconds = GetNullableSeconds(manager, Settings.LastLapTimeProperty);
            // Eerst de ingestelde property; die blijkt leeg (F2Time is een rondetijd, geen achterstand).
            // Valt terug op de spelersrij uit de tegenstanderlijst: dezelfde bron die bij de rest werkt.
            var gapToLeader = GetNullableSeconds(manager, Settings.GapToLeaderProperty)
                ?? (player == null ? null : SignedSeconds(player.GaptoLeader));
            // V3/0.4.0: populatie van bestaande nullable eigen-auto velden (NULL-tolerant).
            var sessionTimeRemaining = GetNullableSeconds(manager, Settings.SessionTimeRemainingProperty);
            var sessionLapsRemaining = GetNullableInt(manager, Settings.SessionLapsRemainingProperty);
            var currentLapElapsed = GetNullableSeconds(manager, Settings.CurrentLapElapsedProperty)
                ?? GetNullableSeconds(manager, "DataCorePlugin.GameData.NewData.CurrentLapTime");
            var bestLapTime = GetNullableSeconds(manager, Settings.BestLapTimeProperty);
            var lapDistancePct = RawChannelReader.CaptureNumber(GetRaw(manager, Settings.LapDistancePctProperty))
                ?? (player == null ? null : Clamp01(NullableSeconds(player.TrackPositionPercent)));
            // Ontbrekende brandstof is null, geen 0. 0 is een echte meting (lege tank in
            // de garage) en blijft 0. Zie CaptureValueRules en CaptureNullSemanticsTests.
            var fuel = CaptureValueRules.FuelLitres(RawChannelReader.CaptureNumber(GetRaw(manager, Settings.FuelProperty)));
            var fuelCapacity = ResolveFuelCapacity(manager);
            if (fuel.HasValue) UpdateFuelStint(fuel.Value, completedLaps);
            var incidents = NonNegativeOrNull(GetNullableInt(manager, Settings.IncidentsProperty));
            // Pitstraat: één nullable waarneming, ruwe SDK eerst. Zonder bron null, niet false.
            var inPitLaneProperty = GetNullableBool(manager, Settings.PitLaneProperty);
            var nextSequence = Interlocked.Increment(ref _sequence);

            bool rawTelemetryAvailable;
            var sessionTimeSeconds = _sessionTime.ReadWithHealth(snapshot, out rawTelemetryAvailable);
            diagnosticObservation = new DiagnosticsObservation
            {
                GameConnected = true,
                RawDataAvailable = snapshot != null,
                RawTelemetryAvailable = rawTelemetryAvailable,
                SessionTimeReadOk = sessionTimeSeconds.HasValue,
                SessionTimeSeconds = sessionTimeSeconds,
                Sequence = nextSequence
            };

            var flags = flagNames == null ? null : new List<string>(flagNames);

            int? startLights; bool isStartSequence;
            StartLightsFor(manager, out startLights, out isStartSequence);
            // 0.7.0: één lezer voor alle ruwe iRacing-kanalen (property-pad, dan reflectie).
            // Wordt pas gebruikt als het bijbehorende blok aan staat; de lezer doet zelf niets.
            var rawChannels = new RawChannelReader(snapshot, property => GetRaw(manager, property));
            var pitLaneOpen = rawChannels.StopFlag("PitsOpen");
            var onPitRoad = CaptureValueRules.OnPitRoad(rawChannels.ReadBool("OnPitRoad"), inPitLaneProperty);

            var observedSession = BuildObservedSessionId(rawChannels, requireStrong: true);
            var sessionType = ReadSessionType(snapshot.SessionTypeName, rawChannels);
            var sessionKey = _sessionId + "|" + (observedSession ?? BuildObservedSessionId(rawChannels)) + "|" + sessionType;

            var trackId = identity.TrackId;
            var trackKey = trackName == null && !trackId.HasValue ? null
                : (trackId.HasValue ? trackId.Value.ToString(System.Globalization.CultureInfo.InvariantCulture) : trackName)
                    + "|" + (identity.TrackConfig ?? string.Empty);
            var lapDistance = NormalizeLapDist(lapDistancePct);


            _sectorProgress.BeginContext(trackKey, sessionKey);
            var layoutNow = _sendClock.ElapsedMilliseconds;
            if (isInCar && !_sectorProgress.HasPublishedLayout && layoutNow - _lastSectorLayoutProbeMs >= 3000)
            {
                _lastSectorLayoutProbeMs = layoutNow;
                _sectorProgress.PublishBoundaries(rawChannels.ReadSectorStarts());
            }
            var sectorProgress = _sectorProgress.Update(
                isInCar ? currentLapElapsed : null, lapDistance,
                snapshot.CurrentSectorIndex, snapshot.SectorsCount, onPitRoad,
                NonNegativeOrNull(GetNullableInt(manager, Settings.CompletedLapsProperty)));

            var opponents = BuildOpponentSnapshot(snapshot, rawChannels);
            LogDriverRatingSnapshot(opponents);

            var frame = new TelemetryEnvelopeV3
            {
                ProtocolVersion = 3,
                Sequence = nextSequence,
                CapturedAt = DateTime.UtcNow.ToString("o"),
                TransportSessionId = _sessionId,
                // 0.7.2.0 additief: het frame meldt zijn schemarevisie en wat deze connector
                // kan. protocolVersion blijft 3. De meetsleutels zelf (measurementEvents,
                // lapSummaries) komen uit de outbox bij het verzenden.
                SchemaRevision = MeasurementContract.SchemaRevision,
                Capabilities = V3Capabilities.From(ConnectorCapabilities.Implemented()),

                SectorProgress = sectorProgress.HasValue
                    ? new V3SectorProgress
                    {
                        Index = sectorProgress.Value.Index,
                        Count = sectorProgress.Value.Count,
                        ElapsedSeconds = Math.Round(sectorProgress.Value.ElapsedSeconds, 3),
                        ProgressPct = Math.Round(sectorProgress.Value.ProgressPct, 1),
                        Learned = sectorProgress.Value.Learned
                    }
                    : null,
                // Herkomst: SimHub-versie en plug-inversie zijn twee verschillende dingen.
                // Null als er niets te melden is; EmitDefaultValue=false laat de sleutel
                // dan weg en houdt een 0.7.x-frame byte-identiek.
                Source = BuildV3Source(),
                Identity = identity,
                Session = new V3Session
                {
                    IsInCar = isInCar,
                    SessionTimeSeconds = sessionTimeSeconds,
                    SessionTimeRemainingSeconds = NormalizeTimeRemaining(sessionTimeRemaining),
                    SessionLapsRemaining = NormalizeRemainingLaps(sessionLapsRemaining),
                    Flags = flags == null || flags.Count == 0 ? null : flags.ToArray(),
                    SessionState = rawChannels.ReadSessionPhase(),
                    StartLights = startLights,
                    PitLaneOpen = pitLaneOpen,
                    IsStartSequence = isStartSequence,
                    SessionType = sessionType,
                    ObservedSessionId = observedSession,
                },
                Timing = new V3Timing
                {
                    CurrentLapElapsedSeconds = NormalizeTiming(currentLapElapsed),
                    LastLapTimeSeconds = lapTimeSeconds,
                    BestLapTimeSeconds = NormalizeTiming(bestLapTime),
                    CompletedLaps = completedLaps,
                },
                Position = new V3Position
                {
                    Position = position,
                    ClassPosition = classPosition,
                    GapToLeaderSeconds = gapToLeader,
                },
                Track = new V3Track
                {
                    LapDistancePct = NormalizeLapDist(lapDistancePct),
                    TrackSurface = "unknown",
                    OnPitRoad = onPitRoad,
                },
                Fuel = new V3Fuel
                {
                    // Zonder meting blijft dit null: een verzonnen 0 L is erger dan "onbekend".
                    FuelLitres = fuel,
                    FuelPct = CaptureValueRules.FuelPercent(fuel, fuelCapacity),
                    FuelPerLapLitres = _fuelPerLap > 0 ? (double?)Math.Round(_fuelPerLap, 3) : null,
                    LapsRemaining = CaptureValueRules.LapsRemaining(fuel, _fuelPerLap, snapshot != null ? snapshot.EstimatedFuelRemaingLaps : null),
                    FuelCapacityLitres = fuelCapacity,
                },
                RaceState = new V3RaceState
                {
                    Incidents = incidents,
                    IncidentLimit = NonNegativeOrNull(GetNullableInt(manager, "DataCorePlugin.GameRawData.SessionData.WeekendInfo.WeekendOptions.IncidentLimit")),
                },
                PitService = new V3PitService
                {
                    // 0.7.0: het ruwe bitfield stond in het contract maar werd hard op null gezet.
                    // Het is de INTENTIE van de rijder (wat hij aanvinkte), niet de uitkomst; de
                    // plugin interpreteert geen bits. Ontbreekt het kanaal, dan blijft het null.
                    PitServiceFlagsRaw = CaptureValueRules.PitServiceFlags(rawChannels.ReadInt("PitSvFlags", int.MinValue, int.MaxValue)),
                    // 0.7.1: de resterende reparatietijd stond óók in het contract en werd
                    // genegeerd. iRacing publiceert hem per kanaal (seconden). 0 is een echte
                    // meting ("niets open"); ontbreekt het kanaal, dan blijft het null en
                    // verzint de plugin niets.
                    RequiredRepairSeconds = ReadRepairSeconds(rawChannels, "PitRepairLeft"),
                    OptionalRepairSeconds = ReadRepairSeconds(rawChannels, "PitOptRepairLeft"),
                },
                Opponents = opponents,
                Vehicle = CaptureVehicle(manager, ReadDirectSdk()),  // altijd: de vier SDK-velden zijn de reden dat we direct lezen
                // 0.7.0: optioneel root-blok, alleen gevuld als de instelling aan staat (de
                // server moet het blok kennen; een oude receiver geeft 422 op een nieuwe key).
                // 0.7.1: niet meer elk frame — zie PublishTyres (wijziging of 30 s-hartslag).
                Tyres = Settings.TyreTelemetryEnabled
                    ? PublishTyres(CaptureTyres(rawChannels, sessionTimeSeconds, completedLaps), Settings.TyreSnapshotIntervalMilliseconds, onPitRoad)
                    : null,
            };
            var evidence = _pitVisits.AttachPending(frame);
            frame.StopEvidence = _pitwallWire.Observe(frame, rawChannels, evidence);
            return frame;
        }

        private static double? VehicleNumber(PluginManager manager, string name, double maximum, bool positive = false)
        {
            var value = GetNullableDouble(manager, "DataCorePlugin.GameData.NewData." + name, positive);
            return value.HasValue && value.Value <= maximum ? value : null;
        }

        // Tankinhoud: iRacing publiceert DriverCarFuelMaxLtr in de sessiegegevens.
        // SimHub's generieke laag noemt het per game anders, dus we proberen de
        // bekende paden in volgorde en nemen de eerste plausibele waarde.
        private static double? ResolveFuelCapacity(PluginManager manager)
        {
            var paths = new[]
            {
                "DataCorePlugin.GameRawData.SessionData.DriverInfo.DriverCarFuelMaxLtr",
                "DataCorePlugin.GameData.NewData.FuelCapacity",
                "DataCorePlugin.GameData.NewData.FuelMax",
            };
            foreach (var path in paths)
            {
                var value = RawChannelReader.CaptureNumber(GetRaw(manager, path));
                if (value.HasValue && value.Value > 0 && value.Value <= 300)
                    return value; // Preserve the measured denominator; round only for display.
            }
            return null;
        }

        // Resterende reparatietijd (seconden) uit één ruw kanaal. De validator accepteert
        // 0..86400 en gebruikt -1 als "onbekend"; alles daarbuiten of onleesbaar wordt null.
        // Eén decimaal: het kanaal is een float en de ruwe waarde schrijft anders 17 cijfers uit.
        // 0 blijft 0 — dat is "er staat niets meer open", geen ontbrekende meting.
        private static double? ReadRepairSeconds(RawChannelReader channels, string channel)
        {
            // De regels doen de bereik- en sentinelcontrole (-1 = onbekend, 0 = "niets open").
            return CaptureValueRules.RepairSeconds(channels.ReadNumber(channel, double.MinValue, double.MaxValue));
        }

        /// <summary>
        /// 0.7.1: het bandenblok hoeft niet elk frame mee. De tracker wordt elke tick
        /// bijgewerkt (daar zit de detectie van een nieuwe set en van de pit-entry), maar
        /// het blok gaat alleen de deur uit als de inhoud verandert of als het interval
        /// (standaard 30 s) verstreken is. Tussen die momenten blijft het veld weg
        /// (EmitDefaultValue=false) en is het frame dus kleiner. Het hek onthoudt de
        /// laatst verzonden stand, zodat de hartslag altijd dezelfde volledige meting
        /// stuurt in plaats van een half gevuld blok.
        ///
        /// In de pitstraat gaat het blok altijd mee: daar schrijft de server bij pit-exit
        /// het banden-anker (de wear van de set die eraf ging). Een gedempt frame op precies
        /// die flank zou dat anker stil laten vallen.
        /// </summary>
        private V3Tyres PublishTyres(V3Tyres fresh, int intervalMilliseconds, bool? inPitLane)
        {
            if (fresh == null) return null;
            var now = DateTime.UtcNow.Ticks / TimeSpan.TicksPerMillisecond;
            return _tyreGate.ShouldPublish(TyreSignature.Of(fresh), now, intervalMilliseconds, inPitLane) ? fresh : null;
        }

        private bool WearEvidenceValid(TelemetryEnvelopeV3 envelope, ObservationProducerIdentity identity)
        {
            return envelope.Tyres?.WearEvidenceV1 == null || _tyreTracker.Permitted(envelope,
                _observationReadiness?.WearGrantFor(identity?.Binding), DateTime.UtcNow);
        }

        private string SerializePermittedTelemetry(TelemetryEnvelopeV3 envelope, ObservationProducerIdentity identity)
        {
            // Permission may have changed since capture, before the queued send.
            if (Settings == null || !Settings.ObservationOptIn || !Settings.UseCentralRelay
                || envelope.VisitConsent != _wearLaunch.VisitConsent) envelope.PitVisits = null;
            if (Settings == null || !Settings.TyreTelemetryEnabled) TyrePublishGate.RemoveWear(envelope);
            else if (!WearEvidenceValid(envelope, identity)) envelope.Tyres.WearEvidenceV1 = null;
            return SerializeWithinBudget(envelope);
        }

        private V3Tyre CaptureTyre(PluginManager manager, string corner)
        {
            var pressure = VehicleNumber(manager, "TyrePressure" + corner, 2000, true);
            var temperature = VehicleNumber(manager, "TyreTemperature" + corner, 1000, true);
            var wear = Settings.TyreTelemetryEnabled ? VehicleNumber(manager, "TyreWear" + corner, 100, true) : null;
            // All-zero SDK defaults are not evidence of a measured/depleted tyre.
            if (!pressure.HasValue && !temperature.HasValue && (!wear.HasValue || wear.Value == 0)) return null;
            return new V3Tyre { Pressure = pressure, Temperature = temperature, WearPercent = wear };
        }

        private V3Vehicle CaptureVehicle(PluginManager manager, IrSdkImage directSdk)
        {
            const string prefix = "DataCorePlugin.GameData.NewData.";
            var pressureUnit = GetNullableString(manager, prefix + "TyrePressureUnit");
            if (pressureUnit != "psi" && pressureUnit != "kPa" && pressureUnit != "bar") pressureUnit = null;
            var temperatureUnit = GetNullableString(manager, prefix + "TemperatureUnit");
            if (temperatureUnit == "°C") temperatureUnit = "C";
            if (temperatureUnit == "°F") temperatureUnit = "F";
            if (temperatureUnit != "C" && temperatureUnit != "F") temperatureUnit = null;
            var gear = GetNullableString(manager, prefix + "Gear");
            int gearNumber;
            if (gear != "R" && gear != "N" && (!int.TryParse(gear, out gearNumber) || gearNumber < 0 || gearNumber > 99)) gear = null;
            return new V3Vehicle {
                SpeedKph = VehicleNumber(manager, "SpeedKmh", 600),
                ThrottlePct = VehicleNumber(manager, "Throttle", 100),
                BrakePct = VehicleNumber(manager, "Brake", 100),
                Rpm = VehicleNumber(manager, "Rpms", 30000), Gear = gear,
                Sector1Seconds = NormalizeTiming(GetNullableSeconds(manager, prefix + "Sector1LastLapTime")),
                Sector2Seconds = NormalizeTiming(GetNullableSeconds(manager, prefix + "Sector2LastLapTime")),
                Sector3Seconds = NormalizeTiming(GetNullableSeconds(manager, prefix + "Sector3LastLapTime")),
                TyreDataMode = "last_available", PressureUnit = pressureUnit, TemperatureUnit = temperatureUnit,
                FrontLeft = CaptureTyre(manager, "FrontLeft"), FrontRight = CaptureTyre(manager, "FrontRight"),
                RearLeft = CaptureTyre(manager, "RearLeft"), RearRight = CaptureTyre(manager, "RearRight"),
                // 0.7.2.0: alleen uit de directe SDK-lezer. Zonder lezer, zonder iRacing of
                // met de instelling uit blijven deze velden null en valt het blok volledig
                // weg (EmitDefaultValue=false) — de payload blijft dan byte-identiek.
                // De SDK levert rad en m/s²; de wire-contracten zijn graden en g.
                // Geen wielsnelheid: iRacing heeft geen snelheidskanaal per wiel.
                BrakeLinePressureBar = CaptureWheelValues(directSdk, IrSdkChannels.BrakeLinePressure, 1, 0, 250, 1),
                SteeringWheelAngleDeg = DirectSdkNumber(directSdk, IrSdkChannels.SteeringWheelAngle, IrSdkUnits.RadiansToDegrees, -900, 900, 1),
                LatAccelG = DirectSdkNumber(directSdk, IrSdkChannels.LatAccel, 1.0 / IrSdkUnits.StandardGravity, -10, 10, 3),
                LongAccelG = DirectSdkNumber(directSdk, IrSdkChannels.LongAccel, 1.0 / IrSdkUnits.StandardGravity, -10, 10, 3)
            };
        }

        /// <summary>
        /// Snapshot van de iRacing-shared-memory voor deze tick, of null. Eén snapshot per
        /// aanroep; de instelling staat standaard aan (ontbrekende sleutel = aan). Elke
        /// fout (map weg, sim uit, geen rechten) wordt hier afgevangen: nooit een exception
        /// in het verzendpad.
        /// </summary>
        private IrSdkImage ReadDirectSdk()
        {
            var reader = _irSdk;
            if (reader == null) return null;
            try
            {
                bool enabled;
                lock (_settingsGate) enabled = Settings == null || Settings.IrSdkDirectRead;
                if (!enabled) return null;
                return reader.Snapshot();
            }
            catch (Exception error)
            {
                SimHub.Logging.Current.Warn("3SM iRacing-SDK: lezing mislukt (niet-blokkerend): " + error.Message);
                return null;
            }
        }

        private IrSdkImage ReadRatingSdk()
        {
            lock (_settingsGate) if (Settings?.IrSdkDirectRead != true) return null;
            return _irSdk?.RatingSnapshot();
        }

        /// <summary>
        /// Eén numeriek SDK-kanaal, omgerekend naar de wire-eenheid en binnen
        /// [minimum, maximum] van die eenheid. Buiten de grens of onleesbaar = null;
        /// 0 blijft een echte meting (stilstaand wiel, geen remdruk).
        /// </summary>
        private static double? DirectSdkNumber(IrSdkImage image, string channel, double factor, double minimum, double maximum, int decimals)
        {
            if (image == null || string.IsNullOrEmpty(channel)) return null;
            var value = image.ReadNumber(channel);
            if (!value.HasValue) return null;
            var converted = value.Value * factor;
            if (double.IsNaN(converted) || double.IsInfinity(converted)) return null;
            if (converted < minimum || converted > maximum) return null;
            return RoundTyreValue(converted, decimals);
        }

        /// <summary>Vier hoeken uit vier kanalen; null als geen enkele hoek een meting had.</summary>
        private static V3WheelValues CaptureWheelValues(IrSdkImage image, string[] channels, double factor, double minimum, double maximum, int decimals)
        {
            if (image == null || channels == null || channels.Length < 4) return null;
            var values = new V3WheelValues
            {
                FrontLeft = DirectSdkNumber(image, channels[0], factor, minimum, maximum, decimals),
                FrontRight = DirectSdkNumber(image, channels[1], factor, minimum, maximum, decimals),
                RearLeft = DirectSdkNumber(image, channels[2], factor, minimum, maximum, decimals),
                RearRight = DirectSdkNumber(image, channels[3], factor, minimum, maximum, decimals),
            };
            if (!values.FrontLeft.HasValue && !values.FrontRight.HasValue && !values.RearLeft.HasValue && !values.RearRight.HasValue) return null;
            return values;
        }

        private const double MinAmbientTempC = -40.0;
        private const double MaxAmbientTempC = 100.0;

        /// <summary>
        /// Bouwt het optionele bandenblok. Geeft null terug als er niets te melden is: een
        /// leeg blok is duurder dan geen blok (EmitDefaultValue=false doet de rest).
        /// </summary>
        private V3Tyres CaptureTyres(RawChannelReader channels, double? sessionTimeSeconds, int? lap)
        {
            // TrackTempCrew is de bron; TrackTemp is de gedeprecieerde naam met dezelfde waarde.
            var trackTemp = RoundTyreValue(channels.ReadNumber("TrackTempCrew", MinAmbientTempC, MaxAmbientTempC), 1);
            if (!trackTemp.HasValue) trackTemp = RoundTyreValue(channels.ReadNumber("TrackTemp", MinAmbientTempC, MaxAmbientTempC), 1);
            var airTemp = RoundTyreValue(channels.ReadNumber("AirTemp", MinAmbientTempC, MaxAmbientTempC), 1);
            var rubberState = ReadRubberState(channels);
            V3TyreEnvironment environment = null;
            if (trackTemp.HasValue || airTemp.HasValue || rubberState != null)
                environment = new V3TyreEnvironment { TrackTempC = trackTemp, AirTempC = airTemp, RubberState = rubberState };

            return _tyreTracker.Capture(channels, sessionTimeSeconds, lap, environment);
        }

        /// <summary>
        /// Rubber state komt uit de sessie-YAML, niet uit de telemetrie: property-pad met
        /// SessionNum als index, dan reflectie op dezelfde lijst.
        /// </summary>
        private static string ReadRubberState(RawChannelReader channels)
        {
            var sessionIndex = channels.ReadInt("SessionNum", 0, 1000);
            if (!sessionIndex.HasValue) sessionIndex = 0;
            // Route A gebeurt in de lezer zelf niet voor dit pad (het is geen kanaal), dus
            // hier bewust via ReadSessionText (route B) en dat is de bewezen route voor YAML.
            return NormalizeRubberState(channels.ReadSessionText(sessionIndex.Value, "SessionTrackRubberState"));
        }

        /// <summary>
        /// De validator accepteert 1–24 tekens uit [A-Za-z ] en geen vaste lijst: een
        /// verkeerde enum zou het hele frame laten vallen. We toetsen dus de vorm.
        /// </summary>
        private static string NormalizeRubberState(string value)
        {
            if (string.IsNullOrWhiteSpace(value)) return null;
            var text = value.Trim();
            if (text.Length < 1 || text.Length > 24) return null;
            foreach (var character in text)
            {
                var letter = (character >= 'A' && character <= 'Z') || (character >= 'a' && character <= 'z');
                if (!letter && character != ' ') return null;
            }
            return text;
        }


        /// <summary>
        /// Afronden op decimalen, maar via decimal: Math.Round(double, 2) levert doubles die
        /// de serializer als 95.80999999999999 uitschrijft (17 significante cijfers), en dat
        /// kost 130 B per frame plus onvoorspelbare delta's. Via decimal is de waarde exact
        /// 95.81 en blijft de payload klein en stabiel.
        /// </summary>
        private static double? RoundTyreValue(double? value, int decimals)
        {
            return TyreSnapshotTracker.RoundTyreValue(value, decimals);
        }

        /// <summary>
        /// Het optionele herkomstblok van het V3-frame. SimHub zelf (de assembly waar
        /// PluginManager in zit) en deze plug-in zijn twee losse producten met eigen
        /// versienummers; ze door elkaar halen is precies de fout die de server tot
        /// 2026-10-31 maakte. AssemblyInformationalVersion is de versie die we
        /// publiceren; heeft een klassieke AssemblyInfo dat attribuut niet, dan valt
        /// het terug op de assemblyversie in plaats van leeg te blijven.
        /// </summary>
        private static V3Source BuildV3Source()
        {
            var source = new V3Source
            {
                SimHubVersion = VersionText(typeof(PluginManager).Assembly, 60),
                ConnectorVersion = VersionText(typeof(EnduranceConnectorPlugin).Assembly, 60),
            };
            return source.HasValues ? source : null;
        }

        /// <summary>
        /// Versie als tekst binnen de grens die de kolom eist (1-60 tekens). Een
        /// "+&lt;commit&gt;"-achtervoegsel hoort niet in een versiekolom; te lang of leeg
        /// wordt null, want "onbekend" mag nooit een verzonnen versie worden.
        /// </summary>
        private static string VersionText(Assembly assembly, int maxLength)
        {
            if (assembly == null) return null;
            string text = null;
            var informational = Attribute.GetCustomAttribute(assembly, typeof(AssemblyInformationalVersionAttribute)) as AssemblyInformationalVersionAttribute;
            if (informational != null) text = informational.InformationalVersion;
            if (string.IsNullOrWhiteSpace(text))
            {
                var version = assembly.GetName().Version;
                text = version == null ? null : version.ToString();
            }
            if (string.IsNullOrWhiteSpace(text)) return null;
            var build = text.IndexOf('+');
            if (build > 0) text = text.Substring(0, build);
            text = text.Trim();
            return text.Length == 0 || text.Length > maxLength ? null : text;
        }

        // Log only counts, never names, IDs, tokens or rating values. A startup line
        // proves wiring; this separate line proves the actual V3 capture was executed.
        private void LogDriverRatingSnapshot(V3Opponent[] opponents)
        {
            if (opponents == null) return;
            var summary = "opponents=" + opponents.Length
                + "; irating=" + opponents.Count(o => o.IRating.HasValue)
                + "; safetyRating=" + opponents.Count(o => o.SafetyRating.HasValue && o.LicenseClass != null);
            var now = DateTime.UtcNow;
            if (summary == _lastRatingLogSummary || (now - _lastRatingLogUtc).TotalSeconds < 30) return;
            try
            {
                SimHub.Logging.Current.Info("3SM ratings: V3-snapshot uitgevoerd; " + summary);
                _lastRatingLogSummary = summary;
                _lastRatingLogUtc = now;
            }
            catch { /* logging must never interrupt telemetry */ }
        }

        /// <summary>Build a bounded, null-tolerant opponent snapshot from SimHub Opponents.</summary>
        internal static V3Opponent[] BuildOpponentSnapshot(GameReaderCommon.StatusDataBase snapshot, RawChannelReader channels = null)
        {
            if (snapshot?.Opponents == null) return null;
            // Dezelfde lezer als de rest van de capture: daarmee blijven het objectpad
            // én het SessionData-propertypad (YAML) beschikbaar. Een eigen lezer zonder
            // property-callback zou YAML stil als "geen DriverInfo" zien.
            var ratings = (channels ?? new RawChannelReader(snapshot, null)).ReadDriverRatings();
            var result = new List<V3Opponent>(MaxOpponentsPerSnapshot);
            foreach (var opponent in snapshot.Opponents)
            {
                if (opponent == null) continue;
                if (string.IsNullOrWhiteSpace(opponent.Id)) continue; // stable identity key required
                if (!opponent.IsConnected && !opponent.IsPlayer) continue; // skip stale/disconnected non-players
                RawChannelReader.DriverRating rating;
                ratings.TryGetValue(opponent.CarNumber ?? "", out rating);
                if (rating != null && !rating.Matches(opponent.Name)) rating = null;
                var item = new V3Opponent
                {
                    Id = opponent.Id,
                    CarNumber = opponent.CarNumber,
                    DriverName = opponent.Name,
                    // Alleen via de veilige CarNumber+UserName-match; nooit de auto van
                    // de speler, de klasse of de CarPath als modelnaam gebruiken.
                    CarName = OpponentCarName.Resolve(ratings, opponent.CarNumber, opponent.Name),
                    IRating = rating == null ? null : rating.IRating,
                    SafetyRating = rating == null ? null : rating.SafetyRating,
                    LicenseClass = rating == null ? null : rating.LicenseClass,
                    TeamName = opponent.TeamName,
                    CarClass = opponent.CarClass,
                    CarClassId = opponent.CarClassID,
                    Position = opponent.Position > 0 ? (int?)opponent.Position : null,
                    ClassPosition = opponent.PositionInClass > 0 ? (int?)opponent.PositionInClass : null,
                    Lap = opponent.CurrentLap.HasValue && opponent.CurrentLap.Value > 0 ? (int?)opponent.CurrentLap.Value : null,
                    LapDistancePct = Clamp01(NullableSeconds(opponent.TrackPositionPercent)),
                    // Het gat naar de speler is negatief zodra die auto voor ons zit.
                    // Niet naar nul knijpen: dan verdwijnt precies de helft van het veld.
                    GapToPlayerSeconds = SignedSeconds(opponent.GaptoPlayer),
                    // 0.7.1: het gat naar de leider stond in het contract maar bleef null.
                    // Sinds 2026-10-31 is het contract signed (-86400..86400, geen sentinel):
                    // een auto die een ronde voorligt levert een negatief getal, en de oude
                    // ClampNonNegative maakte dat null. De server accepteert het teken nu.
                    GapToLeaderSeconds = SignedSeconds(opponent.GaptoLeader),
                    LastLapSeconds = PositiveSeconds(opponent.LastLapTime),
                    BestLapSeconds = PositiveSeconds(opponent.BestLapTime),
                    InPit = opponent.IsCarInPitLane || opponent.IsCarInPit,
                    SpeedKph = PositiveNullable(opponent.Speed),
                    Connected = opponent.IsConnected,
                    IsPlayer = opponent.IsPlayer,
                };
                result.Add(item);
                if (result.Count >= MaxOpponentsPerSnapshot) break;
            }
            // Stable order by overall position (player first when tied), compact deterministic payload.
            return result
                .OrderBy(o => o.IsPlayer ? 0 : (o.Position ?? int.MaxValue))
                .ThenBy(o => o.Id, StringComparer.Ordinal)
                .Take(MaxOpponentsPerSnapshot)
                .ToArray();
        }

        // Reflection keeps missing/obsolete getters field-local; no requirement on a newer SDK DLL.
        private static double? PaceNumber(object source, string name, double min, double max)
        {
            try { var value=source.GetType().GetProperty(name)?.GetValue(source,null); return value==null?null:PaceCaptureBuffer.Number(Convert.ToDouble(value,System.Globalization.CultureInfo.InvariantCulture),min,max); }
            catch { return null; }
        }
        private static bool? PaceBool(object source,string name)
        { try { var value=source.GetType().GetProperty(name)?.GetValue(source,null); return value is bool?(bool?)value:null; } catch { return null; } }
        private static double?[] PaceSectors(object source,string prefix,int count)
        {
            if(count<1 || count>16) return null;
            var values=new double?[count];
            for(int i=1;i<=count;i++)
            {
                // Newer SimHub versions expose arbitrary sectors through SectorTimes.
                // Old getters only cover three; never project those onto a six-sector layout.
                try
                {
                    string member=prefix=="LastLapSector" ? "LastLapSectorTimes" : prefix=="BestLapSector" ? "BestLapSectorTimes" : "BestSectorSplits";
                    var times=source.GetType().GetProperty(member)?.GetValue(source,null);
                    var value=times?.GetType().GetMethod("GetSectorSplit",new[]{typeof(int)})?.Invoke(times,new object[]{i});
                    if(value is TimeSpan) values[i-1]=PaceCaptureBuffer.Number(((TimeSpan)value).TotalSeconds,0.001,86400);
                }
                catch { /* Field-local nullable fallback. */ }
                if(!values[i-1].HasValue && count==3) values[i-1]=PaceNumber(source,prefix+i,0.001,86400);
            }
            return values.All(v=>v==null)?null:values;
        }
        private void ObservePace(PluginManager manager,GameData data,bool active)
        {
            if(!active || data.NewData==null) { _paceCapture.Reset(); _lapAttribution.Reset(); _pendingLapTimes.Clear(); _paceSources.Reset(); _paceSampleAt=-1; _paceMetadataAt=-1; return; }
            try
            {
                var snapshot=data.NewData;
                var channels=new RawChannelReader(snapshot,property=>GetRaw(manager,property));
                var sdk=ReadDirectSdk();
                var sdkClock=sdk?.ReadNumber("SessionTime");
                var simHubClock=_sessionTime.Read(snapshot);
                // De SDK-klok en de SimHub-klok horen dezelfde sessie te beschrijven.
                // Wijkt de SDK-klok af (stilgevallen of oude image), dan is hij geen
                // bruikbare tijdbasis; de SimHub-klok is dat wel.
                var sdkClockUsable=sdkClock.HasValue && (!simHubClock.HasValue || Math.Abs(sdkClock.Value-simHubClock.Value)<=2.0);
                var clock=sdkClockUsable?sdkClock:simHubClock;
                var tick=sdkClockUsable?(long?)sdk.TickCount:null;
                // Tick-terugloop is een nieuwe epoch. Dit moet vóór het opbouwen van de
                // waarnemingen: een reset achteraf haalt eerder afgeleid bewijs niet terug.
                if(tick.HasValue && _paceLastTick.HasValue && tick<_paceLastTick) { _paceCapture.Reset(); _lapAttribution.Reset(); _pendingLapTimes.Clear(); _paceSources.Reset(); _paceMetadataKey=null; _paceMetadataAt=-1; }
                _paceLastTick=tick;
                // Een andere tijdbasis of een teruglopende klok is een nieuwe epoch.
                // De buffer herkent dat zelf, maar de bronkeuze moet mee: anders kan
                // een oude waarneming als rondebewijs voor de nieuwe epoch dienen.
                var clockSource=sdkClockUsable?"sdk":"simhub";
                if(_paceClockSource!=null && _paceClockSource!=clockSource) { _paceCapture.Reset(); _lapAttribution.Reset(); _pendingLapTimes.Clear(); _paceSources.Reset(); _paceSampleAt=-1; _paceMetadataAt=-1; _paceMetadataKey=null; }
                if(clock.HasValue && _paceLastClock>=0 && clock<_paceLastClock) { _paceCapture.Reset(); _lapAttribution.Reset(); _pendingLapTimes.Clear(); _paceSources.Reset(); _paceMetadataAt=-1; _paceMetadataKey=null; }
                _paceClockSource=clockSource;
                if(clock.HasValue) _paceLastClock=clock.Value;
                if(clock.HasValue && _paceSampleAt>=0 && clock>=_paceSampleAt && clock-_paceSampleAt<0.049999) return;
                _paceSampleAt=clock??-1;
                var observedSession=BuildObservedSessionId(channels);
                var metadataKey=observedSession+":"+channels.ReadTrackConfiguration();
                if(metadataKey!=_paceMetadataKey || !clock.HasValue || clock<_paceMetadataAt || clock-_paceMetadataAt>=1)
                {
                    if(metadataKey!=_paceMetadataKey) { _paceCapture.Reset(); _lapAttribution.Reset(); _pendingLapTimes.Clear(); _paceSources.Reset(); }
                    _paceSectorStarts=channels.ReadSectorStarts();
                    _paceCarIndices=channels.ReadCarIndices();
                    _paceMetadataKey=metadataKey; _paceMetadataAt=clock??-1;
                }
                var sectorCount=_paceSectorStarts?.Length??0;
                // One source image for positions, lap counters, reported times and clock.

                var own= snapshot.Opponents?.FirstOrDefault(o=>o!=null && o.IsPlayer);
                var ownSpeed=VehicleNumber(manager, "SpeedKmh",600);
                var playerSpeed=own==null?null:PaceNumber(own,"Speed",0,600);
                // This ride proved the same magnitude, not a universal unit conversion.
                // Per-update corroboration rejects incompatible/stale speed sources; zero remains real.
                var speedUnitOk=ownSpeed.HasValue && playerSpeed.HasValue && ownSpeed>30
                    && Math.Abs(ownSpeed.Value-playerSpeed.Value)<=Math.Max(5,ownSpeed.Value*0.05);
                var rows=new List<PaceObservation>();
                if(snapshot.Opponents!=null) foreach(var o in snapshot.Opponents.Where(o=>o!=null)
                    .OrderBy(o=>o.IsPlayer?0:o.Position==1?1:2).ThenBy(o=>o.Id,StringComparer.Ordinal).Take(40))
                {
                    int carIndex;
                    var hasIndex=sdkClockUsable && !string.IsNullOrEmpty(o.CarNumber) && _paceCarIndices.TryGetValue(o.CarNumber,out carIndex);
                    // No name-based or array-position identity guesses.
                    carIndex=hasIndex ? _paceCarIndices[o.CarNumber] : -1;
                    var directDistance=hasIndex ? sdk.ReadNumber("CarIdxLapDistPct",carIndex) : null;
                    // iRacing levert -1 als "nog geen tijd". Zo'n waarde mag een geldige
                    // terugval nooit verdringen, dus valideren vóór de bronkeuze.
                    var directLap=hasIndex ? NonNegative(sdk.ReadNumber("CarIdxLap",carIndex)) : null;
                    var directLast=hasIndex ? PaceSourceSelector.ValidLapSeconds(sdk.ReadNumber("CarIdxLastLapTime",carIndex)) : null;
                    var reportedLap=hasIndex ? NonNegative(sdk.ReadNumber("CarIdxLapCompleted",carIndex)) : null;
                    var directBest=hasIndex ? PaceSourceSelector.ValidLapSeconds(sdk.ReadNumber("CarIdxBestLapTime",carIndex)) : null;
                    // Eén bronkeuze per auto. Een gevonden index bewijst niet dat de
                    // directe rondetijd bruikbaar is; PaceSourceSelector eist bij een
                    // terugval op SimHub een aangetoonde ronde-overgang, anders blijft
                    // de tijd leeg in plaats van bij de verkeerde ronde te horen.
                    var chosen=_paceSources.Choose(o.Id,directLast,directBest,reportedLap,directLap,PositiveSeconds(o.LastLapTime),PositiveSeconds(o.BestLapTime),o.CurrentLap);
                    if(o.IsPlayer)
                    {
                        // De speler heeft een doorlopende eigen bron: CompletedLaps en
                        // LastLapTime lopen ook als het opponent-object leeg is (gemeten
                        // 2026-11-05: opponent.lap null terwijl timing.completedLaps 23 en
                        // timing.lastLap 120,494 waren). De selectie hierboven eist dat tijd
                        // en tellerstap in dezelfde waarneming verschijnen; de
                        // toeschrijvingsengine verwacht de tijd juist één waarneming later
                        // (gemeten mediaan 0,52 s). Voor de speler laten we het paren dus
                        // aan de engine; hier alleen valideren en de bron benoemen.
                        chosen=PaceSourceSelector.ChooseForPlayer(
                            directLast,directBest,reportedLap,
                            GetNullableSeconds(manager,Settings.LastLapTimeProperty),
                            GetNullableSeconds(manager,Settings.BestLapTimeProperty),
                            PositiveSeconds(o.LastLapTime),PositiveSeconds(o.BestLapTime),
                            GetNullableInt(manager,Settings.CompletedLapsProperty));
                    }
                    rows.Add(new PaceObservation {Id=o.Id,ReportedLap=chosen.ReportedLap,LapSource=chosen.LastLapSource,Lap=chosen.Lap.HasValue?(int?)chosen.Lap.Value:o.CurrentLap.HasValue?(int?)o.CurrentLap.Value:null,
                        Distance=directDistance??PaceNumber(o,"TrackPositionPercent",0,1),
                        SpeedKph=o.IsPlayer?ownSpeed:speedUnitOk?PaceNumber(o,"Speed",0,600):null,
                        LastLapSeconds=chosen.LastLapSeconds,BestLapSeconds=chosen.BestLapSeconds,
                        IsPlayer=o.IsPlayer,Position=o.Position,Connected=o.IsConnected || o.IsPlayer,InPit=o.IsCarInPitLane || o.IsCarInPit,
                        Metric=new PaceMetric {LastLapSectorSeconds=PaceSectors(o,"LastLapSector",sectorCount),BestLapSectorSeconds=PaceSectors(o,"BestLapSector",sectorCount),BestSectorSeconds=PaceSectors(o,"BestSector",sectorCount),
                            BestLapDeltaToFieldBestSeconds=PaceNumber(o,"DeltaToBest",0,86400),BestLapDeltaToPlayerSeconds=PaceNumber(o,"DeltaToPlayer",-86400,86400),
                            LapValid=PaceBool(o,"LapValid"),LapHighPrecision=PaceNumber(o,"CurrentLapHighPrecision",0,100001),TrackPositionPercentRaw=PaceNumber(o,"TrackPositionPercentRaw",-100001,100001)}});
                }
                // De gekozen teller kan de directe SDK-teller zijn; een terugloop daarvan
                // moet de bronkeuze net zo goed wissen als een SimHub-terugloop. De reset
                // gebeurt vóór Observe, zodat er geen waarneming met oud bewijs doorgaat.
                var playerRow=rows.FirstOrDefault(r=>r.IsPlayer);
                if(playerRow!=null && playerRow.Lap.HasValue && _paceLastPlayerLap.HasValue && playerRow.Lap.Value<_paceLastPlayerLap.Value)
                { _paceCapture.Reset(); _lapAttribution.Reset(); _pendingLapTimes.Clear(); _paceSources.Reset(); _paceMetadataKey=null; _paceMetadataAt=-1; _paceLastPlayerLap=playerRow.Lap; return; }
                if(playerRow!=null && playerRow.Lap.HasValue) _paceLastPlayerLap=playerRow.Lap;
                _paceCapture.Observe(observedSession,clock,tick,rows,_paceSectorStarts);
                // Bewezen paren: de engine koppelt een tijd aan de ronde die op dat moment
                // wacht. De sleutel is de transportsessie plus de gemeten sessie, zodat een
                // sessiewissel nooit een oude wachtrij laat doorlopen.
                var lapSessionKey = _sessionId + ":" + observedSession;
                // Een nieuwe transportsessie of een nieuwe gemeten sessie: de wachtrij van de
                // vorige sessie mag niet in dit frame terechtkomen.
                if (!string.Equals(_lapSessionKey, lapSessionKey, StringComparison.Ordinal))
                {
                    _lapSessionKey = lapSessionKey;
                    _lapAttribution.Reset();
                    _pendingLapTimes.Clear();
                }
                foreach (var row in rows)
                {
                    if (string.IsNullOrEmpty(row.Id) || !row.Lap.HasValue || !clock.HasValue) continue;
                    // row.Lap is de ronde die nu loopt; de engine werkt met afgeronde rondes.
                    var completed = row.Lap.Value - 1;
                    if (completed < 0) continue;
                    foreach (var verified in _lapAttribution.Observe(lapSessionKey, row.Id, completed, row.LastLapSeconds, clock.Value, row.LapSource))
                        _pendingLapTimes.Add(new LapTimeDto { CarId = verified.CarId, SessionKey = verified.SessionKey, Lap = verified.Lap, Seconds = verified.Seconds, Source = verified.Source });
                }
                if (_pendingLapTimes.Count > 64) _pendingLapTimes.RemoveRange(0, _pendingLapTimes.Count - 64);
            }
            catch(Exception error) { _paceCapture.Reset(); _lapAttribution.Reset(); _pendingLapTimes.Clear(); _paceSources.Reset(); SimHub.Logging.Current.Warn("3SM pace: capture onderbroken: "+error.GetType().Name); }
        }

        private static double? Clamp01(double? value) { return value.HasValue && !double.IsNaN(value.Value) && !double.IsInfinity(value.Value) ? (double?)Math.Max(0, Math.Min(1, value.Value)) : null; }
        private static double? SignedSeconds(double? value) { return value.HasValue && !double.IsNaN(value.Value) && !double.IsInfinity(value.Value) ? value : null; }

        private static double? PositiveSeconds(TimeSpan value) { return value > TimeSpan.Zero ? (double?)value.TotalSeconds : null; }
        private static double? PositiveNullable(double? value) { return value.HasValue && !double.IsNaN(value.Value) && !double.IsInfinity(value.Value) && value.Value > 0 ? (double?)value.Value : null; }
        private static double? NullableSeconds(double? value) { return value.HasValue && !double.IsNaN(value.Value) && !double.IsInfinity(value.Value) ? (double?)value.Value : null; }

        private async Task SendAsync(TelemetryEnvelope envelope, Uri endpoint, string token, CancellationToken cancellationToken)
        {
            var attemptUtc = DateTime.UtcNow;
            var ingestResultRecorded = false;
            DiagnosticsClient diagnosticsAtAttempt;
            lock (_diagnosticsGate) diagnosticsAtAttempt = _diagnostics;
            if (diagnosticsAtAttempt != null) diagnosticsAtAttempt.RecordIngestAttempt(attemptUtc);
            try
            {
                var body = Serialize(envelope, typeof(TelemetryEnvelope));
                using (var request = new HttpRequestMessage(HttpMethod.Post, endpoint))
                {
                    request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
                    request.Content = new StringContent(body, Encoding.UTF8, "application/json");
                    using (var response = await _http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cancellationToken).ConfigureAwait(false))
                    {
                        if (diagnosticsAtAttempt != null) diagnosticsAtAttempt.RecordIngestResult(attemptUtc, (int)response.StatusCode, response.IsSuccessStatusCode);
                        ingestResultRecorded = true;
                        if (!response.IsSuccessStatusCode) throw new HttpRequestException("relay HTTP " + (int)response.StatusCode);
                    }
                }
                SetLastTelemetrySummary(envelope);
                if (Volatile.Read(ref _ending) == 0) Status = "Live · sequence " + envelope.Sequence;
            }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
            {
                // Normale plugin-shutdown; End bepaalt de eindstatus.
            }
            catch (Exception error)
            {
                if (!ingestResultRecorded && diagnosticsAtAttempt != null) diagnosticsAtAttempt.RecordIngestResult(attemptUtc, 0, false);
                if (Volatile.Read(ref _ending) == 0) Status = "Relayfout · " + error.Message;
            }
            finally
            {
                Volatile.Write(ref _sendBusy, 0);
            }
        }

        /// <summary>Een teller is alleen bruikbaar als hij bestaat en niet negatief is.</summary>
        private static double? NonNegative(double? value)
        {
            if(!value.HasValue) return null;
            var number=value.Value;
            if(double.IsNaN(number)||double.IsInfinity(number)||number<0) return null;
            return number;
        }

        private void ResetUpdateWarning()
        {
            _rejections.ResetPairing();
            NotifyUpdateWarning();
        }

        private void NotifyUpdateWarning()
        {
            // UI listeners must not interrupt ACK processing or pairing commits.
            try
            {
                OnPropertyChanged("UpdateRequired");
                OnPropertyChanged("UpdateStatus");
                OnPropertyChanged("Status");
            }
            catch (Exception) { }
        }

        private ObservationProducerIdentity RatingAuthority(ObservationProducerIdentity identity)
        {
            return Volatile.Read(ref _ending) == 0 && Volatile.Read(ref _pairingBusy) == 0
                && Settings != null && Settings.UseCentralRelay && identity != null
                && _observationHost != null && identity == _observationHost.Snapshot()
                && identity.HasAuthorization && identity.Token == _deviceToken
                && !Settings.ObservationPairingGenerationPoisoned
                && ObservationBindingFence.SameBinding(Settings.ObservationBinding(), identity.Binding) ? identity : null;
        }

        private string FinalizeV3(string body, PaceCaptureFrame pace, TelemetryEnvelopeV3 envelope, ObservationProducerIdentity identity)
        {
            var normal = PitwallWire.AppendWithinBudget(PaceCaptureBuffer.AppendWithinBudget(body, pace),
                envelope.StopEvidence, MaxPayloadBytes);
            return envelope.RatingOffer == null ? normal : _selfRating.Append(normal, envelope.RatingOffer,
                RatingAuthority(identity), _sessionId, _sendClock.ElapsedMilliseconds);
        }

        private async Task SendV3Async(TelemetryEnvelopeV3 envelope, Uri endpoint, string token,
            ObservationProducerIdentity identity, CancellationToken cancellationToken)
        {
            try
            {
                if (_observationHost == null)
                {
                    await SendLegacyV3Async(envelope, endpoint, token, identity, cancellationToken).ConfigureAwait(false);
                    return;
                }
                var pace = envelope.PaceCapture;
                var attemptUtc = DateTime.UtcNow;
                var result = await _observationHost.SendAsync(() =>
                {
                    envelope.PaceCapture = null;
                    try { return SerializePermittedTelemetry(envelope, identity); }
                    finally { envelope.PaceCapture = pace; }
                }, endpoint, identity, attemptUtc,
                    body => FinalizeV3(body, pace, envelope, identity),
                    () => SendLegacyV3Async(envelope, endpoint, token, identity, cancellationToken), cancellationToken,
                    () => WearEvidenceValid(envelope, identity)).ConfigureAwait(false);
                if (result != null)
                {
                    if (envelope.RatingOffer != null && !cancellationToken.IsCancellationRequested)
                        _selfRating.Complete(envelope.RatingOffer, RatingAuthority(identity), _sessionId,
                            result.RatingAck, _sendClock.ElapsedMilliseconds);
                    var wasRequired = UpdateRequired;
                    _rejections.Record(envelope.TransportSessionId, result.HttpStatus, _sendClock.ElapsedMilliseconds, result.UpdateRequired);
                    if (wasRequired != UpdateRequired) NotifyUpdateWarning();
                    DiagnosticsClient diagnostics;
                    lock (_diagnosticsGate) diagnostics = _diagnostics;
                    if (diagnostics != null)
                    {
                        diagnostics.RecordIngestAttempt(attemptUtc);
                        diagnostics.RecordIngestResult(attemptUtc, result.HttpStatus,
                            result.HttpStatus >= 200 && result.HttpStatus < 300);
                    }
                    if (Volatile.Read(ref _ending) == 0) Status = "V3 " + envelope.TransportSessionId.Substring(0, Math.Min(8, envelope.TransportSessionId.Length)) + " · seq " + envelope.Sequence;
                }
            }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested) { }
            catch (Exception error)
            {
                if (Volatile.Read(ref _ending) == 0) Status = "Relayfout · " + error.Message;
            }
            finally { Volatile.Write(ref _sendBusy, 0); }
        }

        // Feature-off branch retained: core trim -> legacy measurements -> pace ->
        // one POST -> original parser/ACK/backoff. MeasurementSender.SendAsync remains a test route.
        private async Task SendLegacyV3Async(TelemetryEnvelopeV3 envelope, Uri endpoint, string token,
            ObservationProducerIdentity identity, CancellationToken cancellationToken)
        {
            var attemptUtc = DateTime.UtcNow;
            var ingestResultRecorded = false;
            var readinessRequest = BeginObservationReadiness(identity);
            var visitRequest = BeginVisitRequest(identity?.Binding);
            var readinessHttpStatus = 0;
            DiagnosticsClient diagnosticsAtAttempt;
            lock (_diagnosticsGate) diagnosticsAtAttempt = _diagnostics;
            if (diagnosticsAtAttempt != null) diagnosticsAtAttempt.RecordIngestAttempt(attemptUtc);
            MeasurementBatchPlan measurementPlan = null;
            try
            {
                string responseBody = null;
                using (var request = new HttpRequestMessage(HttpMethod.Post, endpoint))
                {
                    request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
                    var pace = envelope.PaceCapture;
                    envelope.PaceCapture = null; // core and outbox have priority
                    var pending = MeasurementSender.LaunchLegacyV3(_http, request, _wearLaunch, _measurementSender,
                        () => SerializePermittedTelemetry(envelope, identity),
                        body => FinalizeV3(body, pace, envelope, identity),
                        MaxPayloadBytes, attemptUtc, cancellationToken, out measurementPlan,
                        () => WearEvidenceValid(envelope, identity));
                    using (var response = await pending.ConfigureAwait(false))
                    {
                        var required = await HttpObservationSendTransport.RequiresUpdateAsync(response, cancellationToken).ConfigureAwait(false);
                        var wasRequired = UpdateRequired;
                        _rejections.Record(envelope.TransportSessionId, (int)response.StatusCode, _sendClock.ElapsedMilliseconds, required);
                        if (wasRequired != UpdateRequired) NotifyUpdateWarning();
                        if (diagnosticsAtAttempt != null) diagnosticsAtAttempt.RecordIngestResult(attemptUtc, (int)response.StatusCode, response.IsSuccessStatusCode);
                        ingestResultRecorded = true;
                        if (!response.IsSuccessStatusCode) throw new HttpRequestException("relay HTTP " + (int)response.StatusCode);
                        // Alleen een echt gelezen antwoord kan een bevestiging per rij bevatten.
                        responseBody = await response.Content.ReadAsStringAsync().ConfigureAwait(false);
                        readinessHttpStatus = (int)response.StatusCode;
                        if (envelope.RatingOffer != null && !cancellationToken.IsCancellationRequested)
                            _selfRating.Complete(envelope.RatingOffer, RatingAuthority(identity), _sessionId,
                                SelfRatingSync.ReadAck(readinessHttpStatus, responseBody), _sendClock.ElapsedMilliseconds);
                        ObserveVisitResponse(visitRequest, cancellationToken.IsCancellationRequested ? 0 : readinessHttpStatus, responseBody);
                        ObserveObservationReadiness(readinessRequest, (int)response.StatusCode, responseBody);
                    }
                }
                if (Volatile.Read(ref _ending) == 0) Status = "V3 " + envelope.TransportSessionId.Substring(0, Math.Min(8, envelope.TransportSessionId.Length)) + " · seq " + envelope.Sequence;
                lock (_settingsGate)
                    if (MeasurementAuthorityCurrent(identity)) AcknowledgeMeasurements(measurementPlan, responseBody);
                if (_observationHost != null)
                {
                    try
                    {
                        await _observationHost.ObserveIngestAsync(identity, readinessRequest, readinessHttpStatus, responseBody,
                            CommitProspectiveObservation, cancellationToken).ConfigureAwait(false);
                    }
                    catch (Exception error)
                    {
                        SimHub.Logging.Current.Warn("3SM observation upgrade: " + error.GetType().Name);
                    }
                }
            }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
            {
            }
            catch (Exception error)
            {
                if (!ingestResultRecorded && diagnosticsAtAttempt != null) diagnosticsAtAttempt.RecordIngestResult(attemptUtc, 0, false);
                FailObservationReadiness(readinessRequest, ObservationReadinessReasons.TransportFailure);
                lock (_settingsGate)
                    if (MeasurementAuthorityCurrent(identity)) MarkMeasurementAttempt(measurementPlan);
                if (Volatile.Read(ref _ending) == 0) Status = "Relayfout · " + error.Message;
            }
            finally { if (readinessHttpStatus == 0) ObserveVisitResponse(visitRequest, 0, null); }
            // SendV3Async owns the single-flight slot, including the legacy callback.
        }

        // Called under the same gate as pairing changes, through ACK or retry commit.
        private bool MeasurementAuthorityCurrent(ObservationProducerIdentity identity)
        {
            return identity != null && identity.HasAuthorization && identity.Binding.IsComplete
                && string.Equals(identity.Token, _deviceToken, StringComparison.Ordinal)
                && ObservationBindingFence.SameBinding(identity.Binding, Settings.ObservationBinding());
        }

        // S2E1: narrow response observer for the feature-off legacy 202. Memory-only;
        // it never changes ACK, status, replay, retries, leases, disposal, RowJson or
        // normal telemetry, and no exception may escape an already accepted response.
        private ObservationReadinessRequest BeginObservationReadiness(ObservationProducerIdentity identity)
        {
            var cache = _observationReadiness;
            if (cache == null) return null;
            try { return cache.BeginRequest(identity); }
            catch (Exception) { return null; }
        }

        private ObservationProducerIdentity CommitProspectiveObservation(ObservationProducerIdentity expected)
        {
            lock (_settingsGate)
            {
                if (Volatile.Read(ref _ending) != 0 || expected == null
                    || !string.Equals(_deviceToken, expected.Token, StringComparison.Ordinal)
                    || !string.Equals(Settings.DeviceId, expected.Binding.CaptureDeviceId, StringComparison.Ordinal)
                    || !string.Equals(Settings.BoundOwnerUserId, expected.Binding.CaptureOwnerUserId, StringComparison.Ordinal)) return null;
                var path = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData),
                    "3SM Endurance Connector", "observation-ledger-v1.json");
                var pristine = ConnectorSettings.PristineObservationLedger(path);
                if (pristine && !Settings.ObservationPairingGeneration.HasValue && !PrepareFreshVisitGeneration()) return null;
                Settings.CommitProspectiveObservation(() => this.SaveCommonSettings("ConnectorSettings", Settings), pristine);
                _measurementOutbox.ResetStatusBinding(MeasurementOutbox.BindingKey(Settings.ObservationBinding()), samePairing: true);
                return new ObservationProducerIdentity(_deviceToken, Settings.ObservationBinding());
            }
        }

        private void ObserveObservationReadiness(ObservationReadinessRequest request,
            int httpStatus, string responseBody)
        {
            try
            {
                var cache = _observationReadiness;
                if (cache != null) cache.Publish(request, httpStatus, responseBody);
            }
            catch (Exception error)
            {
                SimHub.Logging.Current.Warn("3SM readiness: antwoord niet verwerkt: " + error.GetType().Name);
            }
        }

        private void FailObservationReadiness(ObservationReadinessRequest request, string reasonCode)
        {
            try
            {
                var cache = _observationReadiness;
                if (cache != null) cache.Fail(request, reasonCode);
            }
            catch (Exception error)
            {
                SimHub.Logging.Current.Warn("3SM readiness: mislukking niet verwerkt: " + error.GetType().Name);
            }
        }

        /// <summary>
        /// Verwerkt het ACK per rij. Alleen een geslaagde response MÉT gelezen body komt hier;
        /// nooit opruimen op de statuscode alleen — een 202 is geen leveringsbewijs. Een fout
        /// in de boekhouding mag een geslaagde POST niet als mislukt laten gelden.
        /// </summary>
        private void AcknowledgeMeasurements(MeasurementBatchPlan plan, string responseBody)
        {
            if (plan == null || !plan.HasMeasurements || _measurementOutbox == null) return;
            try
            {
                var now = DateTime.UtcNow;
                var ack = MeasurementAckParser.Parse(responseBody, plan.Batch);
                var outcome = _measurementOutbox.ApplyAck(ack, now);
                // Zelfde regel als MeasurementSender.SendAsync: wat niet per rij bevestigd is,
                // blijft staan en gaat met backoff opnieuw. "stored:true" terwijl er rijen uit
                // deze batch blijven staan is geen levering.
                var remaining = new List<OutboxEntry>(plan.Batch.Events.Count + plan.Batch.Laps.Count);
                foreach (var entry in plan.Batch.Events)
                    if (_measurementOutbox.Contains(entry.Uid)) remaining.Add(entry);
                foreach (var entry in plan.Batch.Laps)
                    if (_measurementOutbox.Contains(entry.Uid)) remaining.Add(entry);
                var stored = outcome.Stored && remaining.Count == 0;
                _measurementOutbox.MarkAttempt(remaining, now, !stored);
            }
            catch (Exception error)
            {
                MarkMeasurementAttempt(plan);
                SimHub.Logging.Current.Warn("3SM meetlaag: ACK niet verwerkt, rijen blijven staan: " + error.GetType().Name);
            }
        }

        /// <summary>
        /// Mislukte POST: de rijen blijven staan en gaan met backoff opnieuw. Zonder deze
        /// stap zou dezelfde batch elk interval opnieuw de deur uit gaan.
        /// </summary>
        private void MarkMeasurementAttempt(MeasurementBatchPlan plan)
        {
            if (plan == null || !plan.HasMeasurements || _measurementOutbox == null) return;
            try
            {
                var sent = new List<OutboxEntry>(plan.Batch.Events.Count + plan.Batch.Laps.Count);
                sent.AddRange(plan.Batch.Events);
                sent.AddRange(plan.Batch.Laps);
                _measurementOutbox.MarkAttempt(sent, DateTime.UtcNow, true);
            }
            catch (Exception error)
            {
                SimHub.Logging.Current.Warn("3SM meetlaag: poging niet vastgelegd: " + error.Message);
            }
        }

        // Budgetcheck (0.7.0). Het bandenblok plus een vol veld duwt richting de
        // 24.576-grens van de relay, dus we meten het echte frame en snoeien in vaste
        // volgorde (V3PayloadBudget): eerst de optionele automodellen, dan karkas (ook
        // in pitEntry), dan het pitEntry-anker. De opponentstabel, de player-rij en de
        // core/telemeterie blijven staan. Wat weg is blijft weg in dit frame; de
        // volgende tick begint weer met een verse capture, dus dit is geen blijvende schade.
        private static string SerializeWithinBudget(TelemetryEnvelopeV3 envelope)
        {
            var result = V3PayloadBudget.Trim(
                envelope,
                frame => Serialize(frame, typeof(TelemetryEnvelopeV3)),
                MaxPayloadBytes);
            if (result.Stages.Count > 0)
                LogBudgetTrim(result.OriginalBytes, result.FinalBytes, string.Join("+", result.Stages));
            return result.Body;
        }

        private static void LogBudgetTrim(int before, int after, string stage)
        {
            try
            {
                SimHub.Logging.Current.Info("3SM payloadbudget: " + before + " B > " + MaxPayloadBytes + " B, gesnoeid (" + stage + ") naar " + after + " B");
            }
            catch { }
        }

        private static Uri BuildRelayEndpoint(string functionName)
        {
            var baseUri = new Uri(ProductionRelayBaseUrl, UriKind.Absolute);
            return new Uri(baseUri.ToString().TrimEnd('/') + "/" + functionName);
        }

        private static string UnprotectToken(string protectedToken)
        {
            if (string.IsNullOrWhiteSpace(protectedToken)) return string.Empty;
            try
            {
                var encrypted = Convert.FromBase64String(protectedToken);
                return Encoding.UTF8.GetString(ProtectedData.Unprotect(encrypted, null, DataProtectionScope.CurrentUser));
            }
            catch { return string.Empty; }
        }

        private static string ProtectToken(string token)
        {
            var encrypted = ProtectedData.Protect(Encoding.UTF8.GetBytes(token), null, DataProtectionScope.CurrentUser);
            return Convert.ToBase64String(encrypted);
        }

        private static async Task<string> ReadBoundedResponseAsync(HttpContent content, int maxBytes, CancellationToken cancellationToken)
        {
            var bytes = await BoundedResponse.ReadAsync(content, maxBytes, TimeSpan.FromSeconds(4), cancellationToken).ConfigureAwait(false);
            return Encoding.UTF8.GetString(bytes);
        }

        private static async Task DownloadUpdateAsync(Uri downloadUri, string destination, int maxBytes, CancellationToken cancellationToken)
        {
            try
            {
                using (var client = new HttpClient(new HttpClientHandler { AllowAutoRedirect = false }) { Timeout = TimeSpan.FromSeconds(45) })
                using (var request = new HttpRequestMessage(HttpMethod.Get, downloadUri))
                using (var response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cancellationToken).ConfigureAwait(false))
                {
                    if (!response.IsSuccessStatusCode) throw new HttpRequestException("download HTTP " + (int)response.StatusCode);
                    // Only a complete download (at most MaxUpdateBytes) may open the
                    // staging file. A late read cannot overwrite a subsequent retry.
                    var bytes = await BoundedResponse.ReadAsync(response.Content, maxBytes, client.Timeout, cancellationToken).ConfigureAwait(false);
                    if (bytes.Length == 0) throw new HttpRequestException("updatebestand is leeg");
                    cancellationToken.ThrowIfCancellationRequested();
                    using (var output = new FileStream(destination, FileMode.Create, FileAccess.Write, FileShare.None))
                    {
                        await output.WriteAsync(bytes, 0, bytes.Length, cancellationToken).ConfigureAwait(false);
                        await output.FlushAsync(cancellationToken).ConfigureAwait(false);
                    }
                }
            }
            catch
            {
                try { if (File.Exists(destination)) File.Delete(destination); } catch { }
                throw;
            }
        }

        private static Uri BuildPluginDownloadUri(Version version)
        {
            if (version == null) throw new ArgumentNullException("version");
            return new Uri("https://3stripemotorsport.cc/downloads/3SM.EnduranceConnector-" + version + ".dll", UriKind.Absolute);
        }

        // Test-seam-friendly sleutelbron: productiebuild retourneert ALTIJD de echte public key,
        // ongeacht welke definities er zijn. Alleen een test-only define (RSA_TEST_KEY) laat een
        // test-RSA-key toe en die define wordt NOOIT in een Release-build actief gezet.
        private static string GetReleasePublicKeyXml()
        {
#if RSA_TEST_KEY
            // TEST-ONLY: deze define wordt uitsluitend in test-builds gezet (niet in Release).
            return @"<RSAKeyValue><Modulus>lhXlfzwFlm1RkUvcn0gNPDOS9X1B+k599ZvUgVuLsslkEuaWJWTkRx369mMM761dFhC2oagIwASuD5vUJRtFwA/BZBAmsrs+1ld3uBFjgrOnW+aXxTncCKj61yJN38fWFIipYgCQCPjblC4FeV9rfTk9JoPnSvgykH0EP4bYiWzAN4rF95V9Ki84wBLa3U38Eo0lpENE52p3/X9mTZlv/vQnS0vyYDK/N5xR8XYSu01beIoZtB5cAOGXbpcTIcy9ToKgD+wF+LsTD4pF37mqz4WXkeaJ83S/1UVLGft64w+ImfiiHmN53sF5ONMMMZK68sHJU2X+gxMFTEbFz3y1Mw==</Modulus><Exponent>AQAB</Exponent></RSAKeyValue>";
#else
            return ReleasePublicKeyXml;
#endif
        }

        private static bool ValidateReleaseManifest(VersionResponse info, Version version)
        {
            if (info == null || version == null || !IsSha256(info.Sha256)) return false;
            if (!string.Equals(info.Version, version.ToString(), StringComparison.Ordinal)) return false;
            if (!string.Equals(info.Sha256, info.Sha256.ToLowerInvariant(), StringComparison.Ordinal)) return false;
            if (info.ByteLength <= 0 || info.ByteLength > MaxUpdateBytes) return false;
            var expectedFileName = "3SM.EnduranceConnector-" + version + ".dll";
            if (!string.Equals(info.FileName, expectedFileName, StringComparison.Ordinal)) return false;
            var expectedUri = BuildPluginDownloadUri(version);
            Uri announcedUri;
            if (!Uri.TryCreate(info.DllUrl, UriKind.Absolute, out announcedUri) || !IsAllowedPluginDownload(announcedUri, version)) return false;
            if (!string.Equals(announcedUri.AbsoluteUri, expectedUri.AbsoluteUri, StringComparison.Ordinal)) return false;
            byte[] signature;
            if (string.IsNullOrWhiteSpace(info.Signature) || info.Signature != info.Signature.Trim()) return false;
            try { signature = Convert.FromBase64String(info.Signature); }
            catch (FormatException) { return false; }
            if (signature.Length == 0) return false;
            var payload = BuildManifestPayload(version.ToString(), expectedUri.AbsoluteUri, NormalizeSha256(info.Sha256), info.ByteLength, expectedFileName);
            try
            {
                using (var rsa = new RSACryptoServiceProvider())
                {
                    rsa.PersistKeyInCsp = false;
                    rsa.FromXmlString(GetReleasePublicKeyXml());
                    return rsa.VerifyData(Encoding.UTF8.GetBytes(payload), CryptoConfig.MapNameToOID("SHA256"), signature);
                }
            }
            catch (CryptographicException) { return false; }
        }

        private static string BuildManifestPayload(string version, string dllUrl, string sha256, long byteLength, string fileName)
        {
            return version + "\n" + dllUrl + "\n" + sha256 + "\n" + byteLength.ToString(System.Globalization.CultureInfo.InvariantCulture) + "\n" + fileName;
        }

        private static bool IsAllowedPluginDownload(Uri uri, Version version)
        {
            if (uri == null || version == null || !uri.IsAbsoluteUri) return false;
            if (!string.Equals(uri.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase)) return false;
            if (!string.Equals(uri.Host, "3stripemotorsport.cc", StringComparison.OrdinalIgnoreCase)) return false;
            if (!uri.IsDefaultPort || !string.IsNullOrEmpty(uri.UserInfo) || !string.IsNullOrEmpty(uri.Query) || !string.IsNullOrEmpty(uri.Fragment)) return false;
            var expectedPath = "/downloads/3SM.EnduranceConnector-" + version + ".dll";
            return string.Equals(uri.AbsolutePath, expectedPath, StringComparison.Ordinal);
        }

        private static bool IsSha256(string value)
        {
            if (string.IsNullOrWhiteSpace(value) || value.Trim().Length != 64) return false;
            foreach (var character in value.Trim())
            {
                var hexadecimal = (character >= '0' && character <= '9') ||
                                  (character >= 'a' && character <= 'f') ||
                                  (character >= 'A' && character <= 'F');
                if (!hexadecimal) return false;
            }
            return true;
        }

        private static string NormalizeSha256(string value)
        {
            if (!IsSha256(value)) throw new InvalidDataException("De update-SHA-256 is ongeldig.");
            return value.Trim().ToLowerInvariant();
        }

        private static string ComputeSha256(string path)
        {
            using (var algorithm = SHA256.Create())
            using (var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read))
            {
                var bytes = algorithm.ComputeHash(stream);
                var builder = new StringBuilder(bytes.Length * 2);
                foreach (var item in bytes) builder.Append(item.ToString("x2"));
                return builder.ToString();
            }
        }

        private static bool FixedTimeEquals(string left, string right)
        {
            if (left == null || right == null || left.Length != right.Length) return false;
            var difference = 0;
            for (var index = 0; index < left.Length; index++) difference |= left[index] ^ right[index];
            return difference == 0;
        }

        private static void ExtractUpdater(string destination)
        {
            const string resourceName = "ThreeSM.EnduranceConnector.Assets.3SM.EnduranceConnector.Updater.exe";
            using (var input = typeof(EnduranceConnectorPlugin).Assembly.GetManifestResourceStream(resourceName))
            {
                if (input == null) throw new InvalidOperationException("De embedded 3SM-updater ontbreekt.");
                using (var output = new FileStream(destination, FileMode.Create, FileAccess.Write, FileShare.None)) input.CopyTo(output);
            }
        }

        private static string QuoteArgument(string value)
        {
            value = value ?? string.Empty;
            if (value.IndexOf('\"') >= 0) throw new ArgumentException("Ongeldig aanhalingsteken in updaterargument.");
            return "\"" + value + "\"";
        }

        private static string Serialize(object value, Type type)
        {
            var serializer = new DataContractJsonSerializer(type);
            using (var stream = new MemoryStream())
            {
                serializer.WriteObject(stream, value);
                return Encoding.UTF8.GetString(stream.ToArray());
            }
        }

        private static T Deserialize<T>(string body) where T : class
        {
            if (string.IsNullOrWhiteSpace(body)) return null;
            var serializer = new DataContractJsonSerializer(typeof(T));
            using (var stream = new MemoryStream(Encoding.UTF8.GetBytes(body))) return serializer.ReadObject(stream) as T;
        }

        private static string ReadSessionType(string snapshotType, RawChannelReader channels)
        {
            // Query the current iRacing session by index, not an unscoped raw property.
            var index = channels.ReadInt("SessionNum", 0, 1000);
            var value = index.HasValue ? channels.ReadSessionText(index.Value, "SessionType") : null;
            value = FirstNonEmpty(value, snapshotType);
            if (value == null) return null;
            value = value.Trim();
            return value.Length > 32 || string.Equals(value, "unknown", StringComparison.OrdinalIgnoreCase) ? null : value;
        }

        private static object GetRaw(PluginManager manager, string property) { if (manager == null || string.IsNullOrWhiteSpace(property)) return null; try { return manager.GetPropertyValue(property); } catch { return null; } }
        private static string GetNullableString(PluginManager manager, string property) { var value = GetRaw(manager, property); if (value == null) return null; var text = value.ToString().Trim(); return string.IsNullOrWhiteSpace(text) || string.Equals(text, "unknown", StringComparison.OrdinalIgnoreCase) ? null : text; }
        private static double GetDouble(PluginManager manager, string property, double fallback) { var value = GetRaw(manager, property); if (value is TimeSpan) return ((TimeSpan)value).TotalSeconds; double parsed; return value != null && double.TryParse(value.ToString(), out parsed) && !double.IsNaN(parsed) && !double.IsInfinity(parsed) ? parsed : fallback; }
        private static double? GetNullableDouble(PluginManager manager, string property, bool positive) { var value = GetRaw(manager, property); double parsed; if (value == null || !double.TryParse(value.ToString(), out parsed) || double.IsNaN(parsed) || double.IsInfinity(parsed) || (positive && parsed <= 0) || (!positive && parsed < 0)) return null; return parsed; }
        private static double? GetNullableSeconds(PluginManager manager, string property) { var value = GetRaw(manager, property); if (value is TimeSpan) { var seconds = ((TimeSpan)value).TotalSeconds; return seconds > 0 ? (double?)seconds : null; } return GetNullableDouble(manager, property, true); }
        private static int GetInt(PluginManager manager, string property, int fallback) { var value = GetRaw(manager, property); int parsed; return value != null && int.TryParse(value.ToString(), out parsed) ? parsed : fallback; }
        private static int? GetNullableInt(PluginManager manager, string property) { var value = GetRaw(manager, property); int parsed; return value != null && int.TryParse(value.ToString(), out parsed) ? (int?)parsed : null; }
        private static bool? GetNullableBool(PluginManager manager, string property) { return NullableBool(GetRaw(manager, property)); }
        private static bool GetBool(PluginManager manager, string property, bool fallback) { var value = GetRaw(manager, property); if (value is bool) return (bool)value; bool parsed; if (value != null && bool.TryParse(value.ToString(), out parsed)) return parsed; int integer; return value != null && int.TryParse(value.ToString(), out integer) ? integer != 0 : fallback; }
        private static int? PositiveOrNull(int value) { return value > 0 ? (int?)value : null; }
        private static int? NonNegativeOrNull(int? value) { return value.HasValue && value.Value >= 0 ? value : null; }
        // V3/0.4.0 sentinel normalization: convert iRacing sentinel values to null so the
        // emitted v3 payload always satisfies the schema (never a fake number).
        private static double? NormalizeTimeRemaining(double? value) { if (!value.HasValue) return null; if (value.Value >= 604800.0 || value.Value < 0) return null; return value; }
        private static int? NormalizeRemainingLaps(int? value) { if (!value.HasValue) return null; if (value.Value >= 32767 || value.Value < 0) return null; return value; }
        private static double? NormalizeTiming(double? value) { if (!value.HasValue) return null; return value.Value > 0 ? value : null; }
        private static double? NormalizeLapDist(double? value) { if (!value.HasValue) return null; return (value.Value >= 0 && value.Value <= 1) ? value : null; }
        private static string NonEmpty(string value, string fallback) { return string.IsNullOrWhiteSpace(value) ? fallback : value.Trim(); }
        private static bool IsGuid(string value) { Guid parsed; return !string.IsNullOrWhiteSpace(value) && Guid.TryParseExact(value, "D", out parsed); }
        private static bool IsDeviceToken(string value)
        {
            if (string.IsNullOrWhiteSpace(value) || value.Length != 43) return false;
            foreach (var character in value)
            {
                var asciiLetter = (character >= 'A' && character <= 'Z') || (character >= 'a' && character <= 'z');
                var asciiDigit = character >= '0' && character <= '9';
                if (!(asciiLetter || asciiDigit || character == '-' || character == '_')) return false;
            }
            return true;
        }
        private static double Clamp(double value, double min, double max) { return value < min ? min : value > max ? max : value; }

        // Laad een embedded PNG als WPF-beeldbron (wordt gebruikt voor icon + branding).
        internal static ImageSource LoadImageResource(string resourceName)
        {
            try
            {
                var assembly = typeof(EnduranceConnectorPlugin).Assembly;
                var qualifiedName = resourceName.StartsWith(typeof(EnduranceConnectorPlugin).Namespace + ".", StringComparison.Ordinal)
                    ? resourceName
                    : typeof(EnduranceConnectorPlugin).Namespace + "." + resourceName;
                using (var stream = assembly.GetManifestResourceStream(qualifiedName))
                {
                    if (stream == null) return null;
                    var decoder = new System.Windows.Media.Imaging.PngBitmapDecoder(stream, System.Windows.Media.Imaging.BitmapCreateOptions.None, System.Windows.Media.Imaging.BitmapCacheOption.OnLoad);
                    return decoder.Frames[0];
                }
            }
            catch { return null; }
        }
        private static ImageSource LoadIconResource(string resourceName) { return LoadImageResource(resourceName); }
        private static string FirstNonEmpty(params string[] values)
        {
            if (values == null) return null;
            foreach (var value in values)
                if (!string.IsNullOrWhiteSpace(value) && !string.Equals(value.Trim(), "unknown", StringComparison.OrdinalIgnoreCase)) return value.Trim();
            return null;
        }

        private void InstallOverlayTemplate(PluginManager manager)
        {
            try
            {
                var simHubDirectory = AppDomain.CurrentDomain.BaseDirectory;
                if (string.IsNullOrWhiteSpace(simHubDirectory))
                    simHubDirectory = Path.GetDirectoryName(typeof(EnduranceConnectorPlugin).Assembly.Location);
                bool installed;
                var dashboardPath = OverlayTemplateInstaller.Install(simHubDirectory, out installed);
                if (string.IsNullOrWhiteSpace(dashboardPath)) return;
                SimHub.Logging.Current.Info("3SM overlay: template " + (installed ? "geinstalleerd" : "aanwezig") + " (" + dashboardPath + ")");
                if (installed && manager != null)
                {
                    try { manager.ReloadDashboardFromPath(dashboardPath); }
                    catch { /* de dashboardlijst ververst zichzelf bij de volgende start */ }
                }
            }
            catch (Exception error)
            {
                SimHub.Logging.Current.Warn("3SM overlay: template kon niet worden geinstalleerd: " + error.Message);
            }
        }

        private void PublishOverlay(bool iRacingRunning, bool isInCar)
        {
            try
            {
                var client = _overlayClient;
                if (client == null) return;
                client.Tick(iRacingRunning, isInCar);
                var publisher = _overlayPublisher;
                if (publisher != null)
                    publisher.Publish(client.Snapshot, client.PlanAgeSeconds, client.LastError);
            }
            catch
            {
                // De overlay mag de telemetry/DataUpdate nooit onderbreken.
            }
        }
        // Leest de vlaggen van deze tick voor `session.flags`. Eén toestandloze lezer
        // (SessionFlagReader): geen panelen, geen kleuren, geen presets en geen masker op
        // displayvoorkeuren. De vlag gaat mee met de meting, niet met de weergave.
        private void PublishFlags(PluginManager manager)
        {
            try
            {
                var input = BuildFlagInput(manager);
                _pitRaceFlags = input.SessionFlags;
                if (!PitVisitLearner.RacingFlags(_pitRaceFlags)) _pitVisits.Interrupt();
                var names = SessionFlagReader.Read(input);
                var previous = SessionFlagReader.Describe(_lastFlagNames);
                var current = SessionFlagReader.Describe(names);
                _lastFlagNames = names;
                if (!string.Equals(previous, current, StringComparison.Ordinal))
                    SimHub.Logging.Current.Info("3SM flags: " + current);
            }
            catch { _pitRaceFlags = null; _pitVisits.Interrupt(); }
        }

        // Ruwe SDK-toestand -> lezer. Null betekent "bron ontbreekt" en blijft null; we
        // verzinnen geen "vlag uit".
        private static SessionFlagInput BuildFlagInput(PluginManager manager)
        {
            return new SessionFlagInput
            {
                SessionFlags = ReadSessionFlagsBitmask(manager),
                WhiteFlag = NullableBool(GetRaw(manager, "Flag_White")),
                CheckeredFlag = NullableBool(GetRaw(manager, "Flag_Checkered")),
                GreenFlag = NullableBool(GetRaw(manager, "Flag_Green")),
                DetailRed = NullableBool(GetRaw(manager, "DataCorePlugin.GameRawData.Telemetry.SessionFlagsDetails.Isred")),
                DetailYellow = NullableBool(GetRaw(manager, "DataCorePlugin.GameRawData.Telemetry.SessionFlagsDetails.Isyellow")),
                DetailService = NullableBool(GetRaw(manager, "DataCorePlugin.GameRawData.Telemetry.SessionFlagsDetails.Isservicible")),
                SlowCarAhead = NullableBool(GetRaw(manager, "IRacingExtraProperties.iRacing_SlowCarAhead")),
                SessionTypeName = GetNullableString(manager, "SessionTypeName"),
            };
        }

        // Het iRacing-bitmasker is één unsigned getal. Buiten 0..uint.MaxValue is het geen
        // meting; dan valt de lezer terug op de losse vlag-properties.
        private static uint? ReadSessionFlagsBitmask(PluginManager manager)
        {
            var value = GetNullableDouble(manager, "DataCorePlugin.GameRawData.Telemetry.SessionFlags", false);
            if (!value.HasValue || value.Value > uint.MaxValue) return null;
            return (uint)value.Value;
        }

        private static bool? NullableBool(object value)
        {
            if (value == null) return null;
            if (value is bool) return (bool)value;
            bool parsed;
            if (bool.TryParse(value.ToString(), out parsed)) return parsed;
            double number;
            if (double.TryParse(value.ToString(), out number) && !double.IsNaN(number) && !double.IsInfinity(number)) return number != 0.0;
            return null;
        }

        private static string ResolveFlag(StatusDataBase snapshot, object fallback)
        {
            var normalized = NormalizeFlag(snapshot == null ? null : snapshot.Flag_Name);
            if (normalized != "unknown") return normalized;
            if (snapshot != null)
            {
                if (snapshot.Flag_Checkered != 0) return "checkered";
                if (snapshot.Flag_Yellow != 0) return "yellow";
                if (snapshot.Flag_White != 0) return "white";
                if (snapshot.Flag_Green != 0) return "green";
            }
            return NormalizeFlag(fallback);
        }

        private static string NormalizeFlag(object value)
        {
            var text = value == null ? "unknown" : value.ToString().ToLowerInvariant();
            if (text.Contains("checkered") || text.Contains("chequered")) return "checkered";
            foreach (var flag in new[] { "green", "yellow", "red", "white" }) if (text.Contains(flag)) return flag;
            return "unknown";
        }
        private static string DisplayText(string value) { return string.IsNullOrWhiteSpace(value) ? "Onbekend" : value.Trim(); }
        private static string DisplayNumber(double? value, string suffix) { return value.HasValue ? value.Value.ToString("0.0") + suffix : "Onbekend"; }
        private static string DisplayPosition(int? value) { return value.HasValue ? value.Value.ToString() : "Onbekend"; }

        private void SetLastTelemetrySummary(TelemetryEnvelope envelope)
        {
            if (envelope == null || envelope.Telemetry == null || envelope.Race == null || Volatile.Read(ref _ending) != 0) return;
            var application = Application.Current;
            if (application != null && !application.Dispatcher.CheckAccess())
            {
                try { application.Dispatcher.BeginInvoke(new Action(() => SetLastTelemetrySummary(envelope))); } catch (InvalidOperationException) { }
                return;
            }
            var telemetry = envelope.Telemetry;
            var race = envelope.Race;
            _lastTelemetrySummary =
                "Laatste succesvolle verzending: " + DateTime.Now.ToString("HH:mm:ss") + "\n" +
                "Sequence: " + envelope.Sequence + " · In auto: " + (telemetry.IsInCar ? "JA" : "NEE") + "\n" +
                "Coureur: " + DisplayText(race.CurrentDriverName) + "\n" +
                "Auto: " + DisplayText(race.CarName) + "\n" +
                "Circuit: " + DisplayText(race.TrackName) + (string.IsNullOrWhiteSpace(race.TrackConfig) ? string.Empty : " · " + race.TrackConfig.Trim()) + "\n" +
                "Ronde: " + telemetry.Lap + " · voltooid: " + telemetry.CompletedLaps + " · rondetijd: " + DisplayNumber(telemetry.LapTimeSeconds, " s") + "\n" +
                "Positie: " + DisplayPosition(telemetry.Position) + " · klasse: " + DisplayPosition(telemetry.ClassPosition) + "\n" +
                "Snelheid: " + telemetry.SpeedKph.ToString("0") + " km/u · brandstof: " + telemetry.FuelLitres.ToString("0.0") + " L\n" +
                "Pitlane: " + (telemetry.InPitLane ? "JA" : "NEE") + " · limiter: " + (telemetry.PitLimiter ? "AAN" : "UIT") + " · vlag: " + DisplayText(telemetry.Flag);
            OnPropertyChanged("LastTelemetrySummary");
        }

        private void SetUpdateAvailable(bool value)
        {
            if (Volatile.Read(ref _ending) != 0) return;
            var application = Application.Current;
            if (application != null && !application.Dispatcher.CheckAccess())
            {
                try { application.Dispatcher.BeginInvoke(new Action(() => SetUpdateAvailable(value))); } catch (InvalidOperationException) { }
                return;
            }
            if (_updateAvailable == value) return;
            _updateAvailable = value;
            OnPropertyChanged("UpdateAvailable");
        }

        private void SetUpdateStatus(string value)
        {
            if (Volatile.Read(ref _ending) != 0) return;
            var application = Application.Current;
            if (application != null && !application.Dispatcher.CheckAccess())
            {
                try { application.Dispatcher.BeginInvoke(new Action(() => SetUpdateStatus(value))); } catch (InvalidOperationException) { }
                return;
            }
            if (_updateStatus == value) return;
            _updateStatus = value;
            OnPropertyChanged("UpdateStatus");
        }

        private void SetStatus(string value)
        {
            if (Volatile.Read(ref _ending) != 0 && !string.Equals(value, "Gestopt", StringComparison.Ordinal)) return;
            var application = Application.Current;
            if (application == null) { _status = value; return; }
            if (application != null && !application.Dispatcher.CheckAccess())
            {
                try { application.Dispatcher.BeginInvoke(new Action(() => SetStatus(value))); } catch (InvalidOperationException) { }
                return;
            }
            if (_status == value) return;
            _status = value;
            OnPropertyChanged("Status");
        }
        private void OnPropertyChanged([CallerMemberName] string name = null)
        {
            var application = Application.Current;
            if (application == null) return;
            if (application != null && !application.Dispatcher.CheckAccess())
            {
                try { application.Dispatcher.BeginInvoke(new Action(() => OnPropertyChanged(name))); } catch (InvalidOperationException) { }
                return;
            }
            var handler = PropertyChanged;
            if (handler != null) handler(this, new PropertyChangedEventArgs(name));
        }

        // Interne signaalfout: er loopt al een download, dus de aanroeper hoeft de FSM
        // niet terug te zetten (de andere download rondt die zelf af).
        private sealed class UpdateStageBusyException : InvalidOperationException
        {
            public UpdateStageBusyException()
                : base("Er loopt al een download van een update.")
            {
            }
        }
    }
}
