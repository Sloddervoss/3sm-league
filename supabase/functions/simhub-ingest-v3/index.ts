import { createClient } from "https://esm.sh/@supabase/supabase-js@2.110.7";
import { assertAllowedOrigin, consumeEdgeRateLimit, deviceToken, jsonResponse, readBoundedJson, sha256Hex } from "../_shared/simhub.ts";
import { selfRatingAck } from "./selfRating.ts";
import { pitVisitCapability } from "./pitVisitCapability.ts";
import { privateWearEvidence, wearReady } from "./wearEvidenceV1.ts";
import { tyreLayouts } from "./tyreLayouts.generated.ts";
import { resolveTelemetryContext } from "./context.ts";
import type { TelemetryContextClient } from "./context.ts";
import { tyreObservationTiming } from "../_shared/tyreObservation.ts";
import {
  MaxMeasurementBatchBytes,
  measurementBatchBytes,
} from "../_shared/simhubExtensions.ts";
import {
  afterAggregatesSuccess,
  afterMissingFunction,
  aggregateBatch,
  capabilityStatus,
  initialCapability,
  isMissingFunctionError,
  markSeriesOverBudget,
  mergeMeasurementAck,
  persistArguments,
  shouldAttemptAggregates,
  snapshotDto,
} from "../_shared/simhubAggregates.ts";
import {
  afterObservationProbe,
  initialObservationCapability,
  observationCaptureMode,
  probeLineV1,
  probeObservationV1,
  shouldProbeObservation,
} from "./observationCapability.ts";
import { readPersistedObservationPolicy, resolveObservationPolicy, observationUpgradeMetadata } from "../_shared/observationPolicyV1.ts";

declare const Deno: {
  env: { get(name: string): string | undefined };
  serve(handler: (request: Request) => Response | Promise<Response>): void;
};

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const service = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, { auth: { persistSession: false } });

// Adapt the fixed SDK's thenables at the boundary rather than structurally
// expanding its generic client into the context resolver's small read port.
const contextClient: TelemetryContextClient = {
  from: (table) => ({
    select: (columns) => ({
      eq: (column, value) => ({
        maybeSingle: async (): Promise<{ data: unknown; error: unknown }> => {
          const { data, error } = await service.from(table).select(columns).eq(column, value).maybeSingle();
          if (data && !("minimum" in data)) return { data: null, error: "missing_policy" };
          return { data, error };
        },
      }),
    }),
  }),
  rpc: async (fn, args): Promise<{ data: unknown; error: unknown }> => {
    const { data, error } = await service.rpc(fn, args);
    return { data, error };
  },
};

/**
 * Heeft de database de acht-argumentversie van simhub_persist_v3?
 *
 * Deze toestand leeft per isolate en begint op "ja". Krijgt de RPC
 * 42883/PGRST202 terug (de migratie is nog niet toegepast, of is teruggedraaid),
 * dan gaat hetzelfde frame opnieuw weg met alleen de basisargumenten. Anders dan
 * voor 0.7.2.0 is dat geen permanente vlag meer: na AggregatesRetryMs wordt het
 * opnieuw geprobeerd, en de toestand staat in elk antwoord (`aggregates`). Eén
 * schema-cachefout mag de aggregaten niet voor de levensduur van dit isolate
 * uitschakelen.
 */
let aggregatesCapability = initialCapability(0);

/**
 * T13-S1. De observation-capture staat standaard UIT. Activeren vereist de
 * env-vlag én een database die de hele package heeft (probe). De client kan
 * dit nooit zetten: het is geen payloadveld.
 */
const OBSERVATION_V1_ENABLED = (Deno.env.get("SIMHUB_OBSERVATION_V1_ENABLED") ?? "")
  .trim()
  .toLowerCase() === "true";
const TYRE_SHADOW_SESSIONS_V2 = Deno.env.get("TYRE_SHADOW_SESSIONS_V2") === "true";
let observationCapability = initialObservationCapability();

const PIT_VISITS_ENABLED = Deno.env.get("SIMHUB_PIT_VISITS_V1_ENABLED") === "true";
const PIT_FACTS_ENABLED = Deno.env.get("SIMHUB_PIT_FACTS_V1_ENABLED") === "true";
const LINE_V1_ENABLED = Deno.env.get("SIMHUB_LINE_V1_ENABLED") === "true";
const WEAR_ENABLED = Deno.env.get("SIMHUB_WEAR_EVIDENCE_V1_ENABLED") === "true";

