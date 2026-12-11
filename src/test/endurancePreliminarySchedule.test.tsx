import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { PreliminaryEnduranceSchedule, preliminaryEnduranceWeeks } from "@/features/endurance/calendar/PreliminaryEnduranceSchedule";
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
  it("shows source links but no actions that can create a race or registration", () => {
    render(<PreliminaryEnduranceSchedule events={[]} now={new Date(`${date}T12:00:00Z`)} language="nl" />);
    expect(screen.getByRole("heading", { name: /Voorlopig schema/ })).toBeVisible();
    expect(screen.getAllByRole("link", { name: "Global Endurance Tour" })).toHaveLength(6);
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByText(/Starttijden en inschrijving volgen/)).toBeVisible();
  });
});
