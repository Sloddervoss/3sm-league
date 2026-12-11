import { useMemo } from "react";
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
    return covered ? [] : [{ id, name: names[id], week, track: String(track), start, end, source }];
  })).sort((a, b) => a.week - b.week || a.name.localeCompare(b.name));
}

export function PreliminaryEnduranceSchedule({ events, now, language }: {
  events: readonly IRacingCatalogEvent[]; now: Date; language: "nl" | "en";
}) {
  const today = catalogTodayAmsterdam(now);
  const rows = useMemo(() => preliminaryEnduranceWeeks(events, today), [events, today]);
  if (!rows.length) return null;
  const nl = language === "nl";
  const date = new Intl.DateTimeFormat(nl ? "nl-NL" : "en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
  return <section aria-labelledby="preliminary-endurance-title" className="space-y-3 rounded-xl border border-white/10 bg-white/5 p-4">
    <h2 id="preliminary-endurance-title" className="font-heading text-xl font-black text-white">{nl ? "Voorlopig schema · 2027 Seizoen 1" : "Preliminary schedule · 2027 Season 1"}</h2>
    <p className="text-sm text-gray-300">{nl ? "Raceweken en circuits. Starttijden en inschrijving volgen zodra iRacing de tijdsloten bevestigt." : "Race weeks and tracks. Start times and registration follow once iRacing confirms the time slots."}</p>
    <ul className="divide-y divide-white/10">
      {rows.map((row) => <li key={`${row.id}:${row.week}`} className="grid gap-1 py-2 text-sm sm:grid-cols-[minmax(12rem,1fr)_2fr]">
        <span className="text-gray-300">{date.formatRange(new Date(row.start), new Date(row.end))}</span>
        <span><a className="font-medium text-orange-300 hover:underline" href={row.source} target="_blank" rel="noreferrer">{row.name}</a><span className="text-gray-300"> · {row.track}</span></span>
      </li>)}
    </ul>
  </section>;
}