const clientAddress = (request: Request): string => (
  request.headers.get("cf-connecting-ip")
  || request.headers.get("x-forwarded-for")?.split(",")[0]?.trim()
  || "unknown"
);

Deno.serve(async (request) => {
  const started = performance.now();
  if (request.method === "OPTIONS") return jsonResponse(request, { ok: true });
  if (request.method !== "POST") return jsonResponse(request, { error: "method_not_allowed" }, 405);

  try {
    if (!SUPABASE_URL || !SERVICE_ROLE_KEY) throw new Error("server_not_configured");
    assertAllowedOrigin(request);

    // Auth gate: Bearer token
    const token = deviceToken(request);
    if (!token) return jsonResponse(request, { error: "invalid_device" }, 401);

    // Rate limit by client address
    const addressAllowed = await consumeEdgeRateLimit(`ingest-v3-address:${clientAddress(request)}`, 600, 60 * 1000);
    if (!addressAllowed) return jsonResponse(request, { error: "rate_limited" }, 429);

    // Read and parse raw body
    const rawBody = await readBoundedJson(request);
    const root = rawBody as Record<string, unknown>;
    const version = root?.protocolVersion;

    // V1/V2 dispatch to existing production handler path
    if (version === 1 || version === 2) {
      // Reuse the existing simhub-ingest handler's 15-param RPC
      const envelope = (await import("../_shared/simhub.ts")).parseTelemetryEnvelope(rawBody);
      const { data, error } = await service.rpc("simhub_ingest_snapshot", {
        p_token_hash: await sha256Hex(token),
        p_session_id: envelope.race.sessionId,
        p_sequence: envelope.sequence,
        p_captured_at: envelope.capturedAt,
        p_connector_id: envelope.source.connectorId,
        p_simhub_version: envelope.source.simHubVersion,
        p_game: envelope.source.game,
        p_telemetry: envelope.telemetry,
        p_driver_id: envelope.race.driverId,
        p_current_driver_id: envelope.race.currentDriverId,
        p_current_driver_name: envelope.race.currentDriverName,
        p_car_id: envelope.race.carId,
        p_car_name: envelope.race.carName,
        p_track_name: envelope.race.trackName,
        p_track_config: envelope.race.trackConfig,
      });
      if (error) throw error;
      const result = data?.[0];
      if (!result) throw new Error("empty_ingest_result");
      if (result.result === "invalid_device") return jsonResponse(request, { error: "invalid_device" }, 401);
      if (result.result === "rate_limited") return jsonResponse(request, { error: "rate_limited" }, 429);
      if (result.result === "session_limit") return jsonResponse(request, { error: "device_session_limit" }, 409);
      if (result.result === "replayed") return jsonResponse(request, { error: "replayed" }, 409);
      if (result.result !== "accepted") return jsonResponse(request, { error: result.result }, 400);
      return jsonResponse(request, { accepted: true, receivedAt: result.received_at }, 202);
    }

    // V3 dispatch via context resolution + Phase E persistence
    if (version === 3) {
      // De probe staat vóór het parsen: zonder bewezen ontvanger wordt een rij
      // met `observation` expliciet afgekeurd in plaats van stil gestript.
      if (OBSERVATION_V1_ENABLED && shouldProbeObservation(observationCapability, Date.now())) {
        const available = await probeObservationV1(async (fn, args) => {
          const { data, error } = await service.rpc(fn, args);
          return { data, error };
        });
        observationCapability = afterObservationProbe(available, Date.now());
        if (!available) {
          console.warn(
            "simhub-ingest-v3 observation capture unavailable; observation rows are rejected",
          );
        }
      }
      const observationMode = observationCaptureMode(OBSERVATION_V1_ENABLED, observationCapability);
      // Keep private fields out of normalization, unknown-key logs and team history.
      const { selfRatingProbe, selfRating } = root;
      delete root.selfRatingProbe;
      delete root.selfRating;
      delete root.selfRatingUserId; // response-only; ignore forged input
      const context = await resolveTelemetryContext(token, rawBody, contextClient, sha256Hex, {
        observationCapture: observationMode,
      });

      if (context.result === "invalid_device") return jsonResponse(request, { error: "invalid_device" }, 401);
      if (context.result === "revoked") return jsonResponse(request, { error: "invalid_device" }, 401);
      if (context.result === "unsupported_version") return jsonResponse(request, { error: "invalid_payload" }, 422);
      if (context.result === "invalid_payload") return jsonResponse(request, { error: "invalid_payload" }, 422);
      if (context.result === "not_bound") return jsonResponse(request, { error: context.result }, 403);
      if (context.result === "not_authority") return jsonResponse(request, { error: context.result }, 403);

      if (context.result === "version_check_unavailable") return jsonResponse(request, { error: context.result }, 503);
      if (context.result === "connector_update_required") return jsonResponse(request, { error: context.result }, 403);

      // Transactionality, write-time authority, source baselines and all event
      // writes live in the service-role-only database RPC; Edge makes one call.
      //
      // De snapshot krijgt een KERN-DTO: de meetserie gaat als aparte parameters
      // mee en hoort niet in simhub_telemetry_latest.v3_normalized, want die
      // snapshot is browserleesbaar. De database heeft daarnaast een trigger die
      // de sleutels alsnog verwijdert (tweede wachter).
      const tokenHash = await sha256Hex(token);
      const baseArguments = {
        p_token_hash: tokenHash,
        p_session_id: context.normalized!.transportSessionId,
        p_sequence: context.normalized!.sequence,
        p_captured_at: context.normalized!.capturedAt,
        // Compose only after parsing/context validation. Never spread raw body
        // intent/owner fields into this service-role-only SQL request.
        p_v3_normalized: {
          ...snapshotDto(context.normalized!),
          observationPolicyRequested: observationMode === "on",
        },
      };
      // 0.7.2.0: de meetreeksen gaan als aparte parameters mee — alleen als er
      // iets te sturen is én de database de signatuur (nog) lijkt te hebben.
      const batch = aggregateBatch(context.normalized!);
      // Bytebudget op BATCH-niveau (review 2, punt 7). Het aantal is geen
      // grens: twintig rijen met maximaal bewijs kunnen samen meer zijn dan de
      // HTTP-body toestaat. Te groot betekent: de meetserie gaat niet mee, de
      // core-telemetrie wel, en de client ziet `payload_too_large` per reeks.
      const batchBytes = measurementBatchBytes(
        context.normalized!.measurementEvents ?? null,
        context.normalized!.lapSummaries ?? null,
      );
      const batchOverBudget = batch !== null && batchBytes > MaxMeasurementBatchBytes;
      const batchToSend = batchOverBudget ? null : batch;
      const now = Date.now();
      const attemptAggregates = batchToSend !== null && shouldAttemptAggregates(aggregatesCapability, now);
      let { data, error } = await service.rpc(
        "simhub_persist_v3",
        persistArguments(baseArguments, batchToSend, attemptAggregates),
      );
      let aggregatesStored = attemptAggregates;
      if (error && batchToSend && isMissingFunctionError(error)) {
        // De database kent de acht-argumentversie niet. Terugvallen en de
        // toestand met tijdstip onthouden, zodat er na de TTL een herprobe komt.
        aggregatesCapability = afterMissingFunction(Date.now());
        aggregatesStored = false;
        console.warn(
          "simhub_persist_v3 zonder meetreeksen: database heeft de 0.7.2.0-signatuur niet",
          JSON.stringify({ events: batchToSend.events.length, laps: batchToSend.laps.length }),
        );
        ({ data, error } = await service.rpc("simhub_persist_v3", baseArguments));
      } else if (!error && attemptAggregates) {
        aggregatesCapability = afterAggregatesSuccess(Date.now());
      }
      if (error) throw error;
      const row = Array.isArray(data) ? data[0] : data;
      const result = row?.result;
      // Het antwoord per rij. Bij een afgekeurd frame is er niets opgeslagen en
      // dat zegt het rapport met zoveel woorden.
      const measurements = mergeMeasurementAck(
        context.normalized?.measurementReport ?? null,
        row?.measurement_ack,
        batchToSend === null ? !batchOverBudget : aggregatesStored && result === "accepted",
      );
      if (batchOverBudget) {
        // Zichtbaar per reeks, met de maat erbij in de log. Nooit stil.
        markSeriesOverBudget(measurements, context.normalized?.measurementReport ?? null);
        console.warn("simhub-ingest-v3 meetbatch boven bytebudget", JSON.stringify({
          batchBytes, limitBytes: MaxMeasurementBatchBytes,
        }));
      }
      const aggregateStatus = capabilityStatus(aggregatesCapability, Date.now());

      if (result === "not_authority" || result === "not_bound" || result === "not_registered") {
        return jsonResponse(request, { error: result, measurements, aggregates: aggregateStatus }, 403);
      }
      if (result === "invalid_device" || result === "revoked") {
        return jsonResponse(request, { error: "invalid_device", measurements, aggregates: aggregateStatus }, 401);
      }
      if (result === "replayed") {
        return jsonResponse(request, { error: "replayed", measurements, aggregates: aggregateStatus }, 409);
      }
      // Een vol sessieregister is een throttle-toestand, geen serverfout. Zonder
      // deze twee regels belandde session_limit op de generieke 500 hieronder en
      // leek de plugin kapot terwijl hij alleen zijn sessieplafond raakte.
      if (result === "session_limit") {
        return jsonResponse(request, { error: "device_session_limit", measurements, aggregates: aggregateStatus }, 409);
      }
      if (result === "rate_limited") {
        return jsonResponse(request, { error: "rate_limited", measurements, aggregates: aggregateStatus }, 429);
      }
      if (result === "invalid_payload") {
        return jsonResponse(request, { error: result, measurements, aggregates: aggregateStatus }, 422);
      }
      if (result !== "accepted") {
        return jsonResponse(request, { error: "internal_error", measurements, aggregates: aggregateStatus }, 500);
      }

      const pendingRating = selfRatingAck(context, root.source, selfRatingProbe, selfRating,
        (args, signal) => service.rpc("simhub_self_rating", args).abortSignal(signal));
      const canCaptureWear = () => WEAR_ENABLED && observationMode === "on" &&
        wearReady(row, context.normalized!.capturedAt, context.deviceId, context.ownerUserId, observationCapability, started);

      // S2E5: het identity-scoped policyfeit komt nu mee in het resultaat van
      // de persist-RPC hierboven — dezelfde service-role-transactie, dezelfde
      // gevalideerde tokenhash. Er is dus geen tweede hop meer op dit pad.
      // Alleen als de database de additieve kolom niet kent (oudere database
      // zonder de migratie) valt dit terug op de bestaande begrensde lookup,
      // zodat de uitrolvolgorde niet fragiel is. `null` in het veld betekent
      // fail-closed: dan publiceren we niets en doen we géén tweede hop.
      const pendingPolicy = resolveObservationPolicy(
        observationMode,
        row,
        tokenHash,
        (fn, args) => service.rpc(fn, args),
      );
      // Overlap the optional grant with history work. No cache across requests.
      const pendingUpgrade = pendingPolicy.then(policy => observationUpgradeMetadata(observationMode, policy,
        Deno.env.get("SIMHUB_OBSERVATION_V2_DEPLOYED") === "true", context.deviceId, context.ownerUserId,
        root.source, context.normalized?.capabilities));
      const pendingLine = LINE_V1_ENABLED && pendingUpgrade.then(metadata =>
        observationCapability.available && Array.isArray(metadata.observationSchemas) &&
        metadata.observationSchemas.includes(2) &&
        probeLineV1(signal => service.rpc("simhub_line_v1_ready", {}).abortSignal(signal)));
      const visitStarted = performance.now();
      const pendingVisit = PIT_VISITS_ENABLED && observationMode === "on" && observationCapability.available
        ? pendingPolicy.then(policy => pitVisitCapability(policy, context.deviceId, context.ownerUserId,
          signal => service.rpc("simhub_pit_visit_grant_v1", { p_token_hash: tokenHash }).abortSignal(signal)))
        : undefined;

      // 0.7.4.0: bewezen rondetijden van de connector. Best-effort, net als de
      // tegenstandersteekproef hieronder: een fout kost de tijd, niet het frame.
      try {
        const lapTimes = context.normalized?.lapTimes ?? null;
        if (Array.isArray(lapTimes) && lapTimes.length > 0) {
          const { error: lapError } = await service.rpc("simhub_record_lap_times", {
            p_token_hash: await sha256Hex(token),
            p_rows: lapTimes,
          });
          if (lapError) console.warn("simhub-ingest-v3 lapTimes niet opgeslagen", lapError.message);
        }
      } catch (lapErr) {
        console.warn("simhub-ingest-v3 lapTimes non-fatal", (lapErr as Error).message ?? "unknown");
      }

      // 0.7.5 (poort 1): leg het bandenblok vast zoals het binnenkomt. Geen oordeel
      // en geen setgrens hier — alleen waarnemingen, zodat we later kunnen
      // beoordelen zonder opnieuw te meten. Best-effort, net als lapTimes.
      try {
        const tyres = context.normalized?.tyres ?? null;
        const transport = context.normalized?.transportSessionId ?? null;
        const sequence = context.normalized?.sequence ?? null;
        if (tyres && transport && Number.isInteger(sequence)) {
          const zoneMin = (z: { l: number | null; m: number | null; r: number | null } | null): number | null => {
            if (!z) return null;
            const values = [z.l, z.m, z.r].filter((v): v is number => typeof v === "number");
            return values.length > 0 ? Math.min(...values) : null;
          };
          // `tyres.observedAt` is de meettijd van de wear, niet het verzendmoment:
          // het blok herhaalt die waarde tot de wear verandert. De ronde en de
          // sessietijd komen daarom uit het frame; zie _shared/tyreObservation.ts.
          const timing = tyreObservationTiming(tyres, context.normalized);
          const frame = context.normalized;
          // V3 defaults to iRacing. Infer only for tyre proof, never for persisted telemetry.
          // The parser also clears invalid game values; only default when absent.
          const gameMissing = root.source == null || (typeof root.source === "object" &&
            !Array.isArray(root.source) && !("game" in root.source));
          const layout = frame?.identity.trackConfig ??
            (frame?.identity.trackId != null && (gameMissing || frame.source?.game?.toLowerCase() === "iracing")
              ? tyreLayouts.get(frame.identity.trackId) : null);
          // Same accepted frame, never infer race identity from device health or a later frame.
          const shadowEvidence = frame && frame.session.sessionType?.trim().toLowerCase() === "race"
            && frame.session.observedSessionId && context.ownerUserId && frame.identity.currentDriverId
            && frame.identity.carId && frame.identity.trackId && layout
            ? { owner: context.ownerUserId, race: frame.session.observedSessionId,
              driver: frame.identity.currentDriverId, car: frame.identity.carId,
              track: frame.identity.trackId, layout, compound: tyres.compoundId,
              capturedAt: frame.capturedAt, inCar: frame.session.isInCar }
            : null;
          // De losse fallback voor de ACK bewijst geen toestemming tijdens deze persist.
          const kind = TYRE_SHADOW_SESSIONS_V2 && observationMode === "on"
            ? frame?.session.sessionType?.trim().toLowerCase() : undefined;
          const tyrePolicy = kind === "practice" || kind === "offline testing"
            ? readPersistedObservationPolicy(row).policy : undefined;
          const sessionEvidence = tyrePolicy?.captureAllowed === true
            && (tyrePolicy.policyVersion === 1 || tyrePolicy.policyVersion === 2)
            && context.deviceId?.trim() && context.ownerUserId?.trim()
            && frame?.session.isInCar === true && frame.session.observedSessionId
            && frame.identity.currentDriverId && frame.identity.carId && frame.identity.trackId
            && layout && tyres.compoundId != null
            ? { owner: context.ownerUserId, race: frame.session.observedSessionId,
              driver: frame.identity.currentDriverId, car: frame.identity.carId,
              track: frame.identity.trackId, layout, compound: tyres.compoundId,
              capturedAt: frame.capturedAt, inCar: frame.session.isInCar, kind, policyVersion: tyrePolicy.policyVersion }
            : null;
          const wearEvidenceV1 = frame && canCaptureWear()
            ? privateWearEvidence(root.tyres, tyres, frame.capturedAt, context.deviceId!, context.ownerUserId!) : undefined;
          const tyreRow = {
            sessionKey: transport,
            frameSequence: sequence,
            observedAt: tyres.observedAt,
            sessionTimeSeconds: timing.sessionTimeSeconds,
            lap: timing.lap,
            trigger: tyres.trigger,
            driverName: context.normalized?.identity?.currentDriverName ?? null,
            connectorId: context.connectorId ?? null,
            connectorVersion: frame?.source?.connectorVersion ?? null,
            setsUsed: tyres.sets.used,
            setsAvailable: tyres.sets.available,
            setFl: tyres.sets.frontLeft,
            setFr: tyres.sets.frontRight,
            setRl: tyres.sets.rearLeft,
            setRr: tyres.sets.rearRight,
            // Per hoek de slechtste van de drie zones (links/midden/rechts); de
            // ruwe drie waarden staan in `raw`.
            wearFl: zoneMin(tyres.wearPercent.fl),
            wearFr: zoneMin(tyres.wearPercent.fr),
            wearRl: zoneMin(tyres.wearPercent.rl),
            wearRr: zoneMin(tyres.wearPercent.rr),
            onPitRoad: context.normalized?.track?.onPitRoad ?? null,
            fuelLitres: context.normalized?.fuel?.fuelLitres ?? null,
            fuelCapacityLitres: context.normalized?.fuel?.fuelCapacityLitres ?? null,
            raw: {
              ...tyres,
              ...(shadowEvidence ? { shadowRaceV1: shadowEvidence } : sessionEvidence ? { shadowSessionV2: sessionEvidence } : {}),
              ...(wearEvidenceV1 ? { wearEvidenceV1 } : {}),
            },
          };
          const { error: tyreError } = await service.rpc("simhub_record_tyre_observations", {
            p_token_hash: tokenHash,
            p_rows: [tyreRow],
          });
          if (tyreError) console.warn("simhub-ingest-v3 tyreObservations niet opgeslagen");
        }
      } catch {
        console.warn("simhub-ingest-v3 tyreObservations non-fatal");
      }

      // 0.4.3: server-side opponent sampled history (UI-independent). Best-effort:
      // sampling failure must NOT break core telemetry ingest (option B). Only when
      // opponents exist and a race run is active.
      try {
        const opponents = context.normalized?.opponents ?? null;
        if (
          Array.isArray(opponents) && opponents.length > 0 &&
          context.raceRunId && context.eventId && context.teamId && context.deviceId
        ) {
          await service.rpc("record_opponent_gap_samples", {
            p_race_run_id: context.raceRunId,
            p_event_id: context.eventId,
            p_team_id: context.teamId,
            p_device_id: context.deviceId,
            p_session_id: context.normalized!.transportSessionId,
            p_seq: context.normalized!.sequence,
            p_captured_at: context.normalized!.capturedAt,
            p_opponents: opponents,
          });
        }
      } catch (sampleErr) {
        // Option B (documented): sampling failure is non-fatal; core ingest already done.
        console.error("simhub-ingest-v3 opponent sampling non-fatal", (sampleErr as Error).message ?? "unknown");
      }

      // S2E5: optioneel identity-scoped policyfeit voor de client. Bij een
      // gemigreerde database komt het uit het persist-resultaat zelf; alleen een
      // oudere database gebruikt nog de bestaande begrensde fallback. Ontbrekend,
      // null of malformaat laat `policy` weg en de bestaande 202/ACK blijft
      // ongewijzigd (fail-closed).
      const policy = await pendingPolicy;
      const pitVisitsV1 = pendingVisit && await pendingVisit;
      const upgrade = await pendingUpgrade;
      const lineV1 = await pendingLine;
      const ratingAck = await pendingRating;
      // Optional history work can outlive a grant. Never advertise facts on
      // a stale response or issue a second grant query to refresh it.
      const grantAge = performance.now() - visitStarted;
      const factsReady = PIT_FACTS_ENABLED && grantAge >= 0 && grantAge < 60000;

      return jsonResponse(request, {
        accepted: true,
        receivedAt: row.received_at,
        measurements,
        aggregates: aggregateStatus,
        ...(lineV1 && observationCapability.available ? { lineV1: true } : {}),
        ...(canCaptureWear() ? { wearEvidenceV1: true } : {}),
        observation: {
          enabled: OBSERVATION_V1_ENABLED,
          mode: observationMode,
          available: observationCapability.available,
          ...(policy ? { policy } : {}),
          ...(pitVisitsV1 && observationCapability.available ? { pitVisitsV1 } : {}),
          ...(factsReady && pitVisitsV1 && observationCapability.available ? { pitFactsV1: pitVisitsV1 } : {}),
          ...upgrade,
        },
        ...ratingAck,
      }, 202);
    }

    // Unknown protocol version
    return jsonResponse(request, { error: "invalid_payload" }, 422);

  } catch (error) {
    const message = error instanceof Error ? error.message : "unknown_error";
    if (message === "origin_not_allowed") return jsonResponse(request, { error: message }, 403);
    if (message === "payload_too_large") return jsonResponse(request, { error: message }, 413);
    if (message === "unsupported_media_type") return jsonResponse(request, { error: message }, 415);
    if (message === "invalid_json") return jsonResponse(request, { error: message }, 400);
    if (/^(payload|source|race|telemetry|sequence|capturedAt|unsupported protocolVersion)/.test(message)) {
      return jsonResponse(request, { error: "invalid_payload" }, 422);
    }
    console.error("simhub-ingest-v3 internal failure", error instanceof Error ? error.name : "unknown");
    return jsonResponse(request, { error: "internal_error" }, 500);
  }
});