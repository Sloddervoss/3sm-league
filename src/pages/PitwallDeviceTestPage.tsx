import { ingestDenied, updatePaused, useFleetUpdates } from "@/features/control-room/connectors/updatePolicy";
import { UpdateNotice } from "@/features/control-room/connectors/ConnectorUpdates";
import { useLiveRowSizes } from "@/features/endurance/pitwall/test-premium/useLiveRowSizes";
import { deviceHealthLost, telemetryPollInterval, useTelemetryState } from "@/features/endurance/pitwall/telemetryState";
import { sourceInputFromV3, useSourceIdentity } from "@/features/endurance/pitwall/sourceIdentity";
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { LanguageContext } from "@/i18n/languageContextCore";
import { Navigate } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Cable, ChevronRight, Cpu, Lock, Maximize2, RefreshCw } from "lucide-react";
import Navbar from "@/components/Navbar";
import Footer from "@/components/Footer";
import { useAuth } from "@/contexts/AuthContext";
import { supabase } from "@/integrations/supabase/client";
import type { SimHubFleetRow, SimHubDeviceDetail } from "@/features/control-room/connectors/types";
import type { V3Normalized } from "@/features/endurance/pitwall/pitwallHelpers";
import {
  devicePosition,
  devicePace,
  deviceRaceClock,
  deviceStrategyRow,
  deviceReference,
  deviceTrackLabel,
} from "@/features/endurance/pitwall/devicePitwallAdapters";
import { DecisionBand } from "@/features/endurance/pitwall/DecisionBand";
import { TyreModelPanel } from "@/features/endurance/pitwall/TyreModelPanel";
import { RawTelemetryDetails } from "@/features/endurance/pitwall/RawTelemetryDetails";
import type { TyreEstimate } from "@/features/endurance/pitwall/strategy/tyreGrade";
import { naarTyreEstimate, type TyreRpcClient } from "@/features/endurance/pitwall/strategy/tyreEstimateV2";
import { useTyreModel } from "@/features/endurance/pitwall/useTyreModel";
import { usePitwallStrategy } from "@/features/endurance/pitwall/usePitwallStrategy";
import { withoutLiveTelemetry } from "@/features/endurance/pitwall/strategy";
import { RaceTelemetryStrip } from "@/features/endurance/pitwall/RaceTelemetryStrip";
import { OwnCarPanel } from "@/features/endurance/pitwall/OwnCarPanel";
import { LiveTrackPanel } from "@/features/endurance/pitwall/LiveTrackPanel";
import { VehicleTelemetryPanel } from "@/features/endurance/pitwall/VehicleTelemetryPanel";
import { FuelPanel } from "@/features/endurance/pitwall/FuelPanel";
import { PitStopAnchor } from "@/features/endurance/pitwall/PitStopAnchor";
import { PacePanel } from "@/features/endurance/pitwall/PacePanel";
import { StandingsWidget } from "@/features/endurance/pitwall/StandingsWidget";
import { PitwallDashboard } from "@/features/endurance/pitwall/PitwallDashboard";
import { PitwallContextBar } from "@/features/endurance/pitwall/PitwallContextBar";
import { MySessionPanel } from "@/features/endurance/pitwall/MySessionPanel";
import { deriveStandings } from "@/features/endurance/pitwall/standings";
import { newestDeviceTelemetry } from "@/features/endurance/pitwall/deviceTelemetryCache";
import { devicePresence, devicePresenceLabel } from "@/features/endurance/pitwall/devicePresence";
import { PremiumDeviceDock } from "@/features/endurance/pitwall/test-premium/PremiumDeviceDock";
import { PitwallPremiumView } from "@/features/endurance/pitwall/test-premium/PitwallPremiumView";
import { PremiumFocusBar } from "@/features/endurance/pitwall/test-premium/PremiumFocusBar";
import { usePitwallFocus } from "@/features/endurance/pitwall/test-premium/usePitwallFocus";
import { usePitwallTestSettings } from "@/features/endurance/pitwall/test-premium/usePitwallTestSettings";
import { resolveFuelLearning } from "@/features/endurance/pitwall/learning/fuelServing";
import { PitDurationPanel } from "@/features/personal-pitwall/PitDurationPanel";
import { PersonalPitLoss } from "@/features/endurance/pitwall/PersonalPitLoss";
import { pitLossScope } from "@/features/endurance/pitwall/strategy/learnedPitLoss";
import { readAdminPitVisits } from "@/features/personal-pitwall/adminPitVisits";

const ONLINE_WINDOW_MS = 5 * 60_000;

