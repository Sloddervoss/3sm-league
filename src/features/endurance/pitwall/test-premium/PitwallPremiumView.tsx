import { useMemo, type ReactNode } from "react";
import { ChevronDown, FlaskConical } from "lucide-react";
import type { SimHubDeviceDetail } from "@/features/control-room/connectors/types";
import type { V3Normalized, PitwallPaceData, PitwallStrategyRow } from "../pitwallHelpers";
import type { StandingsDerivation } from "../standings";
import type { Advice } from "../strategy/types";
import type { TyreEstimate } from "../strategy/tyreGrade";
import type { useTyreModel } from "../useTyreModel";
import { RaceTelemetryStrip } from "../RaceTelemetryStrip";
import { DecisionBand } from "../DecisionBand";
import { PremiumCircuitPanel } from "./PremiumCircuitPanel";
import { OwnCarPanel } from "../OwnCarPanel";
import { PacePanel } from "../PacePanel";
import { MySessionPanel } from "../MySessionPanel";
import { FuelPanel } from "../FuelPanel";
import { VehicleTelemetryPanel } from "../VehicleTelemetryPanel";
import { TyreModelPanel } from "../TyreModelPanel";
import { RawTelemetryDetails } from "../RawTelemetryDetails";
import { PitStopAnchor } from "../PitStopAnchor";
import type { PacePoint } from "../PaceGraph";
import { trackSectorCount } from "../paceSeries";
import { PremiumMasthead } from "./PremiumMasthead";
import { PremiumTimingPanel } from "./PremiumTimingPanel";
import { useSectorLayoutCount } from "./useSectorLayout";
import "./testPremium.css";
import "./premiumFocus.css";
// Leesbaarheidsondergrens; staat na de bestaande lagen zodat dezelfde
// selectors winnen zonder de oorspronkelijke opmaak te herschrijven.
import "./pitwallReadability.css";
import "../pitwallScreen.css";
// Structuur- en copyopruiming; staat na de leesbaarheidslaag, verandert geen
// query, sortering, autorisatie of berekening.
import "./premiumClean.css";

type TyreState = ReturnType<typeof useTyreModel>;

export interface PitwallPremiumViewProps {
  detail: SimHubDeviceDetail;
  deviceId: string;
  live: boolean;
  statusNote?: string;
  online: boolean;
  v3: V3Normalized | null;
  trackLabel: string;
  ownDriverName: string | null;
  ownCarName: string | null;
  linkedTeamName: string | null;
  standings: StandingsDerivation;
  strategy: PitwallStrategyRow | null;
  strategyAdvice: Advice;
  pace: PitwallPaceData | null;
  points: PacePoint[];
  sessionPace: { fastest: number | null; median: number | null; count: number } | null;
  tyre: TyreState;
  tyreEstimate: TyreEstimate | null;
  motionEnabled: boolean;
  refreshing?: boolean;
  contextKey: string;
  gap: boolean;
  lastSeen: string;
  /**
   * Publieke meekijkstand. Dezelfde premiumindeling, maar zonder rondes-archief,
   * pitbevestiging, bandenmodel of ruwe telemetrie. Die blokken hangen aan
   * owner-only queries/mutaties en horen niet op een gedeelde link.
   */
  readOnly?: boolean;
  /** Koplabel; de testroute laat de bestaande tekst staan. */
  tag?: string;
  /** Alleen Mijn Pitwall: persoonlijke, gemeten pitduur. Nooit op een share. */
  pitDuration?: ReactNode;
}

/**
 * Test-only premium schil. De pagina levert uitsluitend bestaande, echte data;
 * dit component verandert geen query, sortering, autorisatie of berekening.
 *
 * De indeling is opzettelijk anders dan de klassieke testweergave: apparaatkeuze
 * staat als compacte dock boven het dashboard, de contextkop is één strook, de
 * timing krijgt de breedte en de pitbevestiging staat naast de baan in plaats
 * van als lege volle breedte eronder.
 */
