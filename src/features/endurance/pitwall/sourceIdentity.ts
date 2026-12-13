import { useRef } from "react";

/**
 * Bronidentiteit voor retentie, cache, timers en bewaarde reeksen.
 *
 * Een pitwall-frame is niet altijd compleet: de connector kan in één poll
 * `transportSessionId`, de auto of de rijder missen zonder dat er iets is
 * gewisseld. Zo'n kort ontbrekend veld mag geen remount, cachewissel of verlies
 * van bewezen historie veroorzaken. Daarom onthouden we per deel alleen de
 * laatst *bewezen* waarde en vervangen we die uitsluitend door een andere
 * bekende waarde. Ontbrekend is "onbekend", niet "anders".
 *
 * Wat hier bewaard wordt is identiteit, nooit een actuele meting: de hook geeft
 * geen oude `v3`, strategie of liters terug. `verified` zegt alleen of alle
 * delen nu bekend zijn of binnen de korte hold vallen; een langere leemte maakt
 * de bron onbevestigd, maar wist de sleutel niet — anders zou juist een
 * datagat de historie weggooien.
 */
export const SOURCE_HOLD_MS = 10_000;

export type SourcePart = "session" | "car" | "track";
export type SourceParts = Record<SourcePart, string | null>;

/** Interne atomen: een circuit mag niet van representatie wisselen als één veld ontbreekt. */
type SourceAtom = "session" | "car" | "trackId" | "trackName" | "trackConfig";
type SourceAtoms = Record<SourceAtom, string | null>;
export type TrackForm = "id" | "name";

export type SourceInput = {
  /** Ingest-sessie (`telemetry.session_id`), anders de transport-sessie. */
  session?: string | null;
  /** Fysieke auto (`identity.carId` of `team.car_id`); nooit een rugnummer of naam. */
  car?: string | null;
  trackId?: number | string | null;
  trackConfig?: string | null;
  trackName?: string | null;
  /** Persoonlijke reeks; hoort niet in de voertuigsleutel. */
  driver?: string | null;
};

export type SourceSnapshot = {
  scope: string;
  parts: SourceParts;
  /** Stabiele sleutel voor retentie/cache; wijzigt alleen bij een bewezen wissel. */
  key: string;
  driver: string | null;
  driverKey: string;
  /** De sleutel is aantoonbaar anders dan de vorige stand. */
  changed: boolean;
  /** Eerste frame binnen deze scope (geen vorige identiteit). */
  first: boolean;
  /** Delen die nu ontbreken maar binnen de hold uit de vorige stand komen. */
  held: SourcePart[];
  /** Alle delen zijn nu bekend of vallen binnen de korte hold. */
  verified: boolean;
  /** Laatste bewezen observatie per atoom; -Infinity als nooit gezien. */
  seenAt: Record<SourceAtom, number>;
  /** Gekozen circuitrepresentatie; blijft binnen de scope gelijk. */
  trackForm: TrackForm | null;
  /** Bewaarde atomen, inclusief de niet-gebruikte circuitrepresentatie. */
  atoms: SourceAtoms;
};

const PARTS: readonly SourcePart[] = ["session", "car", "track"];
const ATOMS: readonly SourceAtom[] = ["session", "car", "trackId", "trackName", "trackConfig"];

const text = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
};

/** Ingest-sessie heeft voorrang; transport is alleen de terugval als die ontbreekt. */
export function telemetrySession(sessionId: unknown, transportSessionId: unknown): string | null {
  return text(sessionId) ?? text(transportSessionId);
}

const trackIdText = (value: SourceInput["trackId"]): string | null => {
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : null;
  return text(value);
};

const atomsFrom = (input: SourceInput): SourceAtoms => ({
  session: text(input.session),
  car: text(input.car),
  trackId: trackIdText(input.trackId),
  trackName: text(input.trackName),
  trackConfig: text(input.trackConfig),
});

const composeTrack = (atoms: SourceAtoms, form: TrackForm | null): string | null => {
  const base = form === "id" && atoms.trackId != null
    ? `id:${atoms.trackId}`
    : form === "name" && atoms.trackName != null
      ? `name:${atoms.trackName}`
      : null;
  if (base == null) return null;
  return atoms.trackConfig != null ? `${base}|${atoms.trackConfig}` : base;
};

const partsFrom = (atoms: SourceAtoms, form: TrackForm | null): SourceParts => ({
  session: atoms.session,
  car: atoms.car,
  track: composeTrack(atoms, form),
});

export function sourceKeyFor(scope: string, parts: SourceParts): string {
  return JSON.stringify([scope, parts.session, parts.car, parts.track]);
}

/**
 * Bouw de invoer uit het genormaliseerde frame en de losse servervelden.
 * De v3-identiteit is leidend; een ontbrekend veld valt terug op hetzelfde
 * frame se serverveld. Rugnummer en weergavenaam zijn bewust geen identiteit.
 */
export function sourceInputFromV3(
  v3: {
    transportSessionId?: string;
    identity?: {
      trackId?: number | null;
      trackConfig?: string | null;
      trackName?: string | null;
      carId?: string | null;
      carName?: string | null;
      currentDriverId?: string | null;
    } | null;
  } | null | undefined,
  fallback: SourceInput = {},
): SourceInput {
  return {
    session: telemetrySession(fallback.session, v3?.transportSessionId),
    car: text(v3?.identity?.carId) ?? text(fallback.car),
    trackId: v3?.identity?.trackId ?? fallback.trackId ?? null,
    trackConfig: text(v3?.identity?.trackConfig) ?? text(fallback.trackConfig),
    trackName: text(v3?.identity?.trackName) ?? text(fallback.trackName),
    driver: text(v3?.identity?.currentDriverId) ?? text(fallback.driver),
  };
}

const withinHold = (atoms: SourceAtoms, seenAt: Record<SourceAtom, number>, atom: SourceAtom, now: number): boolean =>
  atoms[atom] != null && now - seenAt[atom] <= SOURCE_HOLD_MS;

/**
 * Pure overgang. `previous` is de vorige opgeloste stand binnen dezelfde scope.
 * Alleen twee bekende, verschillende waarden bewijzen een wissel.
 */
export function resolveSource(
  previous: SourceSnapshot | null,
  scope: string,
  input: SourceInput,
  now = Date.now(),
): SourceSnapshot {
  const observed = atomsFrom(input);

  if (!previous || previous.scope !== scope) {
    const trackForm: TrackForm | null = observed.trackId != null ? "id" : observed.trackName != null ? "name" : null;
    const seenAt = Object.fromEntries(
      ATOMS.map((atom) => [atom, observed[atom] != null ? now : -Infinity]),
    ) as Record<SourceAtom, number>;
    const parts = partsFrom(observed, trackForm);
    const driver = text(input.driver);
    return {
      scope,
      parts,
      key: sourceKeyFor(scope, parts),
      driver,
      driverKey: driver ?? "",
      changed: true,
      first: true,
      held: [],
      verified: PARTS.every((part) => parts[part] != null),
      seenAt,
      trackForm,
      atoms: observed,
    };
  }

  const atoms: SourceAtoms = { ...previous.atoms };
  const seenAt: Record<SourceAtom, number> = { ...previous.seenAt };
  const heldAtoms = new Set<SourceAtom>();

  for (const atom of ATOMS) {
    const next = observed[atom];
    if (next != null) {
      atoms[atom] = next;
      seenAt[atom] = now;
    } else if (atoms[atom] != null && now - seenAt[atom] <= SOURCE_HOLD_MS) {
      heldAtoms.add(atom);
    }
  }

  // De eenheid waarmee het circuit is vastgesteld blijft gelijk. Zo wisselt een
  // frame met alleen een tracknaam niet van sleutel wanneer trackId ontbreekt.
  const trackForm: TrackForm | null = previous.trackForm
    ?? (atoms.trackId != null ? "id" : atoms.trackName != null ? "name" : null);
  const parts = partsFrom(atoms, trackForm);
  const key = sourceKeyFor(scope, parts);

  const held: SourcePart[] = [];
  if (heldAtoms.has("session")) held.push("session");
  if (heldAtoms.has("car")) held.push("car");
  if (trackForm === "id" ? heldAtoms.has("trackId") : trackForm === "name" ? heldAtoms.has("trackName") : false) {
    held.push("track");
  }

  const trackObserved = trackForm === "id" ? withinHold(atoms, seenAt, "trackId", now)
    : trackForm === "name" ? withinHold(atoms, seenAt, "trackName", now)
      : false;
  const driver = text(input.driver) ?? previous.driver;

  return {
    scope,
    parts,
    key,
    driver,
    driverKey: driver ?? "",
    changed: key !== previous.key,
    first: false,
    held,
    verified: withinHold(atoms, seenAt, "session", now) && withinHold(atoms, seenAt, "car", now) && trackObserved,
    seenAt,
    trackForm,
    atoms,
  };
}

/**
 * Houd de bronidentiteit binnen één component/scope vast. Geen netwerk, geen
 * timer: alleen het frame dat de aanroeper al heeft.
 */
export function useSourceIdentity(scope: string, input: SourceInput, now = Date.now()): SourceSnapshot {
  const previous = useRef<SourceSnapshot | null>(null);
  const next = resolveSource(previous.current, scope, input, now);
  previous.current = next;
  return next;
}
