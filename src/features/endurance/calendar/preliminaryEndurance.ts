import schedule from "./preliminary2027S1.json";
import { catalogTodayAmsterdam, type IRacingCatalogEvent } from "./iracingCatalogPresentation";

const seasonStart = Date.UTC(2026, 11, 15);
const dayMs = 86_400_000;
const dateString = (instant: number) => new Date(instant).toISOString().slice(0, 10);
const catalogSlug = (slug: string) => slug === "imsa-michelin-pilot-challenge-series" ? "imsa-michelin-pilot-challenge" : slug;
const names: Record<number, string> = {
  419: "IMSA Endurance Series", 331: "Global Endurance Tour", 584: "Production Endurance Challenge",
  572: "IMSA Sportscar Endurance Challenge", 492: "IMSA Michelin Pilot Challenge", 237: "GT Endurance Series by Simucube",
};

export function preliminaryEnduranceWeeks(events: readonly IRacingCatalogEvent[], today: string) {
  return schedule.flatMap(({ id, slug, source, weeks }) => weeks.flatMap(([rawWeek, track]) => {
    const week = Number(rawWeek);
    const start = dateString(seasonStart + (week - 1) * 7 * dayMs);
    const end = dateString(seasonStart + (week * 7 - 1) * dayMs);
    if (end < today) return [];
    const prefix = `iracing:${2027}:${catalogSlug(slug)}:`;
    const covered = events.some((event) => event.active && event.availability_status === "exact_slots"
      && event.source_key.startsWith(prefix)
      && new RegExp(`:week${week - 1}:`).test(event.source_key)
      && event.slots.some((slot) => slot.active && catalogTodayAmsterdam(new Date(slot.session_start_at)) >= start
        && catalogTodayAmsterdam(new Date(slot.session_start_at)) <= end));
    return covered ? [] : [{ id, slug, name: names[id], week, track: String(track), start, end, source }];
  })).sort((a, b) => a.week - b.week || a.name.localeCompare(b.name));
}

export function preliminaryCatalogCards(events: readonly IRacingCatalogEvent[], today: string): IRacingCatalogEvent[] {
  return preliminaryEnduranceWeeks(events, today).map((row) => ({
    id: `preview:${row.id}:${row.week}`, source_key: `iracing:2027:${catalogSlug(row.slug)}:week${row.week - 1}:preview`,
    name: `${row.name} — ${row.track}`, year: 2027, circuit: row.track, configuration: null,
    event_start_date: row.start, event_end_date: row.end, duration_minutes: null, class_ids: [], local_class_ids: [],
    local_car_ids: [], cars: [], team_event: true, official_url: row.source, poster_url: null,
    availability_status: "date_only", source_updated_at: null, last_seen_at: "2026-12-11T00:00:00Z", active: true,
    slots: [], selectedEventId: null, selectedSlotId: null,
  }));
}