export function PitwallPremiumView({
  detail,
  deviceId,
  live,
  statusNote,
  online,
  v3,
  trackLabel,
  ownDriverName,
  ownCarName,
  linkedTeamName,
  standings,
  strategy,
  strategyAdvice,
  pace,
  points,
  sessionPace,
  tyre,
  tyreEstimate,
  motionEnabled,
  refreshing = false,
  contextKey,
  gap,
  lastSeen,
  readOnly = false,
  tag = "PITWALL TEST",
  pitDuration,
}: PitwallPremiumViewProps) {
  // Driver names, online state and metric freshness must not reshape this layout.
  const sectorContext = JSON.stringify([
    deviceId,
    v3?.transportSessionId ?? detail.device.last_session_id ?? '',
    v3?.identity?.trackId ?? v3?.identity?.trackName ?? trackLabel,
    v3?.identity?.trackConfig ?? '',
  ]);
  const sectorCount = useSectorLayoutCount(sectorContext, trackSectorCount(v3));
  const deviceSource = useMemo(() => ({ deviceId }), [deviceId]);
  const state = live ? "live" : online ? "stale" : "offline";
  const telemetryAge = (() => {
    const iso = detail.telemetry?.received_at;
    if (!iso) return null;
    const t = Date.parse(iso);
    if (!live || !Number.isFinite(t) || t > Date.now()) return null;
    const s = Math.max(0, Math.round((Date.now() - t) / 1000));
    if (s < 5) return "nu";
    if (s < 60) return `${s}s geleden`;
    const m = Math.round(s / 60);
    if (m < 60) return `${m}m geleden`;
    return `${Math.round(m / 60)}u geleden`;
  })();

  const panel = (slot: string, body: ReactNode) => (
    <div className="ptp-panel-wrap" data-ptp-panel={slot}>
      {body}
    </div>
  );

  return (
    <div className="ptp-root" data-pitwall-test-premium="true" data-motion={motionEnabled ? "on" : "off"}>
      {statusNote && <p role="status" className="px-3 py-2 text-sm text-amber-300">{statusNote}</p>}
      {/* Zonder live telemetrie geen bandenbeeld uit een oude meting naast een
          "geen advies"-beslissing. De band komt uit dezelfde live staat. */}
      <DecisionBand advice={{ ...strategyAdvice, tyreEstimate: live ? tyreEstimate : null }}
        live={live} capturedAt={v3?.capturedAt} currentDriver={v3?.identity?.currentDriverName} />

      <PremiumMasthead
        deviceName={detail.device.device_name}
        trackLabel={trackLabel}
        driverName={ownDriverName}
        carName={ownCarName}
        teamName={linkedTeamName}
        carNumber={live ? v3?.opponents?.find((c) => c.isPlayer)?.carNumber ?? null : null}
        connector={detail.health?.connector_version ?? null}
        lastSeen={lastSeen}
        telemetryAge={telemetryAge}
        state={state}
        sectorCount={sectorCount}
        refreshing={refreshing}
        tag={tag}
      />

      <div className="ptp-kpi" data-ptp-sectors={sectorCount > 0 ? "known" : "unknown"}>
        <RaceTelemetryStrip v3={v3} live={live} showClassPosition={false} sectorCountOverride={sectorCount} stableLayout contextKey={contextKey} />
      </div>

      {/* De gemeten pitduur is een aparte, bruto laatste-stop-benchmark. Hij
          wordt nooit bij het model opgeteld en vervangt de modeltransit niet. */}
      {!readOnly && pitDuration && (
        <div className="ptp-pit-benchmark" data-pit-strategy-benchmark="gross">
          {pitDuration}
        </div>
      )}

      <div className="ptp-main" data-pitwall-row="track-timing">
        <div className="ptp-track-col" data-pitwall-col="track">
          <PremiumCircuitPanel v3={live ? v3 : null} live={live} fallbackTrack={trackLabel || detail.device.device_name} />
          <OwnCarPanel
            driverName={ownDriverName}
            carName={ownCarName}
            teamName={null}
            carNumber={live ? v3?.opponents?.find((c) => c.isPlayer)?.carNumber ?? null : null}
            completedLaps={live ? v3?.timing?.completedLaps ?? null : null}
            lastLapSeconds={live ? v3?.timing?.lastLapTimeSeconds ?? null : null}
            bestLapSeconds={live ? v3?.timing?.bestLapTimeSeconds ?? null : null}
            gapToLeaderSeconds={live ? v3?.position?.gapToLeaderSeconds ?? null : null}
          />
        </div>

        <div className="ptp-timing-col" data-pitwall-col="timing">
          <PremiumTimingPanel
            v3={v3}
            standings={standings}
            ownCarLabel={ownCarName}
            ownCarNumber={live ? v3?.opponents?.find((c) => c.isPlayer)?.carNumber ?? null : null}
            live={live}
            contextKey={contextKey}
            gap={gap || !live}
            motionEnabled={motionEnabled}
            layoutSectorCount={sectorCount}
          />
        </div>
      </div>

      <div className="ptp-panels" data-pitwall-row="panels" data-ptp-panel-count={readOnly ? 4 : 5}>
        {panel(
          "pace",
          <PacePanel
            paceSource={readOnly ? undefined : deviceSource}
            v3={v3}
            live={live}
            strategy={strategy}
            pace={pace}
            lapTimes={[]}
            points={points}
          />,
        )}
        {panel(
          "my-session",
          <MySessionPanel
            driverName={ownDriverName}
            carName={ownCarName}
            recordedLaps={sessionPace?.count ?? null}
            fastestSeconds={sessionPace?.fastest ?? null}
            medianSeconds={sessionPace?.median ?? null}
          />,
        )}
        {panel("fuel", <FuelPanel strategy={live ? strategy : null} advice={strategyAdvice} currentLitres={v3?.fuel?.fuelLitres} />)}
        {panel(
          "tyres",
          <VehicleTelemetryPanel v3={v3} live={live} tyreEstimate={tyreEstimate} tyreModel={tyre.estimate} />,
        )}
        {!readOnly &&
          panel("pitstop", <PitStopAnchor source={deviceSource} enabled showExample />)}
      </div>

      {!readOnly && (
        <details className="ptp-more" data-pitwall-more="true">
          <summary>
            <span>
              <FlaskConical aria-hidden size={14} /> Meer analyse
            </span>
            <ChevronDown aria-hidden size={15} />
          </summary>
          <div className="ptp-more-body">
            <TyreModelPanel
              estimate={tyre.estimate}
              bron={tyre.bron}
              coverage={tyre.coverage}
              coverageLoading={tyre.coverageLoading}
              coverageError={tyre.coverageError}
              modelLoading={tyre.modelLoading}
              v2Error={tyre.v2Error}
            />
            <RawTelemetryDetails value={v3} />
            <p className="ptp-footnote">Live telemetrie verfrist automatisch.</p>
          </div>
        </details>
      )}
    </div>
  );
}