import { parseStopEvidence, type StopEvidence } from "./stopEvidence.ts";
import { parsePaceCapture, type PaceCapture } from "./paceCapture.ts";
import { parseLapTimesNeverFatal, type LapTimeEntry } from "./lapTimes.ts";
import { exactKeysAllowExtra, parseOpponents, type V3Opponent } from "./opponents.ts";
import { parseVehicleTelemetry, type VehicleTelemetry } from "./vehicleTelemetry.ts";
import { parseTyreTelemetry, type TyreTelemetry } from "./tyreTelemetry.ts";
import { parseBrakesTelemetry, type BrakesTelemetry } from "./brakesTelemetry.ts";
import { parseWeatherTelemetry, type WeatherTelemetry } from "./weatherTelemetry.ts";
import {
  acceptUnknownRootKeys,
  parseCapabilities,
  parseEnvironment,
  parseLapSummariesReport,
  parseMeasurementEventsReport,
  parseSchemaRevision,
  type LapObservationCaptureMode,
  type LapSummary,
  type MeasurementEvent,
  type SeriesReport,
  type SimHubCapabilities,
  type SimHubEnvironment,
} from "./simhubExtensions.ts";

/**
 * T13-S1. Alleen de parser-schakelaar; verder verandert de V3-envelope niet.
 * De Edge geeft deze door vanuit zijn eigen env-vlag + DB-probe, nooit vanuit
 * de payload van de client.
 */
export type TelemetryV3ParseOptions = {
  observationCapture?: LapObservationCaptureMode;
  /**
   * T13-S1. Server-side geauthenticeerde device-UUID. De Edge vult dit in
   * `context.ts` uit de tokenrij; een client kan dit veld niet zetten.
   */
  authenticatedDeviceId?: string;
};

export type SimHubFlag = "green" | "yellow" | "red" | "white" | "checkered" | "unknown";

export type SimHubTelemetryEnvelope = {
  protocolVersion: 1 | 2;
  sequence: number;
  capturedAt: string;
  source: { connectorId: string; simHubVersion: string; game: "IRacing" };
  race: {
    eventId: string; teamId: string; sessionId: string; driverId: string | null;
    currentDriverId: string | null; currentDriverName: string | null;
    carId: string | null; carName: string | null; trackName: string | null; trackConfig: string | null;
  };
  telemetry: {
    connected: boolean;
    sessionTimeSeconds: number;
    lap: number;
    completedLaps: number;
    lapTimeSeconds: number | null;
    position: number | null;
    classPosition: number | null;
    speedKph: number;
    fuelLitres: number;
    fuelPerLapLitres: number | null;
    estimatedLapsRemaining: number | null;
    inPitLane: boolean;
    pitLimiter: boolean;
    stintElapsedSeconds: number;
    incidents: number | null;
    flag: SimHubFlag;
    isInCar: boolean;
  };
};

const flagValues = new Set<SimHubFlag>(["green", "yellow", "red", "white", "checkered", "unknown"]);
const encoder = new TextEncoder();


/**
 * Een optioneel blok mag nooit een heel frame laten vallen. Faalt het parsen,
 * dan gaat de rest van de telemetrie gewoon door en blijft alleen dit blok leeg.
 * De fout wordt gelogd zodat we de vorm kunnen bijstellen.
 *
 * Waarom dit aan staat: één verkeerd bandenveld (bijvoorbeeld wear als fractie in
 * plaats van procent) kostte eerder het hele frame, inclusief ronde, brandstof en
 * positie. Een optioneel blok hoort dat niet te kunnen.
 */
const neverFatalBlock = <T>(label: string, parse: (value: unknown) => T): ((value: unknown) => T | null) =>
  (value: unknown): T | null => {
    if (value === undefined || value === null) return null;
    try {
      return parse(value);
    } catch (error) {
      console.warn(`${label} block rejected:`, (error as Error).message);
      return null;
    }
  };

const parseTyresNeverFatal = neverFatalBlock("tyres", parseTyreTelemetry);
// 0.8.0: de nieuwe blokken volgen dezelfde regel. Een kapotte meetreeks kost de
// reeks, niet het frame; de fout staat in de logboeken.
const parseCapabilitiesNeverFatal = neverFatalBlock("capabilities", parseCapabilities);
const parseEnvironmentNeverFatal = neverFatalBlock("environment", parseEnvironment);
const parseBrakesNeverFatal = neverFatalBlock("brakes", parseBrakesTelemetry);
const parseWeatherNeverFatal = neverFatalBlock("weather", parseWeatherTelemetry);

