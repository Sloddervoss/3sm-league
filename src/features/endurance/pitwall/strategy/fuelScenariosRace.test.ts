import { expect, it } from "vitest";
import { compareFuelRace } from "./fuelScenarios";

const race = { enabled: true, horizon: { plannedLaps: 20, lapsCompleted: 10, leaderLapsCompleted: 10,
  fuelLitres: 30, fuelPerLap: 3, reserveLaps: 0.5 }, sessionMaxLitres: 30,
  saving: { matched: true, measuredPerLap: 2.85, continuesAfterStop: false } };

it("uses one finish and floors the no-stop target either side of the reserve boundary", () => {
  expect(compareFuelRace(race)).toMatchObject({ laps: 10, targetPerLap: 2.857,
    normal: { stops: 1, finalAdd: 27 }, shortFill: { stops: 1, finalAdd: 1.5 },
    saving: { stops: 0, fewerStops: true, gainSeconds: null } });
  expect(compareFuelRace({ ...race, saving: { ...race.saving, measuredPerLap: 2.86 } })?.saving)
    .toMatchObject({ stops: 1, fewerStops: false });
});
it("does not extend saving beyond the first stop without proof", () => {
  const longer = { ...race, horizon: { ...race.horizon, plannedLaps: 31, reserveLaps: 0 },
    saving: { ...race.saving, measuredPerLap: 2.7 } };
  expect(compareFuelRace(longer)?.saving).toMatchObject({ stops: 1, savingLaps: 11 });
  const extra = { ...longer, horizon: { ...longer.horizon, plannedLaps: 32 } };
  expect(compareFuelRace(extra)?.saving).toMatchObject({ stops: 2, fewerStops: false });
  expect(compareFuelRace({ ...extra, saving: { ...extra.saving, continuesAfterStop: true } })?.saving)
    .toMatchObject({ stops: 1, fewerStops: true });
});
it("requires measured full-fill net costs and matched pace", () => {
  const saving = { ...race.saving, measuredPenaltySecondsPerLap: 1 };
  expect(compareFuelRace({ ...race, saving })?.saving?.gainSeconds).toBeNull();
  expect(compareFuelRace({ ...race, measuredFullStopLossSeconds: 25 })?.saving?.gainSeconds).toBeNull();
  expect(compareFuelRace({ ...race, saving, measuredFullStopLossSeconds: 25 })?.saving?.gainSeconds).toBe(15);
  expect(compareFuelRace({ ...race, saving: { ...saving, matched: false } })?.saving).toBeNull();
  expect(compareFuelRace({ ...race, saving: null })?.normal.stops).toBe(1);
});
it("rejects off, invalid or missing scope and unconfirmed timed horizons", () => {
  expect(compareFuelRace(null)).toBeNull();
  expect(compareFuelRace({ ...race, enabled: false })).toBeNull();
  expect(compareFuelRace({ ...race, sessionMaxLitres: 29 })).toBeNull();
  for (const change of [{ reserveLaps: NaN }, { fuelLitres: null }, { fuelPerLap: 0 },
    { plannedLaps: null }, { sessionTimeRemainingSeconds: 180, averageLapSeconds: 90 }]) {
    expect(compareFuelRace({ ...race, horizon: { ...race.horizon, ...change } })).toBeNull();
  }
});
it("counts exact decimal boundaries, including a partial starting tank", () => {
  const horizon = { ...race.horizon, fuelLitres: 8.1, fuelPerLap: 2.7, reserveLaps: 0, plannedLaps: 16 };
  expect(compareFuelRace({ ...race, horizon, sessionMaxLitres: 8.1 })?.normal.stops).toBe(1);
  expect(compareFuelRace({ ...race, horizon: { ...horizon, fuelLitres: 8.09999 }, sessionMaxLitres: 8.1 })?.normal.stops).toBe(2);
});