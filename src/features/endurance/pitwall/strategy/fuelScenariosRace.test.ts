import { estimateFuelPerLap } from "./fuelModel";
import { expect, it } from "vitest";
import { compareFuelRace } from "./fuelScenarios";

const scope = { car: "GT", layout: "Spa-GP", driver: "123", conditions: "dry" };
const race = { scope, enabled: true, horizon: { plannedLaps: 20, lapsCompleted: 10, leaderLapsCompleted: 10,
  fuelLitres: 30, fuelPerLap: 3, reserveLaps: 0.5 }, sessionMaxLitres: 30,
  saving: { matched: true, scope: { ...scope }, measuredPerLap: 2.85, continuesAfterStop: false } };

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
  expect(compareFuelRace({ ...race, saving: { ...saving, scope: { ...scope, driver: "456" } } })?.saving).toBeNull();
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
it("never invents a pit at lap zero or after the final crossing", () => {
  for (const fuelLitres of [0, 2.999]) {
    expect(compareFuelRace({ ...race, horizon: { ...race.horizon, fuelLitres } })).toBeNull();
  }
  for (const lapsCompleted of [19, 20]) {
    expect(compareFuelRace({ ...race, horizon: { ...race.horizon, fuelLitres: 3,
      lapsCompleted, leaderLapsCompleted: lapsCompleted } })).toBeNull();
  }
  expect(compareFuelRace({ ...race, horizon: { ...race.horizon, fuelLitres: 4.5,
    lapsCompleted: 19, leaderLapsCompleted: 19 } })?.normal.stops).toBe(0);
});
it("accepts actual estimator precision without rounding consumption down", () => {
  const fuelPerLap = estimateFuelPerLap([3.01, 3.02, 3, 2.99, 3.03]).perLap;
  const measuredPerLap = estimateFuelPerLap([2.85, 2.86, 2.84, 2.83, 2.87]).perLap!;
  expect(compareFuelRace({ ...race, horizon: { ...race.horizon, fuelPerLap },
    saving: { ...race.saving, measuredPerLap } })).toMatchObject({ normal: { stops: 1 }, saving: { stops: 1 } });
  expect(compareFuelRace({ ...race, horizon: { ...race.horizon, reserveLaps: 0, fuelPerLap: 3.00000001 } })?.normal.stops).toBe(1);
});
it.each(["car", "layout", "driver", "conditions"])("requires matching %s", key => {
  for (const value of ["other", " ", undefined]) {
    const saving = { ...race.saving, scope: { ...scope, [key]: value } };
    expect(compareFuelRace({ ...race, saving })?.saving).toBeNull();
  }
});
it("bounds measured timing and charges only laps actually saved", () => {
  const input = { ...race, horizon: { ...race.horizon, plannedLaps: 31, reserveLaps: 0 },
    measuredFullStopLossSeconds: 25, saving: { ...race.saving, measuredPerLap: 2.7, measuredPenaltySecondsPerLap: 1 } };
  expect(compareFuelRace(input)?.saving?.gainSeconds).toBe(14);
  expect(compareFuelRace({ ...input, measuredFullStopLossSeconds: 1e9 })?.saving?.gainSeconds).toBeNull();
  expect(compareFuelRace({ ...input, saving: { ...input.saving, measuredPenaltySecondsPerLap: 1e9 } })?.saving?.gainSeconds).toBeNull();
  expect(compareFuelRace({ ...input, saving: { ...input.saving, measuredPerLap: 3 } })?.saving).toBeNull();
});
it("accepts confirmed timed distance", () => {
  expect(compareFuelRace({ ...race, paceConfirmed: true, horizon: { ...race.horizon,
    plannedLaps: null, sessionTimeRemainingSeconds: 900, averageLapSeconds: 90 } })?.laps).toBe(10);
});
