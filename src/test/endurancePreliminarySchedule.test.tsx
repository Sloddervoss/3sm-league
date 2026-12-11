import { describe, expect, it } from "vitest";
import { isPreviewFeed, preliminaryCatalogCards, preliminaryEnduranceWeeks } from "@/features/endurance/calendar/preliminaryEndurance";
import type { IRacingCatalogEvent } from "@/features/endurance/calendar/iracingCatalogPresentation";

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
  it("builds one date-only card per race and no actionable catalog IDs", () => {
    const cards = preliminaryCatalogCards([], date);
    expect(new Set(cards.map(({ id }) => id)).size).toBe(36);
    expect(cards.every((card) => card.id.startsWith("preview:") && card.availability_status === "date_only" && !card.slots.length && !card.selectedEventId)).toBe(true);
  });
});
