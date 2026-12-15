import { teamFuelComparison } from "./strategy/fuelVariants";
import { useTelemetryState } from "./telemetryState";
import { useState, useMemo, useRef, useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { sourceInputFromV3, telemetrySession, useSourceIdentity } from "./sourceIdentity";
import { fetchPitwallData, fetchPersonalFuelLearning } from "../repository/pitwallRepository";
import { resolveFuelLearning } from "./learning/fuelServing";
import type {
  PitwallStrategyRow, PitwallTimelineEvent, TeamOption,
  PitwallPositionData, PitwallPaceData, PitwallRaceClock,
  V3Normalized, PitwallPlannedStint, V3Opponent,
} from "./pitwallHelpers";
import { extractRaceClock } from "./pitwallHelpers";
import type { PitwallContext } from "./pitwallHelpers";
import { OpponentHistory } from "./opponentHistory";
import { snapshotIsOlder, type SnapshotOrder } from "./snapshotOrder";
import { traceSector } from "./sectorTrace";
import { resolvePitStopMeasurement } from "./strategy/pitStops";
import { parseTyreEstimate } from "./strategy/tyreGrade";

/* ==========================================================================
 * REAL MODE: uses get_pitwall_data() RPC.
 *
 * This RPC is SECURITY DEFINER — it checks own-team membership (via
 * endurance_team_members) or is_endurance_staff. It returns a combined
 * jsonb payload with telemetry, strategy, timeline, planned stints,
 * pace targets, and team info.
 *
 * The RPC was created by migration 20260904110000_pitwall_v1_read_rpc.sql.
 * ========================================================================== */

interface PitwallRpcResponse {
  team: {
    id: string;
    name: string | null;
    car_id: string | null;
    car_number: string | null;
  } | null;
  telemetry: Record<string, unknown> | null;
  v3_normalized: V3Normalized | null;
  opponent_trends?: Record<string, { closing_rate_s_per_min: number | null; sample_count: number; window_seconds: number }> | null;
  strategy: PitwallStrategyRow | null;
  /** Fase 1: waarom racegebonden blokken leeg zijn (zie pitwallContextNotice). */
  context?: PitwallContext | null;
  /** Laatste geldige verbruiksmetingen per ronde; nieuwste eerst. */
  fuel_samples?: Array<{
    lap: number;
    used: number | null;
    lap_time: number | null;
    captured_at?: string | null;
  }> | null;
  /** Bandenslijtage per ronde, vier hoeken; nieuwste eerst. */
  tyre_samples?: Array<{
    lap: number;
    lap_time: number | null;
    fuel: number | null;
    fl: number | null;
    fr: number | null;
    rl: number | null;
    rr: number | null;
    captured_at?: string | null;
  }> | null;
  /**
   * Het bandenbeeld uit `pitwall_tyre_estimate_v1` (S2), onder de sleutel
   * `tyre_estimate`. Optioneel: een oudere server stuurt het veld niet en dan is
   * het `null` — geen leeg object dat als meting leest.
   */
  tyre_estimate?: unknown;
  timeline: PitwallTimelineEvent[];
  /** Punt 9: gemeten pitlanetijd uit endurance_pit_stops; null zonder meting. */
  pit_loss?: {
    pitLaneSeconds: number | null;
    sampleCount: number;
    source: "measured" | "none" | string;
    lastStopAt: string | null;
  } | null;
  pit_lane_seconds?: number | null;
  planned_stints: PitwallPlannedStint[];
  pace_targets: Array<{
    user_id: string;
    average_lap_seconds: number;
    best_lap_seconds: number;
    valid_laps: number;
    source: string;
  }>;
  access: "staff" | "team_member";
}


/** Extract PitwallPositionData from V3 normalized telemetry */
function extractPosition(v3?: V3Normalized | null): PitwallPositionData | null {
  if (!v3?.position) return null;
  const p = v3.position;
  if (p.position == null && p.classPosition == null && p.gapToLeaderSeconds == null) return null;
  return {
    overallPosition: p.position ?? null,
    classPosition: p.classPosition ?? null,
    gapToLeaderSeconds: p.gapToLeaderSeconds ?? null,
  };
}

/** Extract PitwallPaceData from V3 normalized telemetry */
function extractPace(v3?: V3Normalized | null): PitwallPaceData | null {
  if (!v3?.timing) return null;
  const t = v3.timing;
  if (t.lastLapTimeSeconds == null && t.bestLapTimeSeconds == null) return null;
  return {
    lastLapSeconds: t.lastLapTimeSeconds ?? null,
    bestLapSeconds: t.bestLapTimeSeconds ?? null,
    stintAvgSeconds: null, /* Not available from V3 raw — requires calc */
    targetSeconds: null,   /* Requires pace target data from planner */
  };
}

/** Extract team list from RPC response */
function extractTeams(rpc: PitwallRpcResponse): TeamOption[] {
  const list: TeamOption[] = [];
  if (rpc.team) {
    list.push({ id: rpc.team.id, name: rpc.team.name ?? "Onbekend team" });
  }
  return list;
}

export function usePitwallData(eventId: string, initialTeamId: string | null, actorId = "") {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 3_000);
    return () => window.clearInterval(timer);
  }, []);
  const contextKey = `${eventId}:${actorId}`;
  const [selection, setSelection] = useState<{ contextKey: string; teamId: string | null } | null>(null);
  const selectedTeamId = selection?.contextKey === contextKey ? selection.teamId : initialTeamId;
  const setSelectedTeamId = (teamId: string | null) => setSelection({ contextKey, teamId });

  const rpcQuery = useQuery({
    queryKey: ["pitwall", "rpc", eventId, selectedTeamId, actorId],
    enabled: Boolean(eventId) && Boolean(selectedTeamId),
    refetchInterval: 1_000,
    retry: false,
    gcTime: 0,
    queryFn: async () => await fetchPitwallData(eventId, selectedTeamId!) as PitwallRpcResponse,
  });

  /**
   * Pollantwoorden kunnen in omgekeerde volgorde terugkomen. Houd het laatst
   * geaccepteerde antwoord per event/team vast en negeer een aantoonbaar ouder
   * antwoord; anders kan één trage request de al getoonde sectoren tijdelijk
   * terugzetten. Een contextwissel (ander team/event) start een nieuwe reeks.
   */
  const orderedRpc = useRef<{ context: string; data: PitwallRpcResponse } | null>(null);
  const rpcContext = JSON.stringify([actorId,eventId,selectedTeamId]);
  const row = rpcQuery.data?.strategy;
  const run = rpcQuery.data?.context?.race_run_id;
  const mismatch = Boolean((rpcQuery.data?.team?.id && rpcQuery.data.team.id !== selectedTeamId) ||
    (row?.team_id && row.team_id !== selectedTeamId) || (row?.event_id && row.event_id !== eventId) ||
    (run && row?.race_run_id && run !== row.race_run_id));
  const rawRpcData = mismatch ? undefined : rpcQuery.data;
  if (orderedRpc.current && orderedRpc.current.context !== rpcContext) orderedRpc.current = null;
  if (rawRpcData) {
    const previous = orderedRpc.current?.data ?? null;
    const asOrder = (value: PitwallRpcResponse | null): SnapshotOrder | null => value ? {
      sessionId: telemetrySession(value.telemetry?.session_id, value.v3_normalized?.transportSessionId),
      sequence: typeof value.telemetry?.sequence === "number" ? value.telemetry.sequence : null,
      capturedAt: typeof value.telemetry?.captured_at === "string"
        ? value.telemetry.captured_at
        : value.v3_normalized?.capturedAt ?? null,
    } : null;
    const receipt = (value: PitwallRpcResponse | null): number | null => {
      const iso = value?.telemetry?.received_at;
      const parsed = typeof iso === "string" ? Date.parse(iso) : NaN;
      return Number.isFinite(parsed) ? parsed : null;
    };
    const previousSession = telemetrySession(previous?.telemetry?.session_id, previous?.v3_normalized?.transportSessionId);
    const nextSession = telemetrySession(rawRpcData.telemetry?.session_id, rawRpcData.v3_normalized?.transportSessionId);
    // Een aantoonbaar nieuwe sessie is nieuwer, ook als de connectorklok
    // terugspringt. Binnen dezelfde sessie blijft de bestaande volgorde leidend;
    // de serverontvangsttijd is dan alleen een tiebreak tussen sessies.
    const sessionSwitch = previousSession != null && nextSession != null && previousSession !== nextSession;
    const previousReceipt = receipt(previous);
    const nextReceipt = receipt(rawRpcData);
    const older = previous != null && (sessionSwitch
      ? (previousReceipt != null && nextReceipt != null && nextReceipt < previousReceipt)
      : snapshotIsOlder(asOrder(previous), asOrder(rawRpcData)));
    if (older) {
      traceSector("stale_poll_ignored", {
        scope: rpcContext,
        detail: {
          previous_sequence: typeof previous?.telemetry?.sequence === "number" ? previous.telemetry.sequence : null,
          next_sequence: typeof rawRpcData.telemetry?.sequence === "number" ? rawRpcData.telemetry.sequence : null,
          session_switch: sessionSwitch,
        },
      });
    } else {
      orderedRpc.current = { context: rpcContext, data: rawRpcData };
      traceSector("snapshot_accepted", {
        scope: rpcContext,
        detail: {
          previous_sequence: typeof previous?.telemetry?.sequence === "number" ? previous.telemetry.sequence : null,
          next_sequence: typeof rawRpcData.telemetry?.sequence === "number" ? rawRpcData.telemetry.sequence : null,
          count: Array.isArray(rawRpcData.v3_normalized?.paceHistory?.cars) ? rawRpcData.v3_normalized.paceHistory.cars.length : 0,
        },
      });
    }
  }
  const candidate = orderedRpc.current?.data ?? null;
  const wrongSource = mismatch || Boolean(candidate?.team?.id && candidate.team.id !== selectedTeamId);
  const rpcData = wrongSource ? null : candidate;
  const v3 = rpcData?.v3_normalized ?? null;

  /* Identiteit is een aparte, korte hold: een ontbrekend veld in één poll is
   * "onbekend", geen wissel. De sleutel bewaart alleen bewezen historie; de
   * actuele strategie en metingen komen altijd uit dit frame en nooit uit de
   * vorige stand. */
  const source = useSourceIdentity(rpcContext, sourceInputFromV3(v3, {
    session: typeof rpcData?.telemetry?.session_id === "string" ? rpcData.telemetry.session_id : null,
    car: typeof rpcData?.team?.car_id === "string" ? rpcData.team.car_id : null,
  }));
  const sourceKey = source.key;

  // The team/event-bound RPC can return a fresh car without an active race.
  // Only the explicit telemetry-only view may bypass the race-context check.
  const context = rpcData?.context;
  const telemetryOnly = context?.view === "none" && !context.race_run_id &&
    (context.status === "inactive_run" || (context.status === "unlinked_telemetry" && !context.telemetry_run_id));
  const receivedAt = rpcData?.telemetry?.received_at;
  const telemetryState = useTelemetryState({scope:rpcContext,identity:sourceKey,received:receivedAt,
    captured:rpcData?.v3_normalized?.capturedAt ?? rpcData?.telemetry?.captured_at,
    failed:Boolean(rpcQuery.error),wrongSource: wrongSource || Boolean(!telemetryOnly && rpcData?.context && (
      rpcData.context.status !== "live" || (rpcData.context.view && rpcData.context.view !== "live") ||
      (rpcData.context.race_run_id && rpcData.context.telemetry_run_id !== rpcData.context.race_run_id)
    ))});
  const isLive = telemetryState.canDisplay;
  const canAdvise = telemetryState.canAdvise && !telemetryOnly;
  const loading = rpcQuery.isLoading;
  const error = rpcQuery.error;

  /* Extract data from RPC response */
  const strategy = telemetryOnly ? null : rpcData?.strategy ?? null;
  const events = telemetryOnly ? [] : rpcData?.timeline ?? [];
  const teams = rpcData ? extractTeams(rpcData) : [];
  // Optional learning must never delay or fail the existing telemetry query.
  const learningEnabled = Boolean(eventId && selectedTeamId && actorId && canAdvise && source.verified &&
    v3?.identity?.currentDriverId?.trim());
  const learningQuery = useQuery({
    // De persoonlijke reeks hangt aan de rijder; de voertuighistorie aan
    // sourceKey. Een korte leemte in het rijdersveld houdt de oude reeks,
    // een bewezen andere rijder start een nieuwe query.
    queryKey: ["pitwall", "personal-fuel", eventId, selectedTeamId, actorId, sourceKey, source.driverKey],
    enabled: learningEnabled,
    queryFn: () => fetchPersonalFuelLearning(eventId, selectedTeamId!),
    refetchInterval: 5_000,
    retry: false,
    staleTime: 0,
    gcTime: 0,
  });
  const learnedFuel = resolveFuelLearning(
    learningEnabled && !learningQuery.error ? learningQuery.data : null,
    isLive ? v3 : null,
    now,
  );
  const position = extractPosition(v3);
  const pace = extractPace(v3);
  const raceClock = extractRaceClock(v3);
  const plannedStints = telemetryOnly ? [] : rpcData?.planned_stints ?? [];

  /* S4: het bandenbeeld met zijn graad. De RPC levert één jsonb-blok; wat er
   * niet in staat wordt niet verzonnen. Ontbreekt het blok, dan valt de motor
   * terug op de live reeks (`clientTyreEstimate`) met dezelfde vorm en een
   * voorzichtiger graad. */
  const tyreEstimate = useMemo(() => parseTyreEstimate(rpcData?.tyre_estimate), [rpcData]);

  /* Punt 9: de gemeten tijd in de pitstraat. De server meet uit de opgeslagen
   * stops; alleen als die niets heeft leiden we het hier uit de tijdlijn af.
   * Zonder in_pit_lane-vlaggen blijft dit null — geen schatting. */
  const pitStopMeasurement = useMemo(() => resolvePitStopMeasurement(rpcData), [rpcData]);

  /** 0.4.2: opponents from the V3 normalized snapshot (connected + player rows). */
  const opponents: V3Opponent[] = useMemo(() => {
    const list = v3?.opponents;
    return Array.isArray(list) ? list : [];
  }, [v3]);

  /** 0.4.3: server-derived opponent trends (production source of truth).
 *  get_pitwall_data.opponent_trends comes from the server-side sampled history.
 *  Client-side OpponentHistory is retained DEV-only for diagnostics (never the
 *  production authority). Two competing live trend sources are avoided. */
  const history = useMemo(() => import.meta.env.DEV && sourceKey ? new OpponentHistory() : null, [sourceKey]);
  const trends: Record<string, number | null> = useMemo(() => {
    // Production: consume server-derived trends when present.
    const server = rpcData?.opponent_trends;
    if (server && Object.keys(server).length > 0) {
      const map: Record<string, number | null> = {};
      for (const id of Object.keys(server)) map[id] = server[id]?.closing_rate_s_per_min ?? null;
      return map;
    }
    // DEV-only: browser-local sampled history as a diagnostics fallback.
    if (history && isLive) {
      const now = Date.now() / 1000;
      history.record(opponents, now);
      const map: Record<string, number | null> = {};
      for (const o of opponents) if (o.id) map[o.id] = history.trendFor(o.id);
      return map;
    }
    // Production without server trends yet => no trend (null).
    return {};
  }, [rpcData, opponents, history, isLive]);

  /* Derive alert conditions from strategy data */
  const alerts = useMemo(() => {
    const list: Array<{ severity: "high" | "medium" | "info"; message: string }> = [];
    if (!isLive) return [{ severity: "medium" as const, message: "Geen actuele telemetrie — controleer de verbinding; eerdere waarden kunnen verouderd zijn." }];
    if (!strategy) return list;

    // The decision band is the only source of pit timing.
    if (strategy.strategy_status === "low_sample") {
      list.push({ severity: "info", message: "Strategie: weinig data" });
    }
    if (strategy.strategy_status === "insufficient_data") {
      list.push({ severity: "medium", message: "Strategie: onvoldoende data" });
    }

    return list;
  }, [strategy, isLive]);

  return {
    telemetryState: { ...telemetryState, canAdvise }, sourceKey, canAdvise,
    now: new Date(now).toISOString(),
    strategy,
    events,
    teams,
    alerts,
    loading,
    error,
    selectedTeamId,
    setSelectedTeamId,
    position,
    pace,
    raceClock,
    plannedStints,
    opponents,
    trends,
    v3,
    /* Fase 1: het contextblok van de server. Zonder deze regel komt het nooit
     * bij PitwallTab aan en zwijgt de melding altijd — de helper- en
     * componenttests zouden dan groen blijven terwijl de keten stuk is. */
    context: rpcData?.context ?? null,
    isLive,
    tyreEstimate: telemetryOnly ? null : tyreEstimate,
    learnedFuelUpper: learnedFuel?.upper ?? null,
    learnedFuelVersion: learnedFuel?.modelVersion ?? null,
    // No stint, driver or interval evidence in this RPC. Comparisons only.
    fuelSamples: canAdvise ? teamFuelComparison(rpcData?.fuel_samples, v3?.timing?.completedLaps, Date.parse(v3?.capturedAt ?? "")) : [],
    pitStopMeasurement,
    pitLaneSeconds: pitStopMeasurement.pitLaneSeconds,
  };
}