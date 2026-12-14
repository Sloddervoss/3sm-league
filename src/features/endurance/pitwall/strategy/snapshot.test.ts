import { describe, expect, it } from "vitest";
import { advise } from "./advise";
import { buildStrategySnapshot, fuelPerLapFromSamples } from "./snapshot";
import type { PitwallStrategyRow, V3Normalized } from "../pitwallHelpers";

const strategy = (overrides: Partial<PitwallStrategyRow> = {}): PitwallStrategyRow => ({
  race_run_id: "run",
  event_id: "event",
  team_id: "team",
  fuel_per_lap_litres: 2.95,
  race_fuel_per_lap_litres: 3.0,
  fuel_laps_remaining: 13,
  valid_fuel_sample_count: 9,
  current_stint_valid_sample_count: 5,
  current_fuel_stint: 2,
  last_completed_laps: 22,
  current_fuel_litres: 39.5,
  session_laps_remaining: 18,
  fuel_to_finish_litres: 54,
  fuel_sufficient_to_finish: false,
  strategy_status: "ready",
  strategy_reason: null,
  updated_at: "2026-10-24T14:00:00.000Z",
  fuel_to_add_litres: 41,
  ...overrides,
});

const v3: V3Normalized = {
  capturedAt: "2026-10-24T14:00:01.000Z",
  timing: { completedLaps: 23, lastLapTimeSeconds: 90.4 },
  session: { sessionTimeSeconds: 1234 },
  fuel: { fuelLitres: 38.2, fuelCapacityLitres: 100 },
};

describe("buildStrategySnapshot", () => {
  it("neemt de live waarden boven de strategierij", () => {
    const snapshot = buildStrategySnapshot({
      strategy: strategy(),
      v3,
      nowMs: Date.parse("2026-10-24T14:00:02.000Z"),
      plannedLaps: 40,
    });

    expect(snapshot.fuelLitres).toBe(38.2);
    expect(snapshot.lapsCompleted).toBe(23);
    expect(snapshot.currentLapSeconds).toBe(90.4);
    expect(snapshot.tankCapacityLitres).toBe(100);
    expect(snapshot.plannedLaps).toBe(40);
    expect(snapshot.raceClockSeconds).toBe(1234);
  });

  it("valt terug op de strategierij zonder telemetrie", () => {
    const snapshot = buildStrategySnapshot({
      strategy: strategy(),
      v3: null,
      nowMs: Date.parse("2026-10-24T14:00:02.000Z"),
    });

    expect(snapshot.fuelLitres).toBe(39.5);
    expect(snapshot.lapsCompleted).toBe(22);
    expect(snapshot.tankCapacityLitres).toBeNull();
  });

  it("rekent de leeftijd van de meting uit", () => {
    const snapshot = buildStrategySnapshot({
      strategy: strategy(),
      v3: null,
      nowMs: Date.parse("2026-10-24T14:00:09.000Z"),
    });
    expect(snapshot.sampleAgeSeconds).toBe(9);
  });

  it("verbergt een oude tankstand en verwerpt fysiek onmogelijke waarden",()=>{
    const stale=strategy({updated_at:"2026-10-24T13:00:00Z"});
    for (const fuelLitres of [undefined,NaN,-1,101]) {
      const snap=buildStrategySnapshot({strategy:stale,v3:{...v3,fuel:{fuelLitres,fuelCapacityLitres:100,fuelPerLapLitres:3}},nowMs:Date.parse(v3.capturedAt!)});
      expect(snap.fuelLitres).toBeNull();
      expect(advise(snap).decision).toBe("NO_ADVICE");
    }
  });
  it("gebruikt racegemiddelde uitsluitend als vergelijking", () => {
    const snapshot = buildStrategySnapshot({ strategy: strategy(), v3 });
    expect(snapshot.fuelPerLapPrior).toBe(2.95);
    expect(snapshot.fuelPriorSource).toBe("team");
    expect(buildStrategySnapshot({strategy:strategy({fuel_per_lap_litres:null}),v3}).fuelPerLapPrior).toBeNull();
  });
  it("gebruikt geldige connectorbron boven een oudere teamwaarde en telt de reserve één keer", () => {
    const result = advise(buildStrategySnapshot({strategy:strategy(), v3:{...v3,fuel:{fuelLitres:38,fuelPerLapLitres:3.2}},nowMs:Date.parse(v3.capturedAt!)}));
    expect(result.fuel).toMatchObject({perLap:3.2,basis:"connector",samples:0,sigma:null,reserveLaps:0.5});
    expect(result.lapsOnFuel).toBe(11);
  });

  it("geeft geen advies als alles ontbreekt", () => {
    const advice = advise(buildStrategySnapshot({ strategy: null, v3: null, nowMs: Date.now() }));
    expect(advice.decision).toBe("NO_ADVICE");
    expect(advice.reasonCode).toBe("stale_telemetry");
  });

  it("levert een voorlopig advies op de servermeting", () => {
    const advice = advise(
      buildStrategySnapshot({
        strategy: strategy({ current_fuel_litres: 30 }),
        v3: null,
        nowMs: Date.parse("2026-10-24T14:00:01.000Z"),
      }),
    );
    expect(advice.decision).not.toBe("NO_ADVICE");
    expect(advice.confidence).toBe("low");
    expect(advice.lapsOnFuel).toBeGreaterThan(0);
  });
});

describe("buildStrategySnapshot — tijdrace", () => {
  const tijdraceV3: V3Normalized = {
    capturedAt: "2026-10-24T14:00:01.000Z",
    timing: { completedLaps: 23, lastLapTimeSeconds: 120 },
    session: { sessionTimeSeconds: 3600, sessionTimeRemainingSeconds: 3600 },
    fuel: { fuelLitres: 38.2, fuelCapacityLitres: 100 },
  };

  it("neemt de resterende sessietijd over uit de telemetrie", () => {
    const snapshot = buildStrategySnapshot({
      strategy: strategy(),
      v3: tijdraceV3,
      nowMs: Date.parse("2026-10-24T14:00:02.000Z"),
    });
    expect(snapshot.sessionTimeRemainingSeconds).toBe(3600);
  });

  it("rekent de gemiddelde rondetijd uit de gemeten rondes", () => {
    const snapshot = buildStrategySnapshot({
      strategy: strategy(),
      v3: {...tijdraceV3, timing:{...tijdraceV3.timing,bestLapTimeSeconds:90}},
      nowMs: Date.parse("2026-10-24T14:00:02.000Z"),
      lapTimeSamples: [90, 90.4, 363.6],
    });
    expect(snapshot.averageLapSeconds).toBe(90.2);
  });

  it("laat een aangeleverde gemiddelde rondetijd voorgaan", () => {
    const snapshot = buildStrategySnapshot({
      strategy: strategy(),
      v3: tijdraceV3,
      nowMs: Date.parse("2026-10-24T14:00:02.000Z"),
      lapTimeSamples: [90, 91],
      averageLapSeconds: 95,
    });
    expect(snapshot.averageLapSeconds).toBe(95);
  });

  it("geeft null als er geen rondetijden zijn", () => {
    const snapshot = buildStrategySnapshot({
      strategy: strategy(),
      v3: tijdraceV3,
      nowMs: Date.parse("2026-10-24T14:00:02.000Z"),
    });
    expect(snapshot.averageLapSeconds).toBeNull();
  });

  it("negeert een onbruikbare klok in plaats van erop te rekenen", () => {
    const snapshot = buildStrategySnapshot({
      strategy: strategy(),
      v3: { session: { sessionTimeSeconds: 10, sessionTimeRemainingSeconds: -1 } },
      nowMs: Date.parse("2026-10-24T14:00:02.000Z"),
    });
    expect(snapshot.sessionTimeRemainingSeconds).toBeNull();
  });

  it("levert een advies met liters tot de finish op een tijdrace", () => {
    const advice = advise(
      buildStrategySnapshot({
        strategy: strategy({ fuel_to_finish_litres: null, current_fuel_litres: 38.2 }),
        v3: tijdraceV3,
        nowMs: Date.parse("2026-10-24T14:00:02.000Z"),
        lapTimeSamples: [90, 90.2, 90.4],
      }),
    );
    expect(advice.fuelToFinish!.reasonCode).toBe("ok");
    // Rondetijd is de mediaan van de gemeten rondes (90,2 s), niet de laatste.
    expect(advice.fuelToFinish!.litres).toBeCloseTo(Math.ceil(3600 / 90.2) * advice.fuel.perLap!, 2);
  });
});

describe("buildStrategySnapshot — finishbronnen", () => {
  it("leest de resterende raceafstand en de sessiestatus uit het contract", () => {
    const snapshot = buildStrategySnapshot({
      strategy: strategy(),
      v3: {
        capturedAt: "2026-10-24T14:00:01.000Z",
        session: { sessionTimeRemainingSeconds: 900, sessionLapsRemaining: 7, sessionState: "racing" },
      },
      nowMs: Date.parse("2026-10-24T14:00:02.000Z"),
    });

    expect(snapshot.sessionLapsRemaining).toBe(7);
    expect(snapshot.sessionState).toBe("racing");
  });

  it("neemt de positie van de leider uit de tegenstanderssnapshot", () => {
    const snapshot = buildStrategySnapshot({
      strategy: strategy(),
      v3: {
        capturedAt: "2026-10-24T14:00:01.000Z",
        timing: { completedLaps: 90 },
        track: { lapDistancePct: 0.2 },
        position: { position: 4, gapToLeaderSeconds: 42 },
        opponents: [
          { id: "p1", position: 1, lap: 113, lapDistancePct: 0.4 },
          { id: "me", position: 4, lap: 90, lapDistancePct: 0.2, isPlayer: true },
        ],
      },
      nowMs: Date.parse("2026-10-24T14:00:02.000Z"),
      plannedLaps: 120,
    });

    expect(snapshot.leaderLapsCompleted).toBe(113);
    expect(snapshot.leaderLapDistancePct).toBe(0.4);
    expect(snapshot.lapDistancePct).toBe(0.2);
  });

  it("gebruikt de eigen auto als leider als die op P1 staat", () => {
    const snapshot = buildStrategySnapshot({
      strategy: strategy(),
      v3: {
        capturedAt: "2026-10-24T14:00:01.000Z",
        timing: { completedLaps: 90 },
        track: { lapDistancePct: 0.2 },
        position: { position: 1 },
        opponents: [],
      },
      nowMs: Date.parse("2026-10-24T14:00:02.000Z"),
    });

    expect(snapshot.leaderLapsCompleted).toBe(90);
    expect(snapshot.leaderLapDistancePct).toBe(0.2);
  });

  it("laat de finish onbekend zonder sessieklok in plaats van de duur te gebruiken", () => {
    const advice = advise(
      buildStrategySnapshot({
        strategy: strategy(),
        v3: { capturedAt: "2026-10-24T14:00:01.000Z", timing: { completedLaps: 23 } },
        nowMs: Date.parse("2026-10-24T14:00:02.000Z"),
        plannedDurationMinutes: 120,
      }),
    );

    expect(advice.lapsToFinish).toBeNull();
    expect(advice.finish!.reasonCode).toBe("no_clock");
    expect(advice.decision).not.toBe("NO_ADVICE");
  });
});

describe("fuelPerLapFromSamples", () => {
  it("houdt alleen echte metingen over", () => {
    const rijen = [
      { used: 2.95 },
      { used: null },
      { used: 0 },
      { used: 3.1 },
      { used: Number.NaN },
    ];
    expect(fuelPerLapFromSamples(rijen)).toEqual([2.95, 3.1]);
  });

  it("geeft een lege lijst als de server nog niets heeft", () => {
    expect(fuelPerLapFromSamples(null)).toEqual([]);
    expect(fuelPerLapFromSamples(undefined)).toEqual([]);
  });
});
it("does not revive a slow last lap when a session best contradicts it",()=>{
 const snapshot=buildStrategySnapshot({strategy:null,v3:{...v3,timing:{lastLapTimeSeconds:364,bestLapTimeSeconds:89},
   session:{sessionTimeRemainingSeconds:3600},fuel:{fuelLitres:50,fuelPerLapLitres:3}},nowMs:Date.parse(v3.capturedAt!)});
 expect(advise(snapshot).lapsToFinish).toBeNull();
 expect(advise(snapshot).decision).not.toBe("STAY_OUT");
});
it("cannot confirm staying out based solely on a consistent unverified pace",()=>{
 for(const series of [[363,364],[363,364,365],[363,364,365,364]]){
  const snap=buildStrategySnapshot({strategy:null,v3:{...v3,timing:{lastLapTimeSeconds:364},
   session:{sessionTimeRemainingSeconds:3600},fuel:{fuelLitres:50,fuelPerLapLitres:3}},lapTimeSamples:series,nowMs:Date.parse(v3.capturedAt!)});
  expect(advise(snap).decision).not.toBe("STAY_OUT");
 }
});
describe("zero clock is not independent pace confirmation",()=>{
 for(const series of [[363,364,365],[89,90,91]]) {
  it.each([null,7])(`withholds a last-lap stay-out for ${series.join("/")} and remaining %s`, remaining=>{
   const snap=buildStrategySnapshot({strategy:null,v3:{...v3,timing:{lastLapTimeSeconds:series[1]},
    session:{sessionTimeRemainingSeconds:0,sessionLapsRemaining:remaining ?? undefined},fuel:{fuelLitres:50,fuelPerLapLitres:3}},
    lapTimeSamples:series,nowMs:Date.parse(v3.capturedAt!)});
   expect(advise(snap)).toMatchObject({decision:"NO_ADVICE",reasonCode:"unconfirmed_pace",finish:{phase:"last_lap",finished:false}});
   expect(advise({...snap,paceConfirmed:undefined}).decision).not.toBe("STAY_OUT");
   expect(advise({...snap,paceConfirmed:true}).decision).toBe("STAY_OUT");
  });
 }
});
it("keeps the provisional clock horizon with an empty optional history, never a rejected pit lap", () => {
  const input = { strategy: null, nowMs: Date.parse(v3.capturedAt!), v3: { ...v3,
    timing: { lastLapTimeSeconds: 90 }, session: { sessionTimeRemainingSeconds: 3600 },
    fuel: { fuelLitres: 50, fuelPerLapLitres: 3 } } };
  const team = advise(buildStrategySnapshot(input));
  const device = advise(buildStrategySnapshot({ ...input, lapTimeSamples: [] }));
  expect(team.lapsToFinish).toBe(40);
  expect(device.lapsToFinish).toBe(team.lapsToFinish);
  expect(device.decision).not.toBe("STAY_OUT");
  expect(device.decision).toBe("PIT_IN_LAPS");
  expect(device.stopProjection?.reasonCode).toBe("unknown_distance");
  expect(device.fuelToAddLitres).toBeNull();
  expect(buildStrategySnapshot({ ...input, lapTimeSamples: [], excludeLastLap: true }).currentLapSeconds).toBeNull();
});
