import { act, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IRacingEventCatalog } from "@/features/endurance/calendar/IRacingEventCatalog";
import { LanguageProvider } from "@/i18n/LanguageContext";
import {
  sortCalendarEntries,
  type CalendarEntry,
} from "@/features/endurance/calendar/expectedCalendar";
import type { IRacingCatalogEvent, IRacingCatalogSlot } from "@/features/endurance/calendar/iracingCatalogPresentation";
import type { Round } from "@/features/endurance/repository/roundInterest";
import seed from "@/features/endurance/calendar/preliminary2027S1.json";

type SeedRow = typeof seed.rows[number];

const state = vi.hoisted(() => ({
  rounds: [] as import("@/features/endurance/repository/roundInterest").Round[],
  catalog: [] as import("@/features/endurance/calendar/iracingCatalogPresentation").IRacingCatalogEvent[],
  save: vi.fn(),
}));

vi.mock("@/features/endurance/repository/roundInterest", async importOriginal => ({
  ...await importOriginal<typeof import("@/features/endurance/repository/roundInterest")>(),
  useRoundInterest: () => ({
    rounds: state.rounds,
    unavailable: false,
    save: state.save,
    pending: false,
    failed: undefined,
  }),
}));

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ user: { id: "member" }, isSuperAdmin: false, isEnduranceManager: false }),
}));

vi.mock("@/features/endurance/calendar/InviteePicker", () => ({
  InviteePicker: () => <div>Uitnodigingen</div>,
}));

vi.mock("@/features/endurance/calendar/preliminaryEndurance", async (original) => ({
  ...(await original<typeof import("@/features/endurance/calendar/preliminaryEndurance")>()),
  usePreliminaryEnduranceFeed: () => ({}),
}));

vi.mock("@/features/endurance/repository/iracingEventsRepository", () => ({
  useIRacingEnduranceCatalog: () => ({
    data: state.catalog,
    isLoading: false,
    isError: false,
    error: null,
  }),
  useActivateIRacingEnduranceSlot: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useIRacingSlotInterestSummary: () => ({ data: [] }),
  useIRacingSlotInterestMembers: () => ({ data: [] }),
  useSetIRacingSlotInterest: () => ({ mutate: vi.fn(), isPending: false, variables: undefined }),
  useIRacingEventInterestSummary: () => ({ data: [] }),
  useSetIRacingEventInterest: () => ({ mutate: vi.fn(), isPending: false }),
  useIRacingManagerInterestOverview: () => ({ data: [] }),
}));

const slotFor = (row: SeedRow, index: number): IRacingCatalogSlot => ({
  id: `slot-${index}`,
  catalog_event_id: `official-${index}`,
  source_slot_key: `slot-${index}`,
  session_start_at: row.starts![0],
  practice_start_at: null,
  practice_duration_minutes: null,
  qualifying_start_at: null,
  qualifying_duration_minutes: null,
  transition_duration_minutes: null,
  estimated_race_start_at: null,
  race_duration_minutes: null,
  race_lap_limit: null,
  session_duration_minutes: null,
  session_timing_status: "full",
  label: null,
  active: true,
});

const officialFromRow = (row: SeedRow, index: number): IRacingCatalogEvent => ({
  id: `official-${index}`,
  source_key: `iracing:2027:${row.slug}:season7000:week${index}:official`,
  name: `${row.name} — ${row.track}`,
  year: 2027,
  circuit: row.track,
  configuration: null,
  event_start_date: row.start,
  event_end_date: row.end,
  duration_minutes: null,
  class_ids: [],
  local_class_ids: [],
  local_car_ids: [],
  cars: [],
  team_event: true,
  official_url: null,
  poster_url: null,
  availability_status: "exact_slots",
  source_updated_at: null,
  last_seen_at: "2026-12-13T08:00:00Z",
  active: true,
  slots: [slotFor(row, index)],
  selectedEventId: null,
  selectedSlotId: null,
});

const officialRound = (row: SeedRow, index: number): Round => ({
  key: `${row.slug}:${row.start}`,
  track: row.track,
  event: `official-${index}`,
  options: [],
  classes: [],
  total: 0,
  choice: null,
  mine: false,
  changed: false,
  drivers: null,
});

const EXPECTED: Round[] = [
  ["special:2027:daytona-24", "Daytona 24", "2027-01"],
  ["special:2027:imsa-classic-500", "IMSA Classic 500", "2027-04"],
  ["special:2027:bathurst-12", "Bathurst 12", "2027-02"],
  ["special:2027:sebring-12hr", "Sebring 12HR", "2027-03"],
  ["special:2027:nurburgring-24h", "Nürburgring 24h", "2027-05"],
  ["special:2027:4-hours-at-thruxton", "4 Hours at Thruxton", "2027-05"],
  ["special:2027:watkins-glen-6-hour", "Watkins Glen 6 Hour", "2027-06"],
  ["special:2027:spa-24hr", "Spa 24HR", "2027-07"],
  ["special:2027:6-hours-of-road-america", "6 Hours Of Road America", "2027-07"],
  ["special:2027:portimao-1000", "Portimao 1000", "2027-08"],
  ["special:2027:suzuka-1000km", "Suzuka 1000km", "2027-09"],
  ["special:2027:britcar-24hr", "Britcar 24HR", "2027-09"],
  ["special:2027:petit-le-mans", "Petit Le Mans", "2027-09"],
  ["special:2027:bathurst-1000", "Bathurst 1000", "2027-10"],
  ["special:2027:8-hours-of-indianapolis", "8 Hours of Indianapolis", "2027-10"],
].map(([key, track, expectedMonth]) => ({
  key, track, expectedMonth, event: null,
  options: [], classes: [], total: 0, choice: null, mine: false, changed: false, drivers: null,
}));

const renderCatalog = (mineOnly = false, language: "nl" | "en" = "nl") => {
  localStorage.setItem("3sm-language", language);
  return render(
    <LanguageProvider>
      <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <IRacingEventCatalog mineOnly={mineOnly} />
      </MemoryRouter>
    </LanguageProvider>,
  );
};

describe("uniforme endurance-kalender met verwachte races", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-13T12:00:00.000Z"));
    state.save.mockClear();
    state.catalog = seed.rows.map(officialFromRow);
    state.rounds = [
      ...seed.rows.map(officialRound),
      ...EXPECTED.map(round => ({ ...round })),
    ];
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("vervangt 36 voorlopige rondes door 36 officiële en toont 51 gelijkvormige hartkaarten", () => {
    const { container } = renderCatalog();
    expect(screen.queryAllByText("Voorlopig")).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: /Later dit seizoen/ }));
    expect(container.querySelectorAll('button[aria-haspopup="dialog"]')).toHaveLength(51);
    const officialCards = [...container.querySelectorAll('button[aria-haspopup="dialog"]')]
      .filter(button => (button.getAttribute("aria-label") ?? "").startsWith("Details voor"));
    expect(officialCards).toHaveLength(36);
    expect(container.querySelectorAll("button[aria-pressed]")).toHaveLength(51);
    expect(screen.getByRole("button", { name: /Verwacht · januari 2027 Daytona 24/ })).toBeVisible();
  });

  it("koppelt alle verwachte specials aan een eigen logo en behoudt de 3SM-terugval", () => {
    renderCatalog();
    fireEvent.click(screen.getByRole("button", { name: /Later dit seizoen/ }));
    for (const round of EXPECTED) {
      const logo = screen.getByAltText(`Officieel iRacing-logo voor ${round.track}`);
      expect(logo).toHaveAttribute("src", `/endurance-assets/official/iracing-2026-${round.key.split(":")[2]}.png`);
    }
    const daytona = screen.getByAltText("Officieel iRacing-logo voor Daytona 24");
    fireEvent.error(daytona);
    expect(daytona).toHaveAttribute("src", "/endurance-assets/endurance-card-landscape.webp");
  });

  it("zoekt verwachte races mee: Daytona levert drie kaarten en drie harten", () => {
    const { container } = renderCatalog();
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "Daytona" } });
    expect(screen.getByRole("status")).toHaveTextContent(/· 3 gevonden/);
    expect(container.querySelectorAll('button[aria-haspopup="dialog"]')).toHaveLength(3);
    expect(container.querySelectorAll("button[aria-pressed]")).toHaveLength(3);
  });

  it("houdt één expansie en sorteert een verwachte maand na de getimede races van die maand", () => {
    const { container } = renderCatalog();
    expect(screen.getAllByRole("button", { name: /Later dit seizoen/ })).toHaveLength(1);
    expect(screen.queryByRole("region", { name: "Special Events 2027" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Later dit seizoen/ }));

    const expectedJan = screen.getByRole("button", { name: /Verwacht · januari 2027 Daytona 24/ });
    const lateJan = screen.getByRole("button", { name: /Details voor Production Endurance Challenge — New Hampshire/ });
    const firstFeb = screen.getByRole("button", { name: /Details voor Global Endurance Tour — Autodromo Internazionale Enzo/ });
    expect(lateJan.compareDocumentPosition(expectedJan) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(expectedJan.compareDocumentPosition(firstFeb) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    const laterButtons = [...container.querySelectorAll("#calendar-later button[aria-haspopup='dialog']")];
    const laterNames = laterButtons.map(button => button.getAttribute("aria-label") ?? "");
    expect(laterNames.filter(name => name.includes("Verwacht")).length).toBe(15);
  });

  it("toont een verwachte race in Mijn interesse met hetzelfde hart, zonder inschrijfknoppen", () => {
    state.rounds = state.rounds.map(round => round.expectedMonth === "2027-01" ? { ...round, mine: true } : round)
      .filter(round => !round.event || round.event === "official-0");
    renderCatalog(true);
    expect(screen.getByRole("heading", { name: "Mijn interesse" })).toBeVisible();
    const card = screen.getByRole("button", { name: /Verwacht · januari 2027 Daytona 24/ });
    expect(card).toBeVisible();
    fireEvent.click(card);
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent("Datum en starttijden volgen");
    expect(dialog.querySelector("time,select")).toBeNull();
    expect(dialog).not.toHaveTextContent(/Inschrijving open|Open race|Deze gaan we rijden/);
    fireEvent.click(dialog.querySelector("button[aria-pressed]")!);
    expect(state.save).toHaveBeenCalledWith(expect.objectContaining({ round: expect.objectContaining({ key: "special:2027:daytona-24" }), interested: false }));
  });

  it("onderdrukt een verouderde verwachte tegel zodra het officiële event bestaat", () => {
    state.catalog = [{
      ...officialFromRow(seed.rows[0], 0),
      id: "official-daytona",
      source_key: "iracing:2027:daytona-24",
      name: "Daytona 24",
      circuit: "Daytona International Speedway",
    }];
    state.rounds = [{ ...EXPECTED[0] }];
    renderCatalog();
    expect(screen.queryByRole("button", { name: /Verwacht/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Details voor Daytona 24 bekijken" })).toBeVisible();
  });

  it("lekt geen verouderde tijden uit een verwachte round met oude opties", () => {
    state.catalog = [];
    state.rounds = [{
      ...EXPECTED[0],
      options: [{ at: "2027-01-23T14:00:00Z", picked: true, count: 4 }],
    }];
    renderCatalog();
    fireEvent.click(screen.getByRole("button", { name: /Later dit seizoen/ }));
    fireEvent.click(screen.getByRole("button", { name: /Verwacht · januari 2027 Daytona 24/ }));
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent("Datum en starttijden volgen");
    expect(dialog.querySelector("time,select")).toBeNull();
    expect(dialog).not.toHaveTextContent("23 jan");
  });

  it("sorteert verwachte maanden op UTC na de laatste race van die maand", () => {
    const event = (name: string, start: string): CalendarEntry => ({
      kind: "event",
      event: {
        ...officialFromRow(seed.rows[0], 0),
        id: name, name, event_start_date: start, event_end_date: start, slots: [],
      },
    });
    const round = (track: string, expectedMonth: string): CalendarEntry => ({
      kind: "expected",
      round: { ...EXPECTED[0], key: `special:${expectedMonth}:${track}`, track, expectedMonth },
    });
    const ordered = sortCalendarEntries([
      event("Feb", "2027-02-01"),
      round("Jan race", "2027-01"),
      event("Jan laat", "2027-01-31"),
      event("Jan vroeg", "2027-01-02"),
    ], new Date("2026-12-13T12:00:00Z"));
    expect(ordered.map(entry => entry.kind === "event" ? entry.event.name : entry.round.track))
      .toEqual(["Jan vroeg", "Jan laat", "Jan race", "Feb"]);
  });

  it("schakelt de verwachte kaart volledig naar Engels", () => {
    renderCatalog(false, "en");
    fireEvent.click(screen.getByRole("button", { name: /Later this season/ }));
    expect(screen.getByRole("button", { name: /Expected · January 2027 Daytona 24/ })).toBeVisible();
    act(() => { vi.advanceTimersByTime(1000); });
  });
});
