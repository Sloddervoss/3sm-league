import { useQuery } from "@tanstack/react-query";
import seed from "./preliminary2027S1.json";
import { catalogTodayAmsterdam, type IRacingCatalogEvent } from "./iracingCatalogPresentation";

type PreviewFeed = typeof seed;
const datePattern = /^20\d\d-\d\d-\d\d$/;
export function isPreviewFeed(value: unknown): value is PreviewFeed {
  if (!value || typeof value !== "object") return false;
  const { source, rows } = value as PreviewFeed;
  return source === "https://members-assets.iracing.com/public/schedulepdf/SeasonSchedule.pdf"
    && Array.isArray(rows) && rows.length > 0 && rows.length <= 250
    && rows.every((r) => r && typeof r.slug === "string" && /^[a-z0-9-]+$/.test(r.slug)
      && typeof r.name === "string" && typeof r.track === "string"
      && Number.isInteger(r.year) && r.year >= 2026 && r.year <= 2099
      && typeof r.start === "string" && typeof r.end === "string" && datePattern.test(r.start) && datePattern.test(r.end)
      && Date.parse(r.end) - Date.parse(r.start) === 6 * 86_400_000)
    && new Set(rows.map((r) => `${r.slug}:${r.start}`)).size === rows.length;
}

export function usePreliminaryEnduranceFeed() {
  return useQuery({ queryKey: ["iracing-preview-feed"], queryFn: async () => {
    const response = await fetch("/downloads/iracing-endurance-preview.json", { cache: "no-cache" });
    if (!response.ok) throw new Error("Preview unavailable");
    const feed: unknown = await response.json();
    if (!isPreviewFeed(feed)) throw new Error("Invalid preview feed");
    return feed;
  }, retry: false, staleTime: 300_000, refetchInterval: 300_000 });
}

export function preliminaryEnduranceWeeks(events: readonly IRacingCatalogEvent[], today: string, feed?: PreviewFeed) {
  const covered = new Map<string, Set<string>>();
  for (const event of events) {
    if (!event.active || event.availability_status !== "exact_slots") continue;
    const series = event.source_key.split(":").slice(0, 3).join(":");
    const days = covered.get(series) ?? new Set<string>();
    for (const slot of event.slots) if (slot.active) days.add(catalogTodayAmsterdam(new Date(slot.session_start_at)));
    covered.set(series, days);
  }
  // When the official PDF rolls forward, keep still-current rows from the seed until covered by the API.
  const byRound = new Map(seed.rows.map((row) => [`${row.slug}:${row.start}`, { ...row, source: seed.source }]));
  if (feed) {
    const earliestBySeries = new Map<string, string>();
    for (const row of feed.rows) {
      const min = earliestBySeries.get(row.slug);
      if (!min || row.start < min) earliestBySeries.set(row.slug, row.start);
    }
    for (const [key, row] of byRound) {
      const min = earliestBySeries.get(row.slug);
      if (min && row.start >= min) byRound.delete(key);
    }
    for (const row of feed.rows) byRound.set(`${row.slug}:${row.start}`, { ...row, source: feed.source });
  }
  return [...byRound.values()].filter((row) => row.end >= today
    && ![...(covered.get(`iracing:${row.year}:${row.slug}`) ?? [])].some((day) => day >= row.start && day <= row.end));
}

export function preliminaryCatalogCards(events: readonly IRacingCatalogEvent[], today: string, feed?: PreviewFeed): IRacingCatalogEvent[] {
  return preliminaryEnduranceWeeks(events, today, feed).map((row) => ({
    id: `preview:${row.slug}:${row.start}`, source_key: `iracing:${row.year}:${row.slug}:preview:${row.start}`,
    name: `${row.name} — ${row.track}`, year: row.year, circuit: row.track, configuration: null,
    event_start_date: row.start, event_end_date: row.end, duration_minutes: null, class_ids: [], local_class_ids: [],
    local_car_ids: [], cars: [], team_event: true, official_url: row.source, poster_url: null,
    availability_status: "date_only", source_updated_at: null, last_seen_at: row.start, active: true,
    slots: [], selectedEventId: null, selectedSlotId: null,
  }));
}
