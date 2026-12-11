import { describe, expect, it } from "vitest";
import { preliminaryCatalogCards, preliminaryEnduranceWeeks } from "@/features/endurance/calendar/preliminaryEndurance";
import type { IRacingCatalogEvent } from "@/features/endurance/calendar/iracingCatalogPresentation";

const date = "2026-12-11";
const exact = {
  active: true, source_key: "iracing:2027:global-endurance-tour:season7000:week1:circuit-paul-ricard",
  availability_status: "exact_slots", slots: [{ active: true, session_start_at: "2026-12-26T18:00:00Z" }],
} as IRacingCatalogEvent;

describe("endurance preliminary schedule", () => {
  it("includes all 48 checked rounds across six series with UTC race-week dates", () => {
    const rows = preliminaryEnduranceWeeks([], date);
    expect(rows).toHaveLength(48);
    expect(new Set(rows.map(({ id }) => id)).size).toBe(6);
    expect(rows.find(({ id, week }) => id === 584 && week === 3)).toMatchObject({ start: "2026-12-29", end: "2027-01-04" });
    expect(preliminaryEnduranceWeeks([], "2027-03-09")).toHaveLength(0);
  });
  it("removes only the matching preview once the exact catalog slot exists", () => {
    for (const event of [exact, { ...exact, source_key: "iracing:2027:global-endurance-tour:week1:circuit-paul-ricard" }]) {
      const rows = preliminaryEnduranceWeeks([event], date);
      expect(rows).toHaveLength(47);
      expect(rows.find(({ id, week }) => id === 331 && week === 2)).toBeUndefined();
      expect(rows.find(({ id, week }) => id === 331 && week === 4)).toBeDefined();
    }
    expect(preliminaryEnduranceWeeks([{ ...exact, availability_status: "date_only", slots: [] }], date)).toHaveLength(48);
    expect(preliminaryEnduranceWeeks([{ ...exact, slots: [{ ...exact.slots[0], active: false }] }], date)).toHaveLength(48);
  });
  it("builds one date-only card per race and no actionable catalog IDs", () => {
    const cards = preliminaryCatalogCards([], date);
    expect(new Set(cards.map(({ id }) => id)).size).toBe(48);
    expect(cards.every((card) => card.id.startsWith("preview:") && card.availability_status === "date_only" && !card.slots.length && !card.selectedEventId)).toBe(true);
  });
});