export const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const asRecord = (value: unknown, path: string): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${path} must be an object`);
  return value as Record<string, unknown>;
};

const exactKeys = (value: Record<string, unknown>, keys: string[], path: string) => {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    throw new Error(`${path} contains unknown or missing fields`);
  }
};

/* exactKeysAllowExtra + parseOpponents live in ./opponents.ts (framework-free, unit-tested). */

const text = (value: unknown, path: string, max = 120): string => {
  if (typeof value !== "string" || !value.trim() || value.length > max) throw new Error(`${path} is invalid`);
  return value.trim();
};

const nullableText = (value: unknown, path: string): string | null => value === null ? null : text(value, path);

const numberValue = (value: unknown, path: string, options: { nullable?: boolean; integer?: boolean; min?: number; max?: number } = {}): number | null => {
  if (options.nullable && value === null) return null;
  const min = options.min ?? 0;
  const max = options.max ?? Number.MAX_SAFE_INTEGER;
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max || (options.integer && !Number.isInteger(value))) {
    throw new Error(`${path} is invalid`);
  }
  return value;
};

const booleanValue = (value: unknown, path: string): boolean => {
  if (typeof value !== "boolean") throw new Error(`${path} is invalid`);
  return value;
};

export const parseTelemetryEnvelope = (input: unknown): SimHubTelemetryEnvelope => {
  const root = asRecord(input, "payload");
  exactKeys(root, ["protocolVersion", "sequence", "capturedAt", "source", "race", "telemetry"], "payload");
  const version = root.protocolVersion;
  if (version !== 1 && version !== 2) throw new Error("unsupported protocolVersion");
  const sequence = numberValue(root.sequence, "sequence", { integer: true }) as number;
  const capturedAt = text(root.capturedAt, "capturedAt", 40);
  if (!Number.isFinite(Date.parse(capturedAt))) throw new Error("capturedAt is invalid");

  const source = asRecord(root.source, "source");
  exactKeys(source, ["connectorId", "simHubVersion", "game"], "source");
  if (source.game !== "IRacing") throw new Error("only IRacing is supported");

  const race = asRecord(root.race, "race");
  const raceKeys = version === 2
    ? ["eventId", "teamId", "sessionId", "driverId", "currentDriverId", "currentDriverName", "carId", "carName", "trackName", "trackConfig"]
    : ["eventId", "teamId", "sessionId", "driverId"];
  exactKeys(race, raceKeys, "race");

  const telemetry = asRecord(root.telemetry, "telemetry");
  const telemetryKeys = version === 2
    ? ["connected", "sessionTimeSeconds", "lap", "completedLaps", "lapTimeSeconds", "position", "classPosition", "speedKph", "fuelLitres", "fuelPerLapLitres", "estimatedLapsRemaining", "inPitLane", "pitLimiter", "stintElapsedSeconds", "incidents", "flag", "isInCar"]
    : ["connected", "sessionTimeSeconds", "lap", "completedLaps", "lapTimeSeconds", "position", "classPosition", "speedKph", "fuelLitres", "fuelPerLapLitres", "estimatedLapsRemaining", "inPitLane", "pitLimiter", "stintElapsedSeconds", "incidents", "flag"];
  exactKeys(telemetry, telemetryKeys, "telemetry");
  if (typeof telemetry.flag !== "string" || !flagValues.has(telemetry.flag as SimHubFlag)) throw new Error("telemetry.flag is invalid");

  return {
    protocolVersion: version,
    sequence,
    capturedAt,
    source: {
      connectorId: text(source.connectorId, "source.connectorId"),
      simHubVersion: text(source.simHubVersion, "source.simHubVersion", 60),
      game: "IRacing",
    },
    race: {
      eventId: text(race.eventId, "race.eventId"),
      teamId: text(race.teamId, "race.teamId"),
      sessionId: text(race.sessionId, "race.sessionId"),
      driverId: nullableText(race.driverId, "race.driverId"),
      currentDriverId: version === 2 ? nullableText(race.currentDriverId, "race.currentDriverId") : null,
      currentDriverName: version === 2 ? nullableText(race.currentDriverName, "race.currentDriverName") : null,
      carId: version === 2 ? nullableText(race.carId, "race.carId") : null,
      carName: version === 2 ? nullableText(race.carName, "race.carName") : null,
      trackName: version === 2 ? nullableText(race.trackName, "race.trackName") : null,
      trackConfig: version === 2 ? nullableText(race.trackConfig, "race.trackConfig") : null,
    },
    telemetry: {
      connected: booleanValue(telemetry.connected, "telemetry.connected"),
      sessionTimeSeconds: numberValue(telemetry.sessionTimeSeconds, "telemetry.sessionTimeSeconds", { max: 604800 }) as number,
      lap: numberValue(telemetry.lap, "telemetry.lap", { integer: true, max: 100000 }) as number,
      completedLaps: numberValue(telemetry.completedLaps, "telemetry.completedLaps", { integer: true, max: 100000 }) as number,
      lapTimeSeconds: numberValue(telemetry.lapTimeSeconds, "telemetry.lapTimeSeconds", { nullable: true, min: Number.EPSILON, max: 86400 }),
      position: numberValue(telemetry.position, "telemetry.position", { nullable: true, integer: true, min: 1, max: 1000 }),
      classPosition: numberValue(telemetry.classPosition, "telemetry.classPosition", { nullable: true, integer: true, min: 1, max: 1000 }),
      speedKph: numberValue(telemetry.speedKph, "telemetry.speedKph", { max: 500 }) as number,
      fuelLitres: numberValue(telemetry.fuelLitres, "telemetry.fuelLitres", { max: 250 }) as number,
      fuelPerLapLitres: numberValue(telemetry.fuelPerLapLitres, "telemetry.fuelPerLapLitres", { nullable: true, min: Number.EPSILON, max: 50 }),
      estimatedLapsRemaining: numberValue(telemetry.estimatedLapsRemaining, "telemetry.estimatedLapsRemaining", { nullable: true, max: 10000 }),
      inPitLane: booleanValue(telemetry.inPitLane, "telemetry.inPitLane"),
      pitLimiter: booleanValue(telemetry.pitLimiter, "telemetry.pitLimiter"),
      stintElapsedSeconds: numberValue(telemetry.stintElapsedSeconds, "telemetry.stintElapsedSeconds", { max: 604800 }) as number,
      incidents: numberValue(telemetry.incidents, "telemetry.incidents", { nullable: true, integer: true, max: 100000 }),
      flag: telemetry.flag as SimHubFlag,
      isInCar: version === 2 ? booleanValue(telemetry.isInCar, "telemetry.isInCar") : true,
    },
  };
};

// ---------------------------------------------------------------------------
// Telemetry V3 (Phase A) — strict wire contract + one normalized internal DTO.
// V1/V2 parsing above is preserved untouched for existing callers; V3 adds its
// own exact per-version allowlist and normalizes all three versions into the
// same DTO via normalizeTelemetryEnvelope(). Client-independent server fields
// (raceRunId, eventId, teamId, deviceId, ownerUserId, authority, deviceRole)
// are left null at parser stage — they are derived server-side.
// ---------------------------------------------------------------------------

export type SimHubRaceFlag =
  | "green" | "yellow" | "red" | "white" | "checkered"
  | "blue" | "black" | "meatball" | "disqualify";

export type SimHubSessionState =
  | "not_in_world" | "warmup" | "parade_laps" | "racing" | "checkered" | "cool_down" | "unknown";

export type SimHubTrackSurface =
  | "on_track" | "off_track" | "in_pit_stall" | "approaching_pits" | "not_in_world" | "unknown";

/** Eén afgerond pitbezoek zoals de connector het meldt. */
export type PitVisitBlock = {
  entryPct: number;
  exitPct: number;
  laneSeconds: number;
  standingSeconds: number;
  stretchSeconds: number | null;
  jumped: boolean;
  /** Reden waarom de connector het bezoek zelf afkeurde; null als het telt. */
  skipped: string | null;
};

/**
 * Live sectorklok zoals de connector hem afleidt uit baanpositie. Dit is geen
 * SDK-sectortijd: het is een afgeleide meting en heet ook zo. Het blok is
 * optioneel en nooit fataal, zodat een oudere server of een kapotte tick niets
 * kost behalve het blok zelf.
 */
export type SectorProgressBlock = {
  index: number;
  count: number;
  elapsedSeconds: number;
  progressPct: number;
  learned: boolean;
};

export type NormalizedTelemetryEnvelope = {
  protocolVersion: 1 | 2 | 3;
  sequence: number;
  capturedAt: string;
  transportSessionId: string;
  raceRunId: null;
  eventId: null;
  teamId: null;
  deviceId: null;
  ownerUserId: null;
  authority: null;
  deviceRole: null;
  identity: {
    trackId?: number | null;
    currentDriverId: string | null;
    currentDriverName: string | null;
    carId: string | null;
    carName: string | null;
    trackName: string | null;
    trackConfig: string | null;
  };
  session: {
    isInCar: boolean;
    sessionTimeSeconds: number | null;
    sessionTimeRemainingSeconds: number | null;
    sessionLapsRemaining: number | null;
    flags: SimHubRaceFlag[] | null;
    sessionState: SimHubSessionState;
    /** 0.5.6 additief: rijke vlagpresentatie en startprocedure. Niet gepersisteerd. */
    primaryFlag?: string | null;
    flagColour?: string | null;
    flagSeverity?: number | null;
    startLights?: number | null;
    pitLaneOpen?: boolean | null;
    isStartSequence?: boolean;
    sessionType?: string | null;
    observedSessionId?: string | null;
  };
  timing: {
    currentLapElapsedSeconds: number | null;
    lastLapTimeSeconds: number | null;
    bestLapTimeSeconds: number | null;
    completedLaps: number | null;
    /**
     * Additief: sectorsnelheden van de laatste ronde. Optioneel en nullable, zodat
     * een connector zonder sectoruitbreiding dezelfde payload blijft sturen.
     */
    sector1Seconds?: number | null;
    sector2Seconds?: number | null;
    sector3Seconds?: number | null;
  };
  position: {
    position: number | null;
    classPosition: number | null;
    gapToLeaderSeconds: number | null;
  };
  track: {
    lapDistancePct: number | null;
    trackSurface: SimHubTrackSurface;
    onPitRoad: boolean | null;
  };
  fuel: {
    fuelLitres: number | null;
    fuelPct: number | null;
    /** 0.5.6 additief: stintberekening. Niet gepersisteerd. */
    fuelPerLapLitres?: number | null;
    lapsRemaining?: number | null;
    /** 0.6.0.1 additief: tankinhoud uit de sessiegegevens (iRacing DriverCarFuelMaxLtr). */
    fuelCapacityLitres?: number | null;
  };
  raceState: {
    incidents: number | null;
    /** 0.5.6 additief: incidentlimiet van de sessie. Niet gepersisteerd. */
    incidentLimit?: number | null;
  };
  pitService: {
    pitServiceFlagsRaw: number | null;
    requiredRepairSeconds: number | null;
    optionalRepairSeconds: number | null;
    /**
     * Additief: de gevraagde reparatie (iRacing PitSvRep/PitSvOptRep) en de
     * fast-repair-teller. `requiredRepairSeconds`/`optionalRepairSeconds` zijn sinds
     * 0.7.1 de nog resterende tijd (PitRepairLeft/PitOptRepairLeft); dit is wat er
     * is aangevraagd. Het verschil tussen die twee is de pitstall-tijd.
     */
    repairSecondsRequested?: number | null;
    optionalRepairSecondsRequested?: number | null;
    fastRepairAvailable?: number | null;
    fastRepairUsed?: number | null;
  };
  /** 0.4.1 additive, bounded, null-tolerant opponent snapshot. */
  opponents: V3Opponent[] | null;
  paceCapture?: PaceCapture | null;
  /**
   * 0.7.4.0 — bewezen (ronde, tijd)-paren van de connector. Nooit fataal; een
   * ongeldige reeks kost alleen deze reeks. Wordt niet in het frame-DTO
   * opgeslagen maar als aparte parameter aan de ingest doorgegeven.
   */
  lapTimes?: LapTimeEntry[] | null;
  /**
   * Optioneel voertuigblok. Sinds de directe-SDK-lezer bevat het naast de
   * SimHub-kanalen ook `brakeLinePressureBar` per hoek, plus
   * `steeringWheelAngleDeg`, `latAccelG` en `longAccelG`. Die vier zijn
   * optioneel; zonder een connector met SDK-lezer blijven ze null en houdt een
   * 0.7.x-payload exact dezelfde vorm. Zie vehicleTelemetry.ts voor de bereiken.
   * `wheelSpeedKph` bestaat niet in de iRacing-live-telemetrie: een oude
   * connector die het nog stuurt wordt geaccepteerd, maar het veld valt weg.
   */
  vehicle?: VehicleTelemetry | null;
  /**
   * S1 (bandenmeting): optioneel root-blok naast `vehicle`. Alles nullable, geen
   * nieuwe verplichte sleutel — een 0.6.x-payload blijft ongewijzigd geldig.
   */
  tyres?: TyreTelemetry | null;
  /**
   * S2: remdruk per hoek. Optioneel root-blok, alles nullable, geen nieuwe
   * verplichte sleutel — een payload zonder `brakes` blijft ongewijzigd geldig.
   */
  brakes?: BrakesTelemetry | null;
  /** S3: baanvocht, regen en luchtdruk. Zelfde afspraak: optioneel, alles nullable. */
  weather?: WeatherTelemetry | null;
  /**
   * 0.8.0 — schemarevisie naast `protocolVersion: 3`. Additief: een frame zonder
   * dit veld blijft geldig en `protocolVersion` verandert niet. Een hogere
   * waarde dan deze Edge kent is geen fout; de bijbehorende onbekende blokken
   * vallen onder de begrensde acceptatie van onbekende rootkeys.
   */
  schemaRevision?: number | null;
  /**
   * 0.8.0 — wat de connector kan, met een eigen versie per feature. Optioneel en
   * nooit fataal. Een ontbrekende sleutel betekent "kan het niet"; of het
   * kanaal er nu is, staat in de kwaliteitsmetadata en niet hier.
   */
  capabilities?: SimHubCapabilities | null;
  /**
   * 0.8.0 — zelfstandig omgevingsblok, los van `tyres`. Zelfde namen en eenheden
   * als `tyres.environment`.
   */
  environment?: SimHubEnvironment | null;
  /**
   * 0.8.0 — meetgebeurtenissen met een stabiel client-ID. Nooit fataal: een
   * ongeldige reeks kost alleen deze reeks. Wordt NIET in het frame-DTO
   * opgeslagen; de ingest geeft hem als aparte parameter aan de database.
   */
  measurementEvents?: MeasurementEvent[] | null;
  /** 0.8.0 — rondeaggregaten. Zelfde afspraak als measurementEvents. */
  lapSummaries?: LapSummary[] | null;
  /**
   * 0.7.2.0 — de uitslag van de parser per reeks: welke rijen zijn goedgekeurd,
   * welke afgekeurd en waarom. Dit gaat NIET naar de database (snapshotDto
   * haalt het eruit) maar naar het antwoord dat de connector krijgt, zodat een
   * outbox niet op een kale 202 opruimt.
   */
  /** 0.7.6.6 — pitbezoeken van deze tick. Nooit fataal; leeg betekent: niets. */
  pitVisits?: PitVisitBlock[] | null;
  /** 0.7.6.7 — live sectorklok (afgeleid uit baanpositie). Nooit fataal. */
  sectorProgress?: SectorProgressBlock | null;
  stopEvidence?: StopEvidence | null;
  measurementReport?: {
    events: SeriesReport<MeasurementEvent>;
    laps: SeriesReport<LapSummary>;
  } | null;
  /**
   * Optioneel herkomstblok (0.8.0). `simHubVersion` is de versie van SimHub zelf,
   * `connectorVersion` die van de connector; dat zijn twee verschillende dingen en
   * ze horen in twee verschillende kolommen. Ontbreekt het blok, dan is dit null en
   * blijft de kolom leeg — nooit de apparaatnaam als terugval.
   */
  source?: TelemetrySourceInfo | null;
};

export type TelemetrySourceInfo = {
  connectorId: string | null;
  simHubVersion: string | null;
  connectorVersion: string | null;
  game: string | null;
};

const raceFlagValues = new Set<SimHubRaceFlag>(["green", "yellow", "red", "white", "checkered", "blue", "black", "meatball", "disqualify"]);
const sessionStateValues = new Set<SimHubSessionState>(["not_in_world", "warmup", "parade_laps", "racing", "checkered", "cool_down", "unknown"]);
const trackSurfaceValues = new Set<SimHubTrackSurface>(["on_track", "off_track", "in_pit_stall", "approaching_pits", "not_in_world", "unknown"]);

// Exact spellings from the previous V3 SessionPhaseText producer only.
// A session flag never means the local driver crossed the line.
const v3SessionState = (value: unknown): SimHubSessionState => {
  switch (value) {
    case "ended": return "cool_down";
    case "garage": return "not_in_world";
    case "gridding": return "warmup";
    case "formation": case "countdown": return "parade_laps";
    case "fullcourseyellow": return "unknown";
    default: return v3Enum(value, sessionStateValues, "session.sessionState");
  }
};

type V3NumberRule = {
  nullable?: boolean;
  integer?: boolean;
  min?: number;
  max?: number;
  /** Wire values that normalize to null instead of passing through (SDK sentinels). */
  sentinels?: number[];
};

const v3Number = (value: unknown, path: string, rule: V3NumberRule = {}): number | null => {
  if (rule.nullable && value === null) return null;
  const min = rule.min ?? 0;
  const max = rule.max ?? Number.MAX_SAFE_INTEGER;
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`${path} is invalid`);
  if (rule.integer && !Number.isInteger(value)) throw new Error(`${path} must be an integer`);
  if (rule.sentinels?.includes(value as number)) return null;
  if (value < min || value > max) throw new Error(`${path} is invalid`);
  return value;
};

const v3Enum = <T extends string>(value: unknown, allowed: Set<T>, path: string): T => {
  if (typeof value !== "string" || !allowed.has(value as T)) throw new Error(`${path} is invalid`);
  return value as T;
};

const v3Flags = (value: unknown, path: string): SimHubRaceFlag[] | null => {
  if (value === null) return null;
  if (!Array.isArray(value)) throw new Error(`${path} must be an array or null`);
  return value.map((flag, index) => v3Enum(flag, raceFlagValues, `${path}[${index}]`));
};

const v3Boolean = (value: unknown, path: string): boolean | null => {
  if (value === null) return null;
  if (typeof value !== "boolean") throw new Error(`${path} is invalid`);
  return value;
};

/**
 * Een gat is een verschil en kan negatief zijn: de plugin stuurt
 * `SignedSeconds(player.GaptoLeader)` en de tegenstanderlijst gebruikt hetzelfde
 * teken. Deze parser heeft daarom geen ondergrens van 0 en geen -1-sentinel —
 * -1 is een echt gat van één seconde. Alleen ontbreken of een niet-numerieke
 * waarde maakt het veld leeg; buiten ±86400 is het geen gat maar rommel en
 * wordt het veld ook leeg, zonder het frame te kosten.
 */
const v3SignedGap = (value: unknown, path: string): number | null => {
  if (value === null || value === undefined) return null;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    console.error("[ingest] gat is niet-numeriek, veld leeggemaakt", { pad: path, waarde: String(value) });
    return null;
  }
  if (value < -86400 || value > 86400) {
    console.error("[ingest] gat buiten bereik, veld leeggemaakt", { pad: path, waarde: String(value) });
    return null;
  }
  return value;
};

  // 0.5.6 additief: optionele velden mogen volledig ONTBREKEN; v3Number/v3Boolean
  // laten alleen null door, geen undefined.

  const v3OptionalNumber = (value: unknown, path: string, rule: V3NumberRule = {}): number | null =>
    value === undefined || value === null ? null : v3Number(value, path, rule);

  const v3OptionalText = (value: unknown, path: string, max = 32): string | null =>
    value === undefined || value === null ? null : text(value, path, max);

  const v3OptionalBoolean = (value: unknown, path: string): boolean | null =>
    value === undefined || value === null ? null : v3Boolean(value, path);

const V3RequiredRootKeys = ["protocolVersion", "sequence", "capturedAt", "transportSessionId", "identity", "session", "timing", "position", "track", "fuel", "raceState", "pitService"];
const V3OptionalRootKeys = ["opponents", "vehicle", "tyres", "brakes", "weather", "source", "schemaRevision", "capabilities", "environment", "measurementEvents", "lapSummaries", "paceCapture", "lapTimes", "pitVisits", "sectorProgress", "stopEvidence"];

/**
 * Rootkeys van een V3-frame: de verplichte moeten er zijn, de bekende optionele
 * mogen er zijn, en al het andere wordt begrensd geaccepteerd en genegeerd.
 * Geeft de namen van de genegeerde sleutels terug (voor de logregel hierboven).
 *
 * Waarom niet `exactKeysAllowExtra`: die weigert alles wat niet in de lijst
 * staat, waardoor één nieuw blok van een 0.9-connector het hele frame kostte.
 */
const rootKeys = (
  root: Record<string, unknown>,
  required: string[],
  optional: string[],
  path: string,
): string[] => {
  for (const key of required) {
    if (!(key in root)) throw new Error(`${path} is missing required field ${key}`);
  }
  const accepted = acceptUnknownRootKeys(root, [...required, ...optional]);
  return accepted.accepted;
};

/**
 * Pitbezoeken zijn een optioneel blok en mogen nooit een frame kosten: één
 * verkeerde rij laat alleen dat blok vallen, met een logregel erbij. De grenzen
 * zijn dezelfde als die van de connector, zodat een bezoek dat daar al door de
 * poort kwam hier niet alsnog wordt goedgekeurd op onmogelijke waarden.
 */
const PitVisitMaxEntries = 50;
const pitVisitNumber = (value: unknown, path: string, options: { min: number; max: number }): number => {
  const parsed = numberValue(value, path, options);
  if (parsed === null) throw new Error(`${path} is required`);
  return parsed;
};
const parsePitVisitsNeverFatal = (input: unknown): PitVisitBlock[] | null => {
  if (input === undefined || input === null) return null;
  try {
    if (!Array.isArray(input)) throw new Error("pitVisits is not an array");
    if (input.length > PitVisitMaxEntries) throw new Error(`pitVisits has more than ${PitVisitMaxEntries} entries`);
    const rows: PitVisitBlock[] = [];
    for (let i = 0; i < input.length; i += 1) {
      const row = asRecord(input[i], `pitVisits[${i}]`);
      rows.push({
        entryPct: pitVisitNumber(row.entryPct, `pitVisits[${i}].entryPct`, { min: 0, max: 1 }),
        exitPct: pitVisitNumber(row.exitPct, `pitVisits[${i}].exitPct`, { min: 0, max: 1 }),
        laneSeconds: pitVisitNumber(row.laneSeconds, `pitVisits[${i}].laneSeconds`, { min: 0, max: 900 }),
        standingSeconds: pitVisitNumber(row.standingSeconds, `pitVisits[${i}].standingSeconds`, { min: 0, max: 600 }),
        stretchSeconds: row.stretchSeconds == null
          ? null
          : numberValue(row.stretchSeconds, `pitVisits[${i}].stretchSeconds`, { min: 0, max: 900 }),
        jumped: row.jumped == null ? false : booleanValue(row.jumped, `pitVisits[${i}].jumped`),
        skipped: row.skipped == null ? null : text(row.skipped, `pitVisits[${i}].skipped`, 32),
      });
    }
    return rows.length ? rows : null;
  } catch (error) {
    console.warn("[ingest] pitVisits-blok afgekeurd:", (error as Error).message);
    return null;
  }
};

const parseSectorProgressNeverFatal = (input: unknown): SectorProgressBlock | null => {
  if (input === undefined || input === null) return null;
  try {
    const block = asRecord(input, "sectorProgress");
    const count = numberValue(block.count, "sectorProgress.count", { integer: true, min: 1, max: 12 });
    const index = numberValue(block.index, "sectorProgress.index", { integer: true, min: 1, max: 12 });
    const elapsedSeconds = numberValue(block.elapsedSeconds, "sectorProgress.elapsedSeconds", { min: 0, max: 3600 });
    const progressPct = numberValue(block.progressPct, "sectorProgress.progressPct", { min: 0, max: 100 });
    if (count === null || index === null || elapsedSeconds === null || progressPct === null) {
      throw new Error("sectorProgress is incomplete");
    }
    if (index > count) throw new Error("sectorProgress.index is beyond count");
    return {
      index,
      count,
      elapsedSeconds,
      progressPct,
      learned: block.learned == null ? false : booleanValue(block.learned, "sectorProgress.learned"),
    };
  } catch (error) {
    console.warn("[ingest] sectorProgress-blok afgekeurd:", (error as Error).message);
    return null;
  }
};

export const parseTelemetryV3Envelope = (
  input: unknown,
  options: TelemetryV3ParseOptions = {},
): NormalizedTelemetryEnvelope => {
  const root = asRecord(input, "payload");
  // `source` is optioneel en additief: de connector meldt hier zijn eigen versie
  // (connectorVersion) naast de SimHub-versie (simHubVersion). Zonder deze sleutel
  // in de lijst belandde zo'n frame op "payload contains unknown fields" (422) en
  // kon de connector zijn versie dus nooit kwijt. Een frame zonder het blok
  // blijft exact hetzelfde werken.
  //
  // 0.8.0: onbekende rootkeys zijn geen framefout meer, maar ze zijn WEL
  // begrensd (aantal, naam, diepte en omvang) en ze worden nooit doorgegeven:
  // ze tellen alleen mee als signaal dat een nieuwere connector iets stuurt wat
  // deze server nog niet kent. Zie simhubExtensions.acceptUnknownRootKeys.
  // Onbekende velden BINNEN een bekend blok blijven gewoon een fout.
  const unknownRootKeys = rootKeys(root, V3RequiredRootKeys, V3OptionalRootKeys, "payload");
  if (unknownRootKeys.length) {
    console.warn("[ingest] onbekende rootkeys in V3-frame genegeerd", { keys: unknownRootKeys.join(",") });
  }
  if (root.protocolVersion !== 3) throw new Error("unsupported protocolVersion");
  const sequence = v3Number(root.sequence, "payload.sequence", { integer: true, min: 0 }) as number;
  const capturedAt = text(root.capturedAt, "payload.capturedAt", 40);
  if (!Number.isFinite(Date.parse(capturedAt))) throw new Error("payload.capturedAt is invalid");
  const transportSessionId = text(root.transportSessionId, "payload.transportSessionId", 120);

  const identity = asRecord(root.identity, "identity");
  exactKeysAllowExtra(identity, ["currentDriverId", "currentDriverName", "carId", "carName", "trackName", "trackConfig"], ["trackId"], "identity");
  const session = asRecord(root.session, "session");
  // 0.5.6: de vlaggenmodule stuurt extra sessievelden mee. Ze zijn optioneel, zodat een
  // bestaande connector (zonder die sleutels) exact hetzelfde blijft werken.
  exactKeysAllowExtra(session, ["isInCar", "sessionTimeSeconds", "sessionTimeRemainingSeconds", "sessionLapsRemaining", "flags", "sessionState"], ["primaryFlag", "flagColour", "flagSeverity", "startLights", "pitLaneOpen", "isStartSequence", "sessionType", "observedSessionId"], "session");
  const timing = asRecord(root.timing, "timing");
  // S4: sectorsnelheden zijn additief. Ze staan naast de vier bevroren velden en
  // mogen ontbreken; de vier bestaande blijven verplicht.
  exactKeysAllowExtra(timing, ["currentLapElapsedSeconds", "lastLapTimeSeconds", "bestLapTimeSeconds", "completedLaps"], ["sector1Seconds", "sector2Seconds", "sector3Seconds"], "timing");
  const position = asRecord(root.position, "position");
  exactKeys(position, ["position", "classPosition", "gapToLeaderSeconds"], "position");
  const track = asRecord(root.track, "track");
  exactKeys(track, ["lapDistancePct", "trackSurface", "onPitRoad"], "track");
  const fuel = asRecord(root.fuel, "fuel");
  exactKeysAllowExtra(fuel, ["fuelLitres", "fuelPct"], ["fuelPerLapLitres", "lapsRemaining", "fuelCapacityLitres"], "fuel");
  const raceState = asRecord(root.raceState, "raceState");
  exactKeysAllowExtra(raceState, ["incidents"], ["incidentLimit"], "raceState");
  const pitService = asRecord(root.pitService, "pitService");
  // S5: gevraagde reparatie en fast-repair-tellers zijn additief; de drie
  // bestaande velden blijven verplicht zodat een oude connector niets merkt.
  exactKeysAllowExtra(pitService, ["pitServiceFlagsRaw", "requiredRepairSeconds", "optionalRepairSeconds"], ["repairSecondsRequested", "optionalRepairSecondsRequested", "fastRepairAvailable", "fastRepairUsed"], "pitService");

  // 0.7.2.0 — de meetreeksen worden rij voor rij gelezen. Een kapotte rij kost
  // alleen die rij; de uitslag gaat mee terug naar de connector in het
  // ACK-antwoord. Een reeks die als geheel onbruikbaar is (geen array, te lang)
  // levert een blockError op en verder geen rijen.
  const measurementReport = {
    events: parseMeasurementEventsReport(root.measurementEvents),
    laps: parseLapSummariesReport(root.lapSummaries, {
      observationCapture: options.observationCapture,
      authenticatedDeviceId: options.authenticatedDeviceId,
    }),
  };
  if (measurementReport.events.blockError) {
    console.warn("[ingest] measurementEvents-reeks afgekeurd:", measurementReport.events.blockError);
  }
  if (measurementReport.laps.blockError) {
    console.warn("[ingest] lapSummaries-reeks afgekeurd:", measurementReport.laps.blockError);
  }

  const normalized: NormalizedTelemetryEnvelope = {
    protocolVersion: 3,
    sequence,
    capturedAt,
    transportSessionId,
    raceRunId: null,
    eventId: null,
    teamId: null,
    deviceId: null,
    ownerUserId: null,
    authority: null,
    deviceRole: null,
    identity: {
      currentDriverId: nullableText(identity.currentDriverId, "identity.currentDriverId"),
      currentDriverName: nullableText(identity.currentDriverName, "identity.currentDriverName"),
      carId: nullableText(identity.carId, "identity.carId"),
      carName: nullableText(identity.carName, "identity.carName"),
      trackName: nullableText(identity.trackName, "identity.trackName"),
      trackConfig: nullableText(identity.trackConfig, "identity.trackConfig"),
      trackId: identity.trackId == null ? null : numberValue(identity.trackId, "identity.trackId", { integer: true, min: 1, max: 2147483647 }),
    },
    session: {
      isInCar: booleanValue(session.isInCar, "session.isInCar"),
      sessionTimeSeconds: v3Number(session.sessionTimeSeconds, "session.sessionTimeSeconds", { nullable: true, min: 0, max: 604800, sentinels: [-1] }),
      sessionTimeRemainingSeconds: v3Number(session.sessionTimeRemainingSeconds, "session.sessionTimeRemainingSeconds", { nullable: true, min: 0, max: 604800, sentinels: [-1, 604800] }),
      sessionLapsRemaining: v3Number(session.sessionLapsRemaining, "session.sessionLapsRemaining", { nullable: true, integer: true, min: 0, max: 100000, sentinels: [-1, 32767] }),
      flags: v3Flags(session.flags, "session.flags"),
      sessionState: v3SessionState(session.sessionState),
      primaryFlag: v3OptionalText(session.primaryFlag, "session.primaryFlag", 32),
      flagColour: v3OptionalText(session.flagColour, "session.flagColour", 16),
      flagSeverity: v3OptionalNumber(session.flagSeverity, "session.flagSeverity", { integer: true, min: 0, max: 99 }),
      startLights: v3OptionalNumber(session.startLights, "session.startLights", { integer: true, min: 0, max: 10 }),
      pitLaneOpen: v3OptionalBoolean(session.pitLaneOpen, "session.pitLaneOpen"),
      isStartSequence: session.isStartSequence === undefined || session.isStartSequence === null
        ? false
        : booleanValue(session.isStartSequence, "session.isStartSequence"),
      // 0.7.6.6 — sessiesoort (Practice/Race/Test). Additief en optioneel: zonder
      // deze sleutel verandert er niets aan een oudere connector, en de leerketen
      // weigert zelf alles zonder soort in plaats van te gokken.
      sessionType: v3OptionalText(session.sessionType, "session.sessionType", 32),
      observedSessionId: v3OptionalText(session.observedSessionId, "session.observedSessionId", 120),
    },
    timing: {
      currentLapElapsedSeconds: v3Number(timing.currentLapElapsedSeconds, "timing.currentLapElapsedSeconds", { nullable: true, min: Number.EPSILON, max: 86400, sentinels: [0, -1] }),
      lastLapTimeSeconds: v3Number(timing.lastLapTimeSeconds, "timing.lastLapTimeSeconds", { nullable: true, min: Number.EPSILON, max: 86400, sentinels: [0, -1] }),
      bestLapTimeSeconds: v3Number(timing.bestLapTimeSeconds, "timing.bestLapTimeSeconds", { nullable: true, min: Number.EPSILON, max: 86400, sentinels: [0, -1] }),
      completedLaps: v3Number(timing.completedLaps, "timing.completedLaps", { nullable: true, integer: true, min: 0, max: 100000, sentinels: [-1] }),
      sector1Seconds: v3OptionalNumber(timing.sector1Seconds, "timing.sector1Seconds", { min: Number.EPSILON, max: 86400, sentinels: [0, -1] }),
      sector2Seconds: v3OptionalNumber(timing.sector2Seconds, "timing.sector2Seconds", { min: Number.EPSILON, max: 86400, sentinels: [0, -1] }),
      sector3Seconds: v3OptionalNumber(timing.sector3Seconds, "timing.sector3Seconds", { min: Number.EPSILON, max: 86400, sentinels: [0, -1] }),
    },
    position: {
      position: v3Number(position.position, "position.position", { nullable: true, integer: true, min: 1, max: 1000, sentinels: [0, -1] }),
      classPosition: v3Number(position.classPosition, "position.classPosition", { nullable: true, integer: true, min: 1, max: 1000, sentinels: [0, -1] }),
      // Optioneel veld met een teken: negatief is geldig (auto vóór de speler).
      // Een niet-numerieke waarde maakt alleen dit veld leeg, nooit het frame.
      gapToLeaderSeconds: v3SignedGap(position.gapToLeaderSeconds, "position.gapToLeaderSeconds"),
    },
    track: {
      lapDistancePct: v3Number(track.lapDistancePct, "track.lapDistancePct", { nullable: true, min: 0, max: 1, sentinels: [-1] }),
      trackSurface: v3Enum(track.trackSurface, trackSurfaceValues, "track.trackSurface"),
      onPitRoad: v3Boolean(track.onPitRoad, "track.onPitRoad"),
    },
    fuel: {
      fuelLitres: v3Number(fuel.fuelLitres, "fuel.fuelLitres", { nullable: true, min: 0, max: 250, sentinels: [-1] }),
      fuelPct: v3Number(fuel.fuelPct, "fuel.fuelPct", { nullable: true, min: 0, max: 1, sentinels: [-1] }),
      fuelPerLapLitres: v3OptionalNumber(fuel.fuelPerLapLitres, "fuel.fuelPerLapLitres", { min: 0, max: 100, sentinels: [-1] }),
      lapsRemaining: v3OptionalNumber(fuel.lapsRemaining, "fuel.lapsRemaining", { min: 0, max: 100000, sentinels: [-1] }),
      fuelCapacityLitres: v3OptionalNumber(fuel.fuelCapacityLitres, "fuel.fuelCapacityLitres", { min: 0, max: 300, sentinels: [-1] }),
    },
    raceState: {
      incidents: v3Number(raceState.incidents, "raceState.incidents", { nullable: true, integer: true, min: 0, max: 100000, sentinels: [-1] }),
      incidentLimit: v3OptionalNumber(raceState.incidentLimit, "raceState.incidentLimit", { integer: true, min: 0, max: 1000, sentinels: [-1] }),
    },
    pitService: {
      pitServiceFlagsRaw: v3Number(pitService.pitServiceFlagsRaw, "pitService.pitServiceFlagsRaw", { nullable: true, integer: true, min: 0, max: 2147483647, sentinels: [-1] }),
      requiredRepairSeconds: v3Number(pitService.requiredRepairSeconds, "pitService.requiredRepairSeconds", { nullable: true, min: 0, max: 86400, sentinels: [-1] }),
      optionalRepairSeconds: v3Number(pitService.optionalRepairSeconds, "pitService.optionalRepairSeconds", { nullable: true, min: 0, max: 86400, sentinels: [-1] }),
      repairSecondsRequested: v3OptionalNumber(pitService.repairSecondsRequested, "pitService.repairSecondsRequested", { min: 0, max: 86400, sentinels: [-1] }),
      optionalRepairSecondsRequested: v3OptionalNumber(pitService.optionalRepairSecondsRequested, "pitService.optionalRepairSecondsRequested", { min: 0, max: 86400, sentinels: [-1] }),
      fastRepairAvailable: v3OptionalNumber(pitService.fastRepairAvailable, "pitService.fastRepairAvailable", { integer: true, min: 0, max: 255, sentinels: [-1] }),
      fastRepairUsed: v3OptionalNumber(pitService.fastRepairUsed, "pitService.fastRepairUsed", { integer: true, min: 0, max: 255, sentinels: [-1] }),
    },
    opponents: parseOpponents(root.opponents, "payload.opponents"),
    paceCapture: parsePaceCapture(root.paceCapture),
    lapTimes: parseLapTimesNeverFatal(root.lapTimes),
    vehicle: parseVehicleTelemetry(root.vehicle),
    // De drie optionele meetblokken zijn nooit fataal: een fout in één blok kost
    // alleen dat blok, niet het frame met ronde, brandstof en positie.
    tyres: parseTyresNeverFatal(root.tyres),
    brakes: parseBrakesNeverFatal(root.brakes),
    weather: parseWeatherNeverFatal(root.weather),
    source: parseSourceBlock(root.source),
    // 0.8.0 — additief. `schemaRevision` is een kale teller en wordt strikt
    // gelezen (een verkeerd type is een framefout); de vier blokken eronder zijn
    // nooit fataal. Ze worden niet in `simhub_telemetry_latest` opgeslagen: de
    // ingest geeft de twee meetreeksen als aparte RPC-parameters door.
    schemaRevision: parseSchemaRevision(root.schemaRevision),
    capabilities: parseCapabilitiesNeverFatal(root.capabilities),
    environment: parseEnvironmentNeverFatal(root.environment),
    pitVisits: parsePitVisitsNeverFatal(root.pitVisits),
    sectorProgress: parseSectorProgressNeverFatal(root.sectorProgress),
    measurementEvents: measurementReport.events.rows.length ? measurementReport.events.rows : null,
    lapSummaries: measurementReport.laps.rows.length ? measurementReport.laps.rows : null,
    measurementReport,
  };
  normalized.stopEvidence = parseStopEvidence(root.stopEvidence, normalized);
  return normalized;
};

const v12FlagToFlags = (flag: SimHubFlag, path: string): SimHubRaceFlag[] | null => {
  if (flag === "unknown") return null;
  if (!raceFlagValues.has(flag as SimHubRaceFlag)) throw new Error(`${path} is invalid`);
  return [flag as SimHubRaceFlag];
};

const normalizeV12Envelope = (env: SimHubTelemetryEnvelope): NormalizedTelemetryEnvelope => {
  const sessionLapsRemaining = env.telemetry.estimatedLapsRemaining !== null && Number.isInteger(env.telemetry.estimatedLapsRemaining)
    ? env.telemetry.estimatedLapsRemaining
    : null;
  return {
    protocolVersion: env.protocolVersion,
    sequence: env.sequence,
    capturedAt: env.capturedAt,
    transportSessionId: env.race.sessionId,
    raceRunId: null,
    eventId: null,
    teamId: null,
    deviceId: null,
    ownerUserId: null,
    authority: null,
    deviceRole: null,
    identity: {
      currentDriverId: env.race.currentDriverId,
      currentDriverName: env.race.currentDriverName,
      carId: env.race.carId,
      carName: env.race.carName,
      trackName: env.race.trackName,
      trackConfig: env.race.trackConfig,
    },
    session: {
      isInCar: env.telemetry.isInCar,
      sessionTimeSeconds: env.telemetry.sessionTimeSeconds,
      sessionTimeRemainingSeconds: null,
      sessionLapsRemaining,
      flags: v12FlagToFlags(env.telemetry.flag, "telemetry.flag"),
      sessionState: "unknown",
    },
    timing: {
      currentLapElapsedSeconds: null,
      lastLapTimeSeconds: env.telemetry.lapTimeSeconds,
      bestLapTimeSeconds: null,
      completedLaps: env.telemetry.completedLaps,
    },
    position: {
      position: env.telemetry.position,
      classPosition: env.telemetry.classPosition,
      gapToLeaderSeconds: null,
    },
    track: {
      lapDistancePct: null,
      trackSurface: "unknown",
      onPitRoad: env.telemetry.inPitLane,
    },
    fuel: {
      fuelLitres: env.telemetry.fuelLitres,
      fuelPct: null,
    },
    raceState: { incidents: env.telemetry.incidents },
    pitService: {
      pitServiceFlagsRaw: null,
      requiredRepairSeconds: null,
      optionalRepairSeconds: null,
    },
    opponents: null,
    // Ook bij v1/v2 is de herkomst bekend (source.simHubVersion zat al in die
    // payload). connectorVersion bestaat daar niet: dat veld is met 0.8.0 in het
    // v3-contract gekomen en blijft hier dus null.
    source: {
      connectorId: env.source.connectorId,
      simHubVersion: env.source.simHubVersion,
      connectorVersion: null,
      game: env.source.game,
    },
  };
};

/**
 * Eén optionele versietekst uit het herkomstblok. Nooit fataal: dit is
 * decoratie, geen voorwaarde voor het frame. Leeg of te lang (de kolom eist
 * 1-60 tekens) wordt null, zodat "onbekend" geen verzonnen versie wordt.
 */
const sourceText = (value: unknown, path: string, max: number, label: string): string | null => {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    console.warn(`[ingest] ${label} is geen tekst, veld leeggemaakt`, { pad: path });
    return null;
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max) {
    console.warn(`[ingest] ${label} valt buiten 1-${max} tekens, veld leeggemaakt`, { pad: path });
    return null;
  }
  return trimmed;
};

/**
 * Het optionele `source`-blok van een V3-frame.
 *
 * `simHubVersion` is de versie van SimHub zelf, `connectorVersion` die van deze
 * connector. Ze stonden tot 2026-10-31 door elkaar: de v3-payload had geen
 * herkomstblok, dus de database viel terug op de apparaatnaam. Beide velden zijn
 * nullable en dit blok is nooit fataal — een kapotte versie kost geen frame.
 *
 * Onbekende sleutels in het blok worden genegeerd (niet geweigerd): dit blok is
 * additief en mag groeien zonder dat een oudere Edge het frame afkeurt.
 */
export const parseSourceBlock = (value: unknown): TelemetrySourceInfo | null => {
  if (value === undefined || value === null) return null;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    console.warn("[ingest] source-blok is geen object, genegeerd");
    return null;
  }
  const source = value as Record<string, unknown>;
  const info: TelemetrySourceInfo = {
    connectorId: sourceText(source.connectorId, "source.connectorId", 120, "connectorId"),
    simHubVersion: sourceText(source.simHubVersion, "source.simHubVersion", 60, "simHubVersion"),
    connectorVersion: sourceText(source.connectorVersion, "source.connectorVersion", 60, "connectorVersion"),
    game: sourceText(source.game, "source.game", 32, "game"),
  };
  if (!info.connectorId && !info.simHubVersion && !info.connectorVersion && !info.game) return null;
  return info;
};

export const normalizeTelemetryEnvelope = (input: unknown): NormalizedTelemetryEnvelope => {
  const root = asRecord(input, "payload");
  const version = root.protocolVersion;
  if (version === 3) return parseTelemetryV3Envelope(input);
  if (version === 1 || version === 2) return normalizeV12Envelope(parseTelemetryEnvelope(input));
  throw new Error("unsupported protocolVersion");
};

export const normalizePairCode = (value: unknown): string => {
  if (typeof value !== "string") return "";
  return value.toUpperCase().replace(/[^A-Z0-9]/g, "");
};

export const randomPairCode = (): string => {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  const raw = Array.from(bytes, (byte) => alphabet[byte % alphabet.length]).join("");
  return `${raw.slice(0, 4)}-${raw.slice(4)}`;
};

export const randomDeviceToken = (): string => {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let binary = "";
  bytes.forEach((byte) => { binary += String.fromCharCode(byte); });
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
};

export const deviceToken = (request: Request): string => {
  const authorization = request.headers.get("authorization") || "";
  if (!authorization.toLowerCase().startsWith("bearer ")) return "";
  const token = authorization.slice(7).trim();
  return token.length >= 32 && token.length <= 160 ? token : "";
};

export const sha256Hex = async (value: string): Promise<string> => {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
};

const edgeRateWindowStarted = new Float64Array(4096);
const edgeRateCounts = new Uint32Array(4096);
export const consumeEdgeRateLimit = async (identifier: string, limit: number, windowMs: number): Promise<boolean> => {
  const digest = await sha256Hex(identifier);
  const shard = Number.parseInt(digest.slice(0, 3), 16);
  const now = Date.now();
  if (!edgeRateWindowStarted[shard] || now - edgeRateWindowStarted[shard] >= windowMs) {
    edgeRateWindowStarted[shard] = now;
    edgeRateCounts[shard] = 0;
  }
  if (edgeRateCounts[shard] >= limit) return false;
  edgeRateCounts[shard] += 1;
  return true;
};

export const allowedOrigins = (): Set<string> => new Set(
  (globalThis as { Deno?: { env: { get(name: string): string | undefined } } }).Deno?.env.get("SIMHUB_ALLOWED_ORIGINS")
    ?.split(",").map((origin) => origin.trim()).filter(Boolean)
  ?? ["https://3stripemotorsport.cc", "https://www.3stripemotorsport.cc", "http://localhost:8080", "http://127.0.0.1:8080"]
);

export const corsHeadersFor = (request: Request): Record<string, string> => {
  const origin = request.headers.get("origin");
  const allowed = allowedOrigins();
  return {
    "Access-Control-Allow-Origin": origin && allowed.has(origin) ? origin : "https://3stripemotorsport.cc",
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
};

export const assertAllowedOrigin = (request: Request) => {
  const origin = request.headers.get("origin");
  if (origin && !allowedOrigins().has(origin)) throw new Error("origin_not_allowed");
};

export const jsonResponse = (request: Request, body: unknown, status = 200): Response => new Response(JSON.stringify(body), {
  status,
  headers: { ...corsHeadersFor(request), "Content-Type": "application/json", "Cache-Control": "no-store" },
});

export const readBoundedJson = async (request: Request, maxBytes = 24576): Promise<unknown> => {
  const contentType = request.headers.get("content-type")?.toLowerCase() ?? "";
  if (!contentType.includes("application/json")) throw new Error("unsupported_media_type");
  const declared = Number(request.headers.get("content-length") || 0);
  if (declared > maxBytes) throw new Error("payload_too_large");
  const raw = await request.text();
  if (encoder.encode(raw).byteLength > maxBytes) throw new Error("payload_too_large");
  try { return JSON.parse(raw); } catch { throw new Error("invalid_json"); }
};