/** Bounded read RPC's; de generated types dekken de SimHub-functies niet. */
type ReadRpc = (name: string, params?: Record<string, unknown>) => Promise<{ data: unknown; error: unknown }>;
/**
 * `rpc` is een prototype-methode van de Supabase-client. Losknippen verliest
 * `this` en laat de client al vóór de netwerkcall stuklopen; bind daarom expliciet
 * aan dezelfde client. De cast gaat alleen over de niet-gegenereerde SimHub-types.
 */
const readRpc = supabase.rpc.bind(supabase) as unknown as ReadRpc;

const isOnline = (d?: SimHubDeviceDetail | null) =>
  Boolean(d?.health?.received_at && Date.now() - Date.parse(d.health.received_at) <= ONLINE_WINDOW_MS);

const relTime = (iso?: string | null): string => {
  if (!iso) return "—";
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "—";
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (s < 5) return "nu";
  if (s < 60) return `${s}s geleden`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m geleden`;
  return `${Math.round(m / 60)}u geleden`;
};

function TestViewControls({
  view,
  onView,
  motionEnabled,
  motionLocked,
  onMotion,
  overridden,
  onEnterFocus,
  focusActive = false,
}: {
  view: "classic" | "premium";
  onView: (view: "classic" | "premium") => void;
  motionEnabled: boolean;
  motionLocked: boolean;
  onMotion: () => void;
  overridden: boolean;
  /** Alleen de premiumweergave biedt focus; klassiek blijft ongewijzigd. */
  onEnterFocus?: (trigger: HTMLButtonElement) => void;
  focusActive?: boolean;
}) {
  return (
    <div className="ptp-controls mb-2 flex flex-wrap items-center gap-x-4 gap-y-2" data-pitwall-test-controls style={view === "classic" ? { marginTop: 64 } : undefined}>
      <span className="ptp-controls-label text-[9px] font-black uppercase tracking-[0.18em] text-gray-500">Testweergave</span>
      <div
        role="group"
        aria-label="Pitwall-weergave"
        className="ptp-switch inline-flex gap-0.5 rounded-md border border-white/10 bg-black/30 p-0.5"
      >
        <button
          type="button"
          aria-pressed={view === "classic"}
          onClick={() => onView("classic")}
          className={`rounded px-2.5 py-1 text-[10px] font-black uppercase tracking-[0.08em] transition ${
            view === "classic" ? "bg-orange-500 text-black" : "text-gray-400 hover:text-white"
          }`}
        >
          Klassiek
        </button>
        <button
          type="button"
          aria-pressed={view === "premium"}
          onClick={() => onView("premium")}
          className={`rounded px-2.5 py-1 text-[10px] font-black uppercase tracking-[0.08em] transition ${
            view === "premium" ? "bg-orange-500 text-black" : "text-gray-400 hover:text-white"
          }`}
        >
          Nieuw
        </button>
      </div>
      <button
        type="button"
        aria-pressed={motionEnabled}
        onClick={onMotion}
        disabled={motionLocked}
        title={motionLocked ? "Systeeminstelling voor minder beweging staat aan" : "Rij-animaties aan of uit"}
        className={`ptp-motion inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-[10px] font-black uppercase tracking-[0.08em] ${
          motionLocked
            ? "cursor-not-allowed border-white/5 text-gray-600"
            : motionEnabled
              ? "border-orange-500/40 text-gray-200"
              : "border-white/10 text-gray-500"
        }`}
      >
        <span className={`ptp-motion-dot h-1.5 w-1.5 rounded-full ${motionEnabled ? "bg-emerald-400" : "bg-gray-600"}`} aria-hidden />
        Beweging
      </button>
      {onEnterFocus && (
        <button
          type="button"
          data-pitwall-focus-entry="true"
          onClick={(event) => onEnterFocus(event.currentTarget)}
          disabled={focusActive}
          aria-disabled={focusActive}
          title={focusActive ? "Focus is al actief" : "Racegerichte focusweergave; Esc verlaat de focus"}
          className="ptp-focus-entry inline-flex min-h-7 items-center gap-1.5 rounded-md border border-white/10 px-2.5 py-1 text-[10px] font-black uppercase tracking-[0.08em] text-gray-300 hover:border-orange-500/40 hover:text-white disabled:cursor-default disabled:opacity-50"
        >
          <Maximize2 aria-hidden size={12} />
          Focus mode
        </button>
      )}
      {overridden && (
        <span className="ptp-override text-[10px] font-semibold text-amber-300" data-pitwall-view-override>
          URL-override actief — kies een weergave om die op te heffen
        </span>
      )}
    </div>
  );
}

export default function PitwallDeviceTestPage() {
  const { user, isSuperAdmin, loading, rolesLoading } = useAuth();
  const [deviceId, setDeviceId] = useState<string | null>(null);
  const queryClient = useQueryClient();
  const { view, chooseView, overridden, motionEnabled, motionLocked, toggleMotion } = usePitwallTestSettings();
  const premium = view === "premium";
  /* Presentatie-only focus. De staat hangt niet aan een URL, profiel of link en
     verandert geen enkele query; alle bestaande inhoud blijft in dezelfde boom. */
  const [dockOpen, setDockOpen] = useState(true);
  const openDock = useCallback(() => setDockOpen(true), []);
  const focus = usePitwallFocus({ onExit: openDock });
  const { active: focusOn, enter: enterFocusMode, exit: exitFocusMode } = focus;
  const focusActive = premium && focusOn;
  const archiveRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    // Wie tijdens focus naar klassiek wisselt, verlaat de focuspresentatie.
    if (!premium && focusOn) exitFocusMode();
  }, [premium, focusOn, exitFocusMode]);

  const enterFocus = useCallback(
    (trigger?: HTMLElement | null) => {
      if (focusOn) return;
      setDockOpen(false);
      enterFocusMode(trigger);
    },
    [focusOn, enterFocusMode],
  );

  const showArchive = useCallback(() => {
    const archive = archiveRef.current;
    if (!archive) return;
    archive.scrollIntoView?.({ block: "start", behavior: motionEnabled ? "smooth" : "auto" });
    archive.focus({ preventScroll: true });
  }, [motionEnabled]);
  // Poll only the authorized, bounded RPC projection. No 512-KiB row subscription.

  /* Fleet: connected SimHub profiles, online-first (same read RPC as the
   * Control Room). Refreshes so new/offline devices appear without reload. */
  const fleetQuery = useQuery({
    queryKey: ["pitwall-test", "fleet", user?.id],
    enabled: Boolean(user) && Boolean(isSuperAdmin),
    queryFn: async (): Promise<SimHubFleetRow[]> => {
      const { data, error } = await readRpc("get_simhub_fleet");
      if (error) throw error;
      return (data ?? []) as SimHubFleetRow[];
    },
    refetchInterval: 5_000,
  });

  /* Selected device live detail (v3 telemetry + device/health/binding). */
  const detailQuery = useQuery({
    queryKey: ["pitwall-test", "device", deviceId, user?.id],
    enabled: Boolean(user) && Boolean(isSuperAdmin) && Boolean(deviceId),
    queryFn: async (): Promise<SimHubDeviceDetail> => {
      const { data, error } = await readRpc("get_simhub_device_details", { p_device_id: deviceId });
      if (error) throw error;
      const result = data as SimHubDeviceDetail;
      // A slower RPC response must not replace a newer Realtime snapshot.
      const cached = queryClient.getQueryData<SimHubDeviceDetail>(['pitwall-test', 'device', deviceId, user?.id]);
      return newestDeviceTelemetry(result, cached?.telemetry ?? null, deviceId!) ?? result;
    },
    refetchInterval: ({ state }) => {
      const tele = state.data?.telemetry;
      return state.error ? 1000 : telemetryPollInterval(
        tele?.v3_normalized?.capturedAt ?? tele?.captured_at, tele?.received_at, state.dataUpdatedAt,
      );
    },
    retry:false, gcTime:0,
  });

  /* Rondes en coureurs van dit apparaat, ook zonder event. */
  const sandboxQuery = useQuery({
    queryKey: ["pitwall-test", "sandbox", deviceId, user?.id],
    enabled: Boolean(user) && Boolean(isSuperAdmin) && Boolean(deviceId),
    queryFn: async () => {
      const [{ data, error }, learning] = await Promise.all([
        readRpc("pitwall_sandbox_v1", { p_device_id: deviceId }),
        readRpc("pitwall_fuel_learning_v1", { p_device: deviceId }).catch(() => ({ data: null, error: true })),
      ]);
      if (error) throw error;
      return { ...(data as object), learningFuel: learning.error ? null : learning.data } as {
        learningFuel?: unknown;
        drivers?: { name: string }[];
        device?: { id?: string };
        v3_normalized?: { transportSessionId?: string | null };
        lap_samples?: { lap: number; seconds: number | null; driver: string | null }[];
        pace?: { fastest: number | null; median: number | null; count: number };
      };
    },
    refetchInterval: 5_000,
  });

  const coureurs = (() => {
    const laps = sandboxQuery.data?.lap_samples ?? [];
    const perRijder = new Map<string, { ronden: number; snelste: number | null }>();
    for (const r of laps) {
      const naam = r.driver ?? "Onbekend";
      const huidig = perRijder.get(naam) ?? { ronden: 0, snelste: null };
      huidig.ronden += 1;
      if (typeof r.seconds === "number" && (huidig.snelste == null || r.seconds < huidig.snelste)) {
        huidig.snelste = r.seconds;
      }
      perRijder.set(naam, huidig);
    }
    return [...perRijder.entries()].map(([naam, w]) => ({ naam, ...w }));
  })();

  const detail = user && isSuperAdmin && detailQuery.data?.device?.id === deviceId ? detailQuery.data : null;
  const updates = useFleetUpdates(isSuperAdmin ? user?.id : undefined);
  const update = deviceId ? updates?.get(deviceId) : undefined;
  const revoked = Boolean(detail?.device.revoked_at || detail?.device.device_status === "revoked");
  const denied = ingestDenied(detail?.health?.diagnostic_code, detail?.health?.client_last_ingest_http_status,
    detail?.health?.received_at, detail?.telemetry?.received_at);
  const paused = revoked || denied || updatePaused(update);
  const online = isOnline(detail);

  const v3: V3Normalized | null = useMemo(
    () => (detail?.telemetry?.v3_normalized as V3Normalized | null) ?? null,
    [detail],
  );
  const tele = detail?.telemetry;
  /* Bewezen bron: apparaat + sessie + fysieke auto + circuit. Een ontbrekend
   * veld in één poll is onbekend en erft de vorige bewezen waarde; alleen een
   * andere bekende waarde wisselt de sleutel en de bewaarde historie. */
  const source = useSourceIdentity(JSON.stringify(["device", user?.id ?? "", deviceId ?? ""]), sourceInputFromV3(v3, {
    session: tele?.session_id ?? null,
    car: tele?.car_id ?? null,
    trackConfig: tele?.track_config ?? null,
    trackName: tele?.track_name ?? null,
    driver: tele?.current_driver_id ?? null,
  }));
  const contextKey = source.key;
  const interrupted = denied || deviceHealthLost(detail?.health, tele?.received_at);
  const freshness = useTelemetryState({
    scope: JSON.stringify(["device", user?.id ?? "", deviceId ?? ""]), identity: contextKey, received:tele?.received_at,
    captured:v3?.capturedAt ?? tele?.captured_at,
    failed: Boolean(detailQuery.error) || interrupted, failedAt: interrupted ? detail?.health?.received_at : null,
    wrongSource: Boolean((detail?.device?.id && detail.device.id !== deviceId) || (tele?.device_id && tele.device_id !== deviceId)),
  });
  const en = useContext(LanguageContext)?.language === "en";
  const statusNote = en ? {
    source: "Different source — no advice.",
    error: "Connection interrupted — no advice.",
    invalid: "No valid current measurement — no advice.",
    waiting: "Waiting for a new measurement after the interruption.",
    stale: "No current telemetry — no advice.",
    delayed: `Telemetry delayed (${Math.floor(freshness.age / 1000)} s) — advice paused.`,
    live: "",
  }[freshness.status] : freshness.message;
  const live = Boolean(detail) && !paused && freshness.canDisplay;
  const pauseNotice = deviceId && detail && paused && (
    <section className="rounded-xl bg-black/30 p-4 text-sm text-gray-200">
      <strong>{detail.device.device_name}</strong>
      {denied && !revoked && update?.state !== "required" && <p role="status">{en ? "Telemetry rejected" : "Telemetrie geweigerd"}</p>}
      {revoked ? <p role="status">{en ? "Pairing revoked" : "Koppeling ingetrokken"}</p> : <UpdateNotice update={update} />}
    </section>
  );
  const canAdvise = live && freshness.canAdvise;
  const pitReady = canAdvise && online && detail?.health?.game_connected === true && detail.health.telemetry_available === true &&
    tele != null && tele.device_id === deviceId;
  const lossScope = pitReady
    ? pitLossScope(user?.id, tele.owner_user_id, v3, contextKey) : null;
  useLiveRowSizes(focus.shellRef, premium && detail ? contextKey : null, live, focusActive);

  const strategy = useMemo(() => deviceStrategyRow(live ? v3 : null), [v3, live]);
  const learnedFuel = resolveFuelLearning(sandboxQuery.error ? null : sandboxQuery.data?.learningFuel, live ? v3 : null, Date.now());
  const reference = useMemo(() => deviceReference(sandboxQuery.error ? null : sandboxQuery.data, deviceId, live ? v3 : null),
    [sandboxQuery.error, sandboxQuery.data, deviceId, live, v3]);
  const strategyAdvice = usePitwallStrategy({ strategy, v3: live ? v3 : null, ...reference,
    sourceKey: contextKey, nowMs: Date.now(), learnedFuelUpper: learnedFuel?.upper, learnedFuelVersion: learnedFuel?.modelVersion });
  // Een verversde strategierij is geen nieuw telemetrieframe. Zonder live feed
  // mag de band geen oude stop of tankinhoud blijven voorstellen.
  const effectiveAdvice = canAdvise ? strategyAdvice : withoutLiveTelemetry(strategyAdvice);

  // Het bandenbeeld komt uit de servermeting (ankers), niet uit de live payload:
  // alleen de RPC weet wat er bij de laatste stop gemeten is. Sinds v2 hangt dat
  // aan het apparaat in plaats van aan een gebonden race; bestaat v2 nog niet,
  // dan valt de loader terug op v1 zodat deze dev-pagina nooit stuk gaat.
  const eventId = ((detail?.endurance_event ?? {}) as Record<string, unknown>)["id"] as string | undefined;
  const teamId = ((detail?.endurance_team ?? {}) as Record<string, unknown>)["id"] as string | undefined;
  /* Model en dekking: de twee servervragen van het bandenblok, met de sleutel op
   * het apparaat. Event en team gaan mee in de fetch (v1-terugval), niet in de
   * sleutel — die zijn immers undefined tot de detail-RPC terug is. */
  const tyre = useTyreModel({
    client: supabase as unknown as TyreRpcClient,
    deviceId,
    eventId,
    teamId,
    enabled: Boolean(user) && Boolean(isSuperAdmin),
  });
  const tyreModel = tyre.estimate;
  // Graad C gaat bewust niet naar de beslissingsband: die zegt bij C "rondes
  // onbekend" terwijl v2 juist een bereik heeft. Zie `naarTyreEstimate`.
  const tyreEstimate: TyreEstimate | null = useMemo(() => naarTyreEstimate(tyreModel), [tyreModel]);
  const position = devicePosition(v3);
  const pace = devicePace(live ? v3 : null);
  const raceClock = deviceRaceClock(v3);
  const standings = useMemo(() => deriveStandings(live ? v3 : null, 40), [v3,live]);

  if (loading || rolesLoading) {
    return <div className="flex min-h-screen items-center justify-center bg-background" role="status"><span className="sr-only">Toegangsrechten laden…</span></div>;
  }
  if (!user) return <Navigate to="/auth?redirect=/admin/pitwall-test" replace />;
  if (!isSuperAdmin) {
    return (
      <div className="min-h-screen bg-background" data-no-translate>
        <Navbar />
        <main className="container mx-auto flex min-h-[60vh] flex-col items-center justify-center gap-4 px-4 pt-24 text-center">
          <Lock className="h-10 w-10 text-orange-400" />
          <h1 className="font-heading text-3xl font-black text-white">GEEN TOEGANG</h1>
          <p className="max-w-md text-sm text-gray-400">
            De Pitwall Test leest live SimHub telemetrie en is beperkt tot super-admin.
          </p>
        </main>
        <Footer />
      </div>
    );
  }

  const samplePoints = (sandboxQuery.data?.lap_samples ?? [])
    .filter((r) => typeof r.seconds === "number" && Number.isFinite(r.seconds) && r.seconds > 0)
    .slice()
    .sort((a, b) => a.lap - b.lap)
    .slice(-60)
    .map((r) => ({ lap: r.lap, seconds: r.seconds as number }));

  const sessionPace = sandboxQuery.data?.pace ?? null;
  const ownDriverName = v3?.identity?.currentDriverName ?? tele?.current_driver_name ?? tele?.driver_id ?? null;
  const ownCarName = tele?.car_name ?? v3?.identity?.carName ?? null;
  const trackLabel = deviceTrackLabel(v3, tele?.track_name) || "";
  const linkedTeamName = (detail?.endurance_team as Record<string, unknown> | null)?.["name"] as string | null | undefined;
  const dataGap = !live;
  const lastSeen = relTime(detail?.health?.received_at);

  /* Brok buiten het dashboard. Staat in beide weergaven op dezelfde plek in de
     boom (premium: binnen de focus-shell) en is dus ook in focus bereikbaar. */
  const archiveSection = (
    <section
      ref={archiveRef}
      tabIndex={-1}
      className="mt-4 rounded-xl border border-[#1D2431] bg-[#0B0D11] px-5 py-4"
      data-ptp-archive
      aria-label="Coureurs op dit apparaat"
    >
      <div className="mb-3 flex items-baseline justify-between gap-3">
        <h2 className="text-[11px] font-black uppercase tracking-widest text-gray-400">Coureurs op dit apparaat</h2>
        <span className="text-[11px] text-gray-500">
          {sandboxQuery.data?.pace?.count ?? 0} rondes vastgelegd
          {sandboxQuery.data?.pace?.fastest != null ? ` · snelste ${sandboxQuery.data.pace.fastest.toFixed(2)} s` : ""}
        </span>
      </div>
      {coureurs.length === 0 ? (
        <p className="text-sm text-gray-500">
          Nog niemand gereden in deze sessie. Zodra er een ronde wordt afgerond, verschijnt de coureur hier.
        </p>
      ) : (
        <ul className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {coureurs.map((c) => (
            <li key={c.naam} className="flex items-center justify-between rounded-xl border border-[#1D2431] bg-black/30 px-3 py-2">
              <span className="text-sm text-white">{c.naam}</span>
              <span className="text-xs text-gray-400">
                {c.ronden} rondes{c.snelste != null ? ` · ${c.snelste.toFixed(2)} s` : ""}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );

  return (
    <div
      className={premium ? "min-h-screen bg-[#07090c]" : "min-h-screen bg-background"}
      data-no-translate
      data-ptp-focus={focusActive ? "true" : undefined}
    >
      {!focusActive && <Navbar />}
      <main
        className={premium ? `ptp-shell${focusActive ? " ptp-shell--focus" : ""}` : "container mx-auto max-w-[1600px] px-4 py-6"}
        data-pitwall-test-premium={premium ? "true" : undefined}
      >
        {!premium && (
          <TestViewControls
            view={view}
            onView={chooseView}
            motionEnabled={motionEnabled}
            motionLocked={motionLocked}
            onMotion={toggleMotion}
            overridden={overridden}
          />
        )}

        {!premium && (
          <>
            {/* Header */}
            <section className="mb-4 flex flex-col gap-3 rounded-xl border border-[#1D2431] bg-[#0A0C10] px-5 py-4 md:flex-row md:items-center md:justify-between">
              <div className="flex items-center gap-3">
                <Cpu className="h-5 w-5 text-orange-300" />
                <div>
                  <p className="text-[10px] font-black uppercase tracking-[0.18em] text-orange-400">3SM · DEV tool</p>
                  <h1 className="font-heading text-xl font-black text-white">Pitwall Test — live device data</h1>
                  <p className="text-xs text-gray-400">Kies een geconnecte SimHub-profiel. De track wordt automatisch herkend; strategie-velden (pit-in, fuel-to-add) tonen “—” omdat die een gebonden raceRun vereisen.</p>
                </div>
              </div>
              <div className="flex items-center gap-2">
                {fleetQuery.isFetching && <RefreshCw className="h-3.5 w-3.5 animate-spin text-gray-500" />}
              </div>
            </section>

            <div className="grid gap-4 lg:grid-cols-[300px_1fr]">
              {/* ───── Device list (connected SimHub profiles) ───── */}
              <aside className="space-y-2">
                <h2 className="text-[11px] font-black uppercase tracking-widest text-gray-400">Gekoppelde SimHub profielen</h2>
                {fleetQuery.error && <p role="alert" className="text-sm text-red-300">Fleet laden mislukt.</p>}
                {!fleetQuery.error && fleetQuery.data?.length === 0 && (
                  <div className="flex flex-col items-center gap-2 rounded-xl border border-[#1D2431] bg-[#0B0D11] px-4 py-8 text-sm text-gray-500">
                    <Cable className="h-7 w-7 text-gray-600" />
                    <p>Geen gekoppelde apparaten</p>
                  </div>
                )}
                {fleetQuery.data?.map((row) => {
                  const rowUpdate = updates?.get(row.device_id);
                  const allowed = !updatePaused(rowUpdate) && !ingestDenied(row.diagnostic_code, null, row.health_received_at, row.telemetry_received_at);
                  const rowOnline = row.health_received_at ? Date.now() - Date.parse(row.health_received_at) <= ONLINE_WINDOW_MS : false;
                  const selected = row.device_id === deviceId;
                  return (
                    <button
                      key={row.device_id}
                      type="button"
                      onClick={() => setDeviceId(row.device_id)}
                      className={`w-full rounded-xl border px-3 py-2.5 text-left transition ${
                        selected
                          ? "border-orange-500/60 bg-orange-500/[0.07] ring-1 ring-orange-500/30"
                          : "border-[#1D2431] bg-[#0B0D11] hover:bg-white/[0.04]"
                      }`}
                    >
                      <div className="flex items-center gap-2">
                        <span className={`h-2 w-2 shrink-0 rounded-full ${rowOnline ? "bg-emerald-400" : "bg-gray-600"}`} />
                        <span className="min-w-0 truncate font-bold text-white">{row.device_name}</span>
                        <ChevronRight className={`ml-auto h-3.5 w-3.5 shrink-0 ${selected ? "text-orange-400" : "text-gray-600"}`} />
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10px] text-gray-400">
                        <span className="truncate">🏁 {rowOnline && allowed ? row.telemetry_track_name ?? "geen sessie" : "geen sessie"}</span>
                      </div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10px] text-gray-500">
                        <span className="font-mono">{rowUpdate?.installed ?? row.connector_version ?? "—"}</span>
                        <span className="h-2.5 w-px bg-white/10" />
                        <span className={rowOnline && row.game_connected ? "text-emerald-400" : ""}>
                          {devicePresenceLabel[devicePresence(rowOnline, row.game_connected)]}
                        </span>
                        {rowOnline && allowed && row.telemetry_driver_name && <span>· {row.telemetry_driver_name}</span>}
                      </div>
                      {!row.revoked_at && <UpdateNotice compact update={rowUpdate} />}
                    </button>
                  );
                })}
              </aside>

              {/* ───── Live view — hetzelfde raster als de endurance-pitwall ───── */}
              <section className="min-w-0">
                {!deviceId && (
                  <div className="flex flex-col items-center gap-3 rounded-xl border border-dashed border-[#1D2431] bg-[#0B0D11] px-6 py-16 text-sm text-gray-500">
                    <Cpu className="h-8 w-8 text-gray-600" />
                    <p>Selecteer een geconnecte SimHub-profiel links om de live pitwall te openen.</p>
                  </div>
                )}

                {deviceId && detailQuery.isFetching && !detail && (
                  <div className="flex items-center justify-center gap-2 py-20 text-sm text-gray-500">
                    <RefreshCw className="h-4 w-4 animate-spin" /> Device laden…
                  </div>
                )}

                {pauseNotice}
                {deviceId && detail && !paused && (
                  <div className="space-y-3 bg-[#07080A]" data-pitwall-mode="test">
                    <PitwallDashboard key={contextKey}
                      context={
                        <PitwallContextBar
                          eyebrow="3SM · Pitwall test"
                          title={detail.device.device_name}
                          state={live ? "live" : online ? "stale" : "offline"}
                          stateLabel={live ? "LIVE" : online ? "ONLINE — geen telemetrie" : "OFFLINE"}
                          stateDetail={
                            live
                              ? "1s polling"
                              : tele?.received_at
                                ? `laatste telemetrie ${relTime(tele.received_at)} · 1s polling`
                                : "nog geen telemetrie · 1s polling"
                          }
                          items={[
                            { label: "Circuit", value: trackLabel || "geen sessie" },
                            { label: "Connector", value: update?.installed ?? detail.health?.connector_version ?? "—" },
                            { label: "Laatst gezien", value: relTime(detail.health?.received_at) },
                            ...(linkedTeamName ? [{ label: "Team", value: linkedTeamName, tone: "accent" as const }] : []),
                          ]}
                          note={freshness.message || undefined}
                        />
                      }
                      kpi={<RaceTelemetryStrip contextKey={contextKey} v3={live ? v3 : null} live={live} />}
                      decision={<DecisionBand advice={{ ...effectiveAdvice, tyreEstimate: canAdvise ? tyreEstimate : null }}
                        live={live} capturedAt={v3?.capturedAt} currentDriver={v3?.identity?.currentDriverName} />}
                      track={<><LiveTrackPanel v3={live ? v3 : null} live={live} fallbackTrack={trackLabel || detail.device.device_name} /><OwnCarPanel driverName={ownDriverName} carName={ownCarName} teamName={null} carNumber={live ? v3?.opponents?.find(c => c.isPlayer)?.carNumber : null} completedLaps={live ? v3?.timing?.completedLaps : null} lastLapSeconds={live ? v3?.timing?.lastLapTimeSeconds ?? null : null} bestLapSeconds={live ? v3?.timing?.bestLapTimeSeconds ?? null : null} gapToLeaderSeconds={live ? v3?.position?.gapToLeaderSeconds ?? null : null} /></>}
                      timing={
                        <StandingsWidget contextKey={contextKey} v3={live ? v3 : null}
                          standings={standings}
                          ownCarLabel={ownCarName ?? detail.device.device_name}
                          ownCarNumber={null}
                          live={live}
                        />
                      }
                      notice={<>
                        <PitStopAnchor source={{ deviceId }} enabled showExample />
                        <PersonalPitLoss scope={lossScope} />
                      </>}
                      panels={[
                        <PacePanel paceSource={{deviceId}} v3={v3} live={live} key="pace" strategy={strategy} pace={pace} lapTimes={[]} points={samplePoints} />,
                        <MySessionPanel
                          key="session"
                          driverName={ownDriverName}
                          carName={ownCarName}
                          recordedLaps={sessionPace?.count ?? null}
                          fastestSeconds={sessionPace?.fastest ?? null}
                          medianSeconds={sessionPace?.median ?? null}
                        />,
                        <FuelPanel key="fuel" strategy={live ? strategy : null} advice={effectiveAdvice} currentLitres={v3?.fuel?.fuelLitres} />,
                        <VehicleTelemetryPanel key="tyres" v3={v3} live={live} tyreEstimate={canAdvise ? tyreEstimate : null} tyreModel={tyreModel} />,
                      ]}
                      extra={
                        <>
                          {/* Modelinformatie blijft: experimenteel bereik, niet beslissend. */}
                          <TyreModelPanel
                            estimate={tyreModel}
                            bron={tyre.bron}
                            coverage={tyre.coverage}
                            coverageLoading={tyre.coverageLoading}
                            coverageError={tyre.coverageError}
                            modelLoading={tyre.modelLoading}
                            v2Error={tyre.v2Error}
                          />
                          <RawTelemetryDetails value={v3} />
                          {detailQuery.isFetching && (
                            <p className="flex items-center gap-1.5 text-[10px] text-gray-500">
                              <RefreshCw className="h-3 w-3 animate-spin" /> Live telemetrie verfrist automatisch.
                            </p>
                          )}
                        </>
                      }
                    />
                  </div>
                )}
              </section>
            </div>
            {archiveSection}
          </>
        )}

        {premium && (
          <div
            ref={focus.shellRef}
            className="ptp-focus-shell"
            data-ptp-device-feed={live ? "live" : "waiting"}
            data-ptp-focus-shell={focusActive ? "true" : undefined}
            role={focusActive ? "region" : undefined}
            aria-label={focusActive ? "Pitwall focusweergave" : undefined}
            tabIndex={focusActive ? -1 : undefined}
          >
            <PremiumFocusBar
              active={focusActive}
              fullscreen={focus.fullscreen}
              message={focus.message}
              profilesOpen={dockOpen}
              deviceCount={fleetQuery.data?.length ?? 0}
              exitButtonRef={focus.exitButtonRef}
              onToggleProfiles={() => setDockOpen((open) => !open)}
              onShowArchive={showArchive}
              onToggleFullscreen={() => void focus.toggleFullscreen()}
              onExit={focus.exit}
            />

            <div
              className="ptp-focus-dock"
              id="ptp-focus-profiles"
              hidden={focusActive && !dockOpen}
            >
              <PremiumDeviceDock
                rows={fleetQuery.data}
                updates={updates}
                en={en}
                selectedId={deviceId}
                onSelect={setDeviceId}
                loading={fleetQuery.isLoading}
                error={Boolean(fleetQuery.error)}
                controls={
                  <TestViewControls
                    view={view}
                    onView={chooseView}
                    motionEnabled={motionEnabled}
                    motionLocked={motionLocked}
                    onMotion={toggleMotion}
                    overridden={overridden}
                    onEnterFocus={enterFocus}
                    focusActive={focusActive}
                  />
                }
              />
            </div>

            {!deviceId && (
              <div className="ptp-empty-state">
                <Cpu aria-hidden size={24} />
                <p>Kies hierboven een geconnecte SimHub-profiel om de premium pitwall te openen.</p>
              </div>
            )}

            {deviceId && detailQuery.isFetching && !detail && (
              <div className="ptp-empty-state">
                <RefreshCw className="animate-spin" aria-hidden size={20} />
                <p>Device laden…</p>
              </div>
            )}

            {pauseNotice}
            {deviceId && detail && !paused && (
              <PitwallPremiumView
                key={contextKey}
                detail={detail}
                deviceId={deviceId}
                live={live}
                online={online}
                v3={v3}
                trackLabel={trackLabel}
                ownDriverName={ownDriverName}
                ownCarName={ownCarName}
                linkedTeamName={linkedTeamName ?? null}
                standings={standings}
                strategy={strategy}
                strategyAdvice={effectiveAdvice}
                pace={pace}
                points={samplePoints}
                sessionPace={sessionPace}
                tyre={tyre}
                tyreEstimate={canAdvise ? tyreEstimate : null}
                motionEnabled={motionEnabled}
                contextKey={contextKey}
                gap={dataGap}
                lastSeen={lastSeen}
                pitDuration={
                  <>
                    {/* When the feed stops the benchmark is disabled. Reuse its
                        row rather than inserting a new row above the call. */}
                    {!live && statusNote && (
                      <p role="status" className="px-3 py-2 text-sm text-amber-300">{statusNote}</p>
                    )}
                    <PitDurationPanel
                      deviceId={deviceId}
                      enabled={pitReady}
                      load={readAdminPitVisits}
                      contextKey={contextKey}
                    />
                    <PersonalPitLoss scope={lossScope} />
                  </>
                }
              />
            )}

            {archiveSection}
          </div>
        )}
      </main>
      {!focusActive && <Footer />}
    </div>
  );
}