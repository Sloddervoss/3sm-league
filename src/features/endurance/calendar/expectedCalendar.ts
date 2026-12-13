import type { Round } from "../repository/roundInterest";
import {
  catalogTodayAmsterdam,
  nextCatalogStart,
  type IRacingCatalogEvent,
} from "./iracingCatalogPresentation";

/** Eén tegel in de kalender: een echt catalogusevent of een verwachte maand-race. */
export type CalendarEntry =
  | { kind: "event"; event: IRacingCatalogEvent }
  | { kind: "expected"; round: Round };

export type CatalogLanguage = "nl" | "en";

/** Alleen een round zonder officieel event is nog een verwachte maand-race. */
export const isExpectedRound = (round: Round): boolean =>
  Boolean(round.expectedMonth && !round.event);

export const expectedMonthKey = (round: Round): string =>
  (round.expectedMonth ?? "").slice(0, 7);

/** Maandlabel in UTC: nooit een verzonnen dag, en geen DST-verschuiving. */
export const expectedMonthLabel = (round: Round, language: CatalogLanguage): string =>
  new Intl.DateTimeFormat(language === "en" ? "en-GB" : "nl-NL", {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(`${round.expectedMonth}-01T00:00:00Z`));

/** Canonieke special-alias uit de round-key, bv. special:2027:daytona-24 → daytona-24. */
export const expectedRoundAlias = (round: Round): string => {
  const parts = round.key.split(":");
  return parts.length >= 3 ? parts.slice(2).join(":") : round.key;
};

/**
 * Een verwachte maand-race mag nooit naast het echte event blijven staan.
 * De database koppelt een round bij overgang aan het officiële event; deze
 * frontendguard vangt een verouderde cache op waarin dat event al zichtbaar is
 * maar de round nog geen event-id heeft.
 */
export const isExpectedRoundShadowed = (
  round: Round,
  events: readonly Pick<IRacingCatalogEvent, "source_key">[],
): boolean => {
  if (!round.expectedMonth) return false;
  const year = round.expectedMonth.slice(0, 4);
  const alias = expectedRoundAlias(round);
  const prefix = `iracing:${year}:${alias}`;
  return events.some(
    (event) => event.source_key === prefix || event.source_key.startsWith(`${prefix}:`),
  );
};

/**
 * Minimale eventvorm voor de gedeelde kaartvisual. Er wordt géén poster,
 * tijdslot of officiële URL verzonnen: alleen de bestaande fallbackvisual.
 */
export const expectedVisualEvent = (round: Round): IRacingCatalogEvent => {
  const month = round.expectedMonth ?? "";
  const year = Number(month.slice(0, 4)) || new Date().getUTCFullYear();
  return {
    id: `expected:${round.key}`,
    source_key: `iracing:${year}:${expectedRoundAlias(round)}`,
    name: round.track,
    year,
    circuit: round.track,
    configuration: null,
    event_start_date: null,
    event_end_date: null,
    duration_minutes: null,
    class_ids: round.classes,
    local_class_ids: [],
    local_car_ids: [],
    cars: [],
    team_event: true,
    official_url: null,
    poster_url: null,
    availability_status: "date_only",
    source_updated_at: null,
    last_seen_at: new Date(0).toISOString(),
    active: true,
    slots: [],
    selectedEventId: null,
    selectedSlotId: null,
  };
};

/** Zoektekst met zowel de maandnaam als de ruwe maandsleutel. */
export const expectedSearchText = (round: Round, language: CatalogLanguage): string => {
  const month = expectedMonthLabel(round, language);
  const monthEn = expectedMonthLabel(round, "en");
  const kind = language === "en" ? "expected special event" : "verwacht special event";
  return `${round.track} ${month} ${monthEn} ${expectedMonthKey(round)} ${kind}`;
};

/**
 * Sorteerdag voor de kalender. Verwachte races krijgen de laatste dag van hun
 * maand (…-32), zodat ze na alle getimede races van die maand staan en vóór de
 * races van de volgende maand. Echte races gebruiken hun Amsterdamse kalenderdag,
 * zodat de sortering niet op UTC of zomertijd verspringt.
 */
const entrySortDay = (entry: CalendarEntry, now: Date): string => {
  if (entry.kind === "expected") {
    const key = expectedMonthKey(entry.round);
    return key ? `${key}-32` : "9999-12-31";
  }
  const next = nextCatalogStart(entry.event, now);
  if (!Number.isFinite(next)) return "9999-12-31";
  return catalogTodayAmsterdam(new Date(next));
};

/** Sorteert events op hun volgende start en plaatst verwachte races per maand erna. */
export const sortCalendarEntries = <T extends CalendarEntry>(
  entries: readonly T[],
  now: Date = new Date(),
): T[] =>
  [...entries].sort((a, b) => {
    const dayA = entrySortDay(a, now);
    const dayB = entrySortDay(b, now);
    if (dayA !== dayB) return dayA < dayB ? -1 : 1;
    if (a.kind !== b.kind) return a.kind === "expected" ? 1 : -1;
    if (a.kind === "event" && b.kind === "event") {
      const delta = nextCatalogStart(a.event, now) - nextCatalogStart(b.event, now);
      if (delta) return delta;
    }
    const nameA = a.kind === "expected" ? a.round.track : a.event.name;
    const nameB = b.kind === "expected" ? b.round.track : b.event.name;
    return nameA.localeCompare(nameB);
  });