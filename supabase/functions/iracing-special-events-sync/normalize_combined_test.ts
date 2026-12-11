/**
 * Een combined serie (één catalogusrij met alle week-slots) werd genormaliseerd
 * vóórdat de slots waren samengevoegd. Daardoor stond de rij op `tbd` en filterde
 * de kalender hem weg — precies wat er met de Nürburgring van 7-8 november gebeurde.
 * Deze test legt vast dat de status volgt uit wat er ná het samenvoegen in staat.
 */
import { discoverCombinedSeriesEvent, discoverSeriesRaces, type SeriesSeed } from "./normalize.ts";

declare const Deno: {
  test(name: string, test: () => void | Promise<void>): void;
};

const check = (name: string, actual: unknown, expected: unknown) => {
  if (actual !== expected) throw new Error(`${name}: verwacht ${String(expected)}, kreeg ${String(actual)}`);
};

const seed: SeriesSeed = {
  sourceKey: "iracing:2026:nurburgring-endurance-championship",
  year: 2026,
  name: "Nürburgring Endurance Championship",
  seriesName: "Nürburgring Endurance Championship",
  seasonId: 6236,
  seriesId: 275,
  combined: true,
};

const schedule = {
  schedules: [
    {
      race_week_num: 9,
      start_date: "2026-11-07",
      track: { track_name: "Nürburgring Combined", config_name: "Combined", track_id: 252 },
      race_time_descriptors: [
        { session_times: ["2026-11-07T07:00:00Z", "2026-11-07T17:00:00Z"], session_minutes: 240 },
      ],
    },
  ],
};

Deno.test("combined serie met week-slots is exact_slots, niet tbd", async () => {
  const event = await discoverCombinedSeriesEvent(seed, schedule as never);
  if (!event) throw new Error("combined event werd niet opgebouwd");
  check("status", event.availabilityStatus, "exact_slots");
  check("aantal slots", event.slots.length, 2);
  check("startdatum", event.dateStart, "2026-11-07");
  check("einddatum", event.dateEnd, "2026-11-07");
});

Deno.test("combined serie zonder tijden levert niets op in plaats van een lege kaart", async () => {
  const leeg = { schedules: [{ race_week_num: 9, track: { track_name: "Nürburgring Combined" } }] };
  const event = await discoverCombinedSeriesEvent(seed, leeg as never);
  check("leeg", event, null);
});

Deno.test("nieuw season houdt alle absolute tijden; een datum zonder tijden blijft date_only", async () => {
  const next = { ...seed, sourceKey: "iracing:2027:nurburgring-endurance-championship:season6900", year: 2027, seasonId: 6900 };
  const newSchedule = { schedules: [
    { ...schedule.schedules[0], race_week_num: 0, start_date: "2027-03-06", race_time_descriptors: [
      { session_times: ["2027-03-06T08:00:00Z", "2027-03-06T19:00:00Z"] },
    ] },
    { ...schedule.schedules[0], race_week_num: 1, start_date: "2027-06-05", race_time_descriptors: [
      { first_session_time: "2027-06-05T19:00:00Z", repeating: false },
    ] },
    { ...schedule.schedules[0], race_week_num: 2, start_date: "2027-07-03", race_time_descriptors: [] },
  ] };
  const event = await discoverCombinedSeriesEvent(next, newSchedule);
  check("first event day", event?.dateStart, "2027-03-06");
  check("last confirmed event day", event?.dateEnd, "2027-06-05");
  check("official combined slots", event?.slots.length, 3);
  const weeks = await discoverSeriesRaces({ ...next, combined: false }, newSchedule);
  check("first-session-only date", weeks[1]?.dateEnd, "2027-06-05");
  check("unpublished date", weeks[2]?.dateEnd, "2027-07-03");
  check("unpublished status", weeks[2]?.availabilityStatus, "date_only");
  check("no invented slots", weeks[2]?.slots.length, 0);
});
