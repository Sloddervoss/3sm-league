import { ingestDenied, useOwnUpdates } from "@/features/control-room/connectors/updatePolicy";
import { UpdateNotice } from "@/features/control-room/connectors/ConnectorUpdates";
import { LanguageContext } from "@/i18n/languageContextCore";
import { useContext, useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Activity, Cable, Copy, Download, Fuel, Gauge, Loader2, MonitorCheck, Radio, ShieldCheck, Timer, Trash2 } from "lucide-react";
import { Link } from "react-router-dom";
import Footer from "@/components/Footer";
import Navbar from "@/components/Navbar";
import { useAuth } from "@/contexts/AuthContext";
import { useEnduranceCapabilities } from "@/features/endurance/repository/capabilitiesRepository";
import { loadOwnerDeviceDetail } from "@/features/personal-pitwall/share";
import type { V3Normalized } from "@/features/endurance/pitwall/pitwallHelpers";
import { createCentralSimHubPairingCode, listOwnCentralSimHubDevices, revokeCentralSimHubDevice, type SimHubPairingCode } from "@/lib/centralSimHubRelay";
import { getSimHubTelemetryState } from "@/lib/localSimHubBridge";

const SimHubPairingPage = () => {
  const { user, loading, rolesLoading, isSuperAdmin, isEnduranceManager } = useAuth();
  const { capabilities } = useEnduranceCapabilities(user?.id, { isSuperAdmin, isEnduranceManager });
  const en = useContext(LanguageContext)?.language === "en";
  const updates = useOwnUpdates(user?.id);
  const canPair = capabilities.can_pair_own_device;
  const [pairing, setPairing] = useState<SimHubPairingCode | null>(null);
  const [selectedDeviceId, setSelectedDeviceId] = useState("");
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState("");

  const [checkedAt, setCheckedAt] = useState(Date.now());
  const createBusyRef = useRef(false);
  const revokeBusyRef = useRef<Set<string>>(new Set());
  const [revokingDeviceId, setRevokingDeviceId] = useState<string | null>(null);

  const devices = useQuery({
    queryKey: ["simhub", "pairing-page-devices", user?.id],
    enabled: Boolean(user),
    queryFn: listOwnCentralSimHubDevices,
    refetchInterval: user ? 3_000 : false,
  });

  useEffect(() => {
    const available = devices.data ?? [];
    if (selectedDeviceId && available.some((device) => device.id === selectedDeviceId && !device.revoked_at)) return;
    setSelectedDeviceId(available.find((device) => !device.revoked_at)?.id ?? available[0]?.id ?? "");
  }, [devices.data, selectedDeviceId]);

  const selected = devices.data?.find(device => device.id === selectedDeviceId);
  const update = updates?.get(selectedDeviceId);
  const revoked = Boolean(selected?.revoked_at);
  const expired = Boolean(selected?.expires_at && Date.parse(selected.expires_at) <= checkedAt);
  const paused = revoked || expired || !!devices.error || !selected || !update || update.state === "required"
    || (update.state === "unknown" && !!update.minimum);
  useEffect(() => {
    const timer = window.setInterval(() => setCheckedAt(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, []);
  const snapshot = useQuery({
    queryKey: ["simhub", "connection-test", user?.id, selectedDeviceId, update?.installed],
    enabled: !!user && !!selectedDeviceId && !paused,
    queryFn: async () => {
      const detail = await loadOwnerDeviceDetail(selectedDeviceId);
      if (detail?.device?.id !== selectedDeviceId || detail.device.revoked_at ||
          (detail.telemetry && detail.telemetry.device_id !== selectedDeviceId)) throw new Error("Invalid device");
      return { telemetry: detail.telemetry, denied: ingestDenied(detail.health?.diagnostic_code,
        detail.health?.client_last_ingest_http_status, detail.health?.received_at, detail.telemetry?.received_at) };
    },
    refetchInterval: 2_000, gcTime: 0, retry: false,
  });
  const latest = !paused && snapshot.isSuccess && !snapshot.data.denied ? snapshot.data.telemetry : null;
  const received = Date.parse(latest?.received_at ?? "");
  const age = Math.max(checkedAt, Date.now()) - received;
  const state = latest && Number.isFinite(age) && age >= 0 ? getSimHubTelemetryState(latest.received_at, received + age) : null;
  const frame = latest?.v3_normalized as V3Normalized | null;
  const status = !selectedDeviceId ? (en ? "Select an installation" : "Selecteer een installatie")
    : revoked ? (en ? "Revoked" : "Ingetrokken") : expired ? (en ? "Expired" : "Verlopen")
    : update?.state === "required" ? (en ? "Telemetry blocked" : "Telemetrie geblokkeerd")
    : paused || snapshot.error || (latest && !state) ? (en ? "Status unknown" : "Status onbekend")
    : snapshot.data?.denied ? (en ? "Telemetry rejected" : "Telemetrie geweigerd")
    : state === "live" ? (en ? "Telemetry live" : "Telemetrie live")
    : state === "stale" ? (en ? "Telemetry delayed" : "Telemetrie vertraagd")
    : state === "offline" ? (en ? "No recent telemetry" : "Geen recente telemetrie")
    : (en ? "Waiting for telemetry" : "Wacht op telemetrie");

  const createCode = async () => {
    if (createBusyRef.current) return;
    createBusyRef.current = true;
    setBusy(true);
    setFeedback("");
    try {
      setPairing(await createCentralSimHubPairingCode());
    } catch (error) {
      setFeedback(error instanceof Error ? error.message : "Pairingcode kon niet worden gemaakt.");
    } finally {
      createBusyRef.current = false;
      setBusy(false);
    }
  };

  const revoke = async (deviceId: string) => {
    if (revokeBusyRef.current.has(deviceId)) return;
    revokeBusyRef.current.add(deviceId);
    setRevokingDeviceId(deviceId);
    setFeedback("");
    try {
      await revokeCentralSimHubDevice(deviceId);
      if (deviceId === selectedDeviceId) setSelectedDeviceId("");
      await devices.refetch();
      setFeedback("De SimHub-installatie is ingetrokken.");
    } catch (error) {
      setFeedback(error instanceof Error ? error.message : "Apparaat kon niet worden ingetrokken.");
    } finally {
      revokeBusyRef.current.delete(deviceId);
      setRevokingDeviceId(null);
    }
  };

  const copyPairingCode = async () => {
    if (!pairing) return;
    try {
      await navigator.clipboard.writeText(pairing.code);
      setFeedback("Pairingcode gekopieerd.");
    } catch {
      setFeedback("Kopiëren is geblokkeerd; selecteer de code handmatig.");
    }
  };

  return <div className="flex min-h-screen flex-col bg-background text-foreground">
    <Navbar />
    <main className="container mx-auto flex-1 px-4 pb-16 pt-28">
      <div className="mx-auto max-w-4xl">
        <div className="mb-8">
          <p className="text-xs font-black uppercase tracking-[0.22em] text-orange-400">3SM telemetry</p>
          <h1 className="mt-2 font-heading text-4xl font-black text-white sm:text-5xl">SimHub koppelen</h1>
          <p className="mt-3 max-w-2xl text-sm leading-6 text-gray-400">Verbind deze sim-pc éénmalig met je 3SM-account. Een race of team wordt pas later in de Endurance-tab toegewezen; deze pagina test alleen of de beveiligde verbinding werkt.</p>
        </div>

        <section className="mb-8 flex flex-col gap-5 rounded-2xl border border-orange-500/20 bg-orange-500/[0.06] p-6 shadow-lg sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-start gap-3">
            <div className="rounded-xl bg-orange-500/10 p-2.5"><Download className="h-5 w-5 text-orange-400" /></div>
            <div>
              <h2 className="text-xl font-bold text-white">Download 3SM Endurance Connector</h2>
              <p className="mt-1 text-sm text-gray-300">Versie 0.7.6.14 · Handmatige installatie</p>
              <p className="mt-2 max-w-xl text-xs leading-5 text-gray-500">Sluit SimHub, pak de ZIP uit en volg INSTALLEREN.txt. Daarna verlopen updates automatisch.</p>
            </div>
          </div>
          <a href="/downloads/3SM.EnduranceConnector-0.7.6.14.zip" download className="inline-flex shrink-0 items-center justify-center gap-2 rounded-lg bg-orange-500 px-5 py-2.5 text-sm font-black text-black transition hover:bg-orange-400">
            <Download className="h-4 w-4" /> ZIP downloaden
          </a>
        </section>

        {(loading || rolesLoading) ? <div className="rounded-2xl border border-border bg-card p-8 text-center"><Loader2 className="mx-auto h-7 w-7 animate-spin text-orange-400" /><p className="mt-3 text-sm text-muted-foreground">Account laden…</p></div> : !user ? <div className="rounded-2xl border border-orange-500/20 bg-orange-500/[0.07] p-8 text-center"><Cable className="mx-auto h-10 w-10 text-orange-400" /><h2 className="mt-4 text-xl font-bold text-white">Log eerst in</h2><p className="mt-2 text-sm text-gray-400">Pairingcodes zijn kort geldig en accountgebonden.</p><Link to="/auth?redirect=/simhub-koppelen" className="mt-6 inline-flex rounded-lg bg-orange-500 px-5 py-2.5 text-sm font-bold text-black hover:bg-orange-400">Inloggen</Link></div> : !canPair && !devices.data?.length ? <div className="rounded-2xl border border-amber-500/20 bg-amber-500/[0.07] p-8 text-center"><ShieldCheck className="mx-auto h-10 w-10 text-amber-300" /><h2 className="mt-4 text-xl font-bold text-white">Besloten omgeving</h2><p className="mt-2 text-sm text-gray-400">SimHub-koppelen is op dit moment niet beschikbaar voor je account. Bestaande koppelingen blijven zichtbaar.</p></div> : <div className="space-y-5">
          {devices.error && <p className="rounded-xl border border-red-500/20 bg-red-500/10 p-4 text-sm text-red-200">Gekoppelde installaties konden niet worden geladen: {devices.error instanceof Error ? devices.error.message : "onbekende fout"}</p>}

          {canPair && <section className="rounded-2xl border border-border bg-card p-6 shadow-lg">
            <div className="flex items-start gap-3"><div className="rounded-xl bg-orange-500/10 p-2.5"><Cable className="h-5 w-5 text-orange-400" /></div><div><h2 className="text-xl font-bold text-white">Nieuwe installatie koppelen</h2><p className="mt-1 text-sm text-gray-400">Maak een tijdelijke code en vul die in de SimHub-plugin in. Er wordt nog geen race of team gekozen.</p></div></div>
            <button type="button" onClick={() => void createCode()} disabled={busy} className="mt-5 inline-flex items-center gap-2 rounded-lg bg-orange-500 px-5 py-2.5 text-sm font-black text-black transition hover:bg-orange-400 disabled:cursor-not-allowed disabled:opacity-40">{busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Cable className="h-4 w-4" />}Koppeling testen</button>
            {pairing && <div className="mt-5 rounded-xl border border-orange-500/20 bg-orange-500/[0.06] p-5"><p className="text-xs font-bold uppercase tracking-wider text-orange-300">Tijdelijke code</p><div className="mt-2 flex flex-wrap items-center gap-3"><code className="text-3xl font-black tracking-[0.18em] text-white">{pairing.code}</code><button type="button" onClick={() => void copyPairingCode()} className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 px-3 py-2 text-xs font-bold text-gray-200 hover:bg-white/5"><Copy className="h-4 w-4" />Kopiëren</button></div><p className="mt-2 text-xs text-gray-500">Geldig tot {new Date(pairing.expiresAt).toLocaleTimeString("nl-NL")}. De installatie blijft daarna gekoppeld totdat je haar intrekt.</p></div>}
          </section>}

          <section className="rounded-2xl border border-border bg-card p-6"><div className="flex items-start gap-3"><MonitorCheck className="mt-0.5 h-5 w-5 text-emerald-400" /><div><h2 className="text-lg font-bold text-white">Gekoppelde installaties</h2><p className="mt-1 text-sm text-gray-400">Selecteer een installatie om de connection-test te bekijken. Een ingetrokken token kan direct niets meer publiceren.</p></div></div><div className="mt-5 space-y-2">{devices.isLoading ? <p className="text-sm text-gray-500">Laden…</p> : !devices.data?.length ? <p className="rounded-lg border border-dashed border-white/10 p-4 text-sm text-gray-500">Nog geen SimHub-installatie gekoppeld.</p> : devices.data.map((device) => <div key={device.id} className={`flex items-center justify-between gap-4 rounded-xl p-4 ring-1 ${selectedDeviceId === device.id ? "bg-orange-500/[0.07] ring-orange-500/25" : "bg-black/20 ring-white/5"}`}><button type="button" onClick={() => setSelectedDeviceId(device.id)} className="min-w-0 flex-1 text-left"><strong className="text-sm text-white">{device.device_name}</strong><p className="mt-1 text-xs font-medium text-gray-400">3SM-account gekoppeld · {device.connector_id}</p><p className="mt-1 text-xs text-gray-500">{device.last_seen_at ? `Verbinding gezien ${new Date(device.last_seen_at).toLocaleString("nl-NL")}` : "Wacht op eerste iRacing-telemetry"}{device.revoked_at ? " · ingetrokken" : device.expires_at ? ` · geldig tot ${new Date(device.expires_at).toLocaleString("nl-NL")}` : " · geldig tot intrekken"}</p>
            {!device.revoked_at && (!device.expires_at || Date.parse(device.expires_at) > checkedAt) && <UpdateNotice personal update={updates?.get(device.id)} />}
          </button>{!device.revoked_at && <button type="button" disabled={revokingDeviceId === device.id} onClick={() => void revoke(device.id)} className="inline-flex items-center gap-1.5 text-xs font-bold text-red-300 hover:text-red-200 disabled:cursor-not-allowed disabled:opacity-50">{revokingDeviceId === device.id ? <Loader2 className="h-4 w-4 animate-spin" /> : <Trash2 className="h-4 w-4" />}Intrekken</button>}</div>)}</div></section>

          <section className="rounded-2xl border border-border bg-card p-6">
            <h2 className="flex items-center gap-2 text-lg font-bold text-white"><Radio className="h-5 w-5 text-orange-400" />Connection-test</h2>
            <p role="status" className={state === "live" ? "text-emerald-300" : "text-amber-300"}>{status}</p>
            {latest && state && <p className="text-xs text-gray-400">{en ? "Last received" : "Laatst ontvangen"}: {Math.floor(age / 1000)} s</p>}
            {frame && state === "live" && <div className="mt-5 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <LiveMetric icon={Activity} label={en ? "In car" : "In auto"} primary={frame.session?.isInCar == null ? "—" : frame.session.isInCar ? (en ? "Yes" : "Ja") : (en ? "No" : "Nee")} secondary={latest?.connector_id ?? "—"} />
              <LiveMetric icon={Gauge} label={en ? "Completed laps" : "Voltooide ronden"} primary={metric(frame.timing?.completedLaps)} secondary={`${en ? "Position" : "Positie"}: ${metric(frame.position?.position)}`} />
              <LiveMetric icon={Fuel} label={en ? "Fuel" : "Brandstof"} primary={metric(frame.fuel?.fuelLitres, " L")} secondary={`${en ? "Laps left" : "Ronden over"}: ${metric(frame.fuel?.lapsRemaining)}`} />
              <LiveMetric icon={Timer} label={en ? "Last lap" : "Laatste ronde"} primary={metric(frame.timing?.lastLapTimeSeconds, " s")} secondary={frame.track?.onPitRoad == null ? "—" : frame.track.onPitRoad ? "Pitlane" : (en ? "Off pit road" : "Buiten de pitstraat")} />
            </div>}
          </section>
          {feedback && <p role="status" className="rounded-xl border border-white/10 bg-white/[0.03] p-4 text-sm text-gray-300">{feedback}</p>}
          <p className="flex items-start gap-2 text-xs leading-5 text-gray-500"><ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />De site toont nooit het device-token. De plugin bewaart het versleuteld met Windows DPAPI; de 3SM-server bewaart alleen de hash en de laatste geldige connection-testsnapshot.</p>
        </div>}
      </div>
    </main>
    <Footer />
  </div>;
};

const metric = (value?: number, unit = "") => typeof value === "number" && Number.isFinite(value)
  ? `${value.toFixed(unit ? 1 : 0)}${unit}` : "—";

const LiveMetric = ({ icon: Icon, label, primary, secondary }: { icon: typeof Activity; label: string; primary: string; secondary: string }) => <div className="rounded-xl bg-black/20 p-4 ring-1 ring-white/5"><div className="flex items-center gap-2 text-xs text-gray-500"><Icon className="h-4 w-4 text-orange-400" />{label}</div><strong className="mt-2 block text-lg text-white">{primary}</strong><span className="mt-1 block text-xs text-gray-500">{secondary}</span></div>;

export default SimHubPairingPage;
