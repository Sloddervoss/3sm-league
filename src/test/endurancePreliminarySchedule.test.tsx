import { describe, expect, it } from "vitest";
import { provisionalCars, isPreviewFeed, preliminaryCatalogCards, preliminaryEnduranceWeeks } from "@/features/endurance/calendar/preliminaryEndurance";
import { sortCatalogByNextStart, type IRacingCatalogEvent } from "@/features/endurance/calendar/iracingCatalogPresentation";

const date = "2026-12-11";
const exact = {
  active: true, source_key: "iracing:2027:global-endurance-tour:season7000:week1:circuit-paul-ricard",
  availability_status: "exact_slots", slots: [{ active: true, session_start_at: "2026-12-26T18:00:00Z" }],
} as IRacingCatalogEvent;

describe("endurance preliminary schedule", () => {
  it("includes all 36 checked rounds across four series with UTC race-week dates", () => {
    const rows = preliminaryEnduranceWeeks([], date);
    expect(rows).toHaveLength(36);
    expect(new Set(rows.map(({ slug }) => slug)).size).toBe(4);
    expect(rows.find(({ slug, start }) => slug === "production-endurance-challenge" && start === "2026-12-29")).toMatchObject({ start: "2026-12-29", end: "2027-01-04" });
    expect(preliminaryEnduranceWeeks([], "2027-03-09")).toHaveLength(0);
  });
  it("removes only the matching preview once the exact catalog slot exists", () => {
    for (const event of [exact, { ...exact, source_key: "iracing:2027:global-endurance-tour:week1:circuit-paul-ricard" }]) {
      const rows = preliminaryEnduranceWeeks([event], date);
      expect(rows).toHaveLength(35);
      expect(rows.find(({ slug, start }) => slug === "global-endurance-tour" && start === "2026-12-22")).toBeUndefined();
      expect(rows.find(({ slug, start }) => slug === "global-endurance-tour" && start === "2027-01-05")).toBeDefined();
    }
    expect(preliminaryEnduranceWeeks([{ ...exact, availability_status: "date_only", slots: [] }], date)).toHaveLength(36);
    expect(preliminaryEnduranceWeeks([{ ...exact, slots: [{ ...exact.slots[0], active: false }] }], date)).toHaveLength(36);
  });
  it("loads a future season from the official feed without inventing time slots", () => {
    const feed = { source: "https://members-assets.iracing.com/public/schedulepdf/SeasonSchedule.pdf", rows: [
      { slug: "global-endurance-tour", name: "Global Endurance Tour", year: 2028, track: "Test track", start: "2027-12-28", end: "2028-01-03" },
    ] };
    expect(isPreviewFeed(feed)).toBe(true);
    expect(isPreviewFeed({ ...feed, rows: [...feed.rows, ...feed.rows] })).toBe(false);
    expect(isPreviewFeed({ ...feed, source: "https://example.com" })).toBe(false);
    expect(preliminaryCatalogCards([], "2027-12-20", feed)).toMatchObject([{ year: 2028, slots: [], selectedEventId: null }]);
  });
  it("sorts 114 preliminary starts across the year boundary without turning them into official slots", () => {
    const cards = preliminaryCatalogCards([], date);
    expect(cards.flatMap(c => c.previewStarts ?? [])).toHaveLength(114);
    expect(sortCatalogByNextStart(cards, new Date("2026-12-17T12:00Z"))[0].circuit).toMatch(/Tsukuba/);
    expect(sortCatalogByNextStart(cards, new Date("2026-12-18T19:00Z"))[0].circuit).toMatch(/Watkins/);
    expect(sortCatalogByNextStart(cards, new Date("2026-12-31T12:00Z"))[0].previewStarts?.[0]).toBe("2027-01-01T19:00:00Z");
    const feed = { source: "https://members-assets.iracing.com/public/schedulepdf/SeasonSchedule.pdf", rows: [
      { slug: "production-endurance-challenge", name: "Production Endurance Challenge", year: 2027, track: "Tsukuba Circuit - 2000 Full", start: "2026-12-15", end: "2026-12-21", starts: ["2026-12-18T21:00:00Z"] },
    ] };
    expect(isPreviewFeed(feed)).toBe(true);
    expect(preliminaryCatalogCards([], date, feed)).toHaveLength(36);
    expect(preliminaryCatalogCards([], date, feed).find(c => c.circuit?.includes("Tsukuba"))?.previewStarts).toEqual(feed.rows[0].starts);
    feed.rows[0].starts.push("2026-12-18T20:00:00Z");
    expect(isPreviewFeed(feed)).toBe(false);
    feed.rows[0].starts = ["2027-01-01T19:00:00Z"];
    expect(isPreviewFeed(feed)).toBe(false);
  });
  it("builds one date-only card per race and no actionable catalog IDs", () => {
    const cards = preliminaryCatalogCards([], date);
    expect(new Set(cards.map(({ id }) => id)).size).toBe(36);
    expect(cards.every((card) => card.id.startsWith("preview:") && card.availability_status === "date_only" && !card.slots.length && !card.selectedEventId)).toBe(true);
  });
});
it('never uses a PDF as activation input or for another circuit',()=>{
 const event={...exact,circuit:'Circuit Paul Ricard',cars:[]};
 const rows=preliminaryEnduranceWeeks([],date).map(r=>({...r,cars:['Example']}));
 const feed={source:'https://archive.org/download/2027s-1/2027s1.pdf',rows};
 expect(isPreviewFeed(feed)).toBe(true);
 expect(provisionalCars(event,feed)).toEqual(['Example']);
 expect(provisionalCars({...event,circuit:'Daytona'},feed)).toEqual([]);
 expect(provisionalCars({...event,source_key:event.source_key.replace('2027','2028')},feed)).toEqual([]);
 expect(event.cars).toEqual([]);
});
