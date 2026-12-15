import { describe, expect, it } from "vitest";
import { resolveFinishHorizon, type FinishHorizonInput } from "./finish";

/**
 * De finishhorizon.
 *
 * Eén functie bepaalt wanneer de race voor deze auto voorbij is, met de
 * onzekerheid erbij: klok, raceafstand, leiderpositie, laatste ronde en de
 * echte finish zijn geen vier losse antwoorden maar één horizon. De tests
 * leggen de grensgevallen vast waarin een getal juist verboden is.
 */
const horizon = (input: Partial<FinishHorizonInput> = {}) =>
  resolveFinishHorizon({
    sessionTimeRemainingSeconds: null,
    sessionLapsRemaining: null,
    plannedLaps: null,
    lapsCompleted: null,
    leaderLapsCompleted: null,
    leaderLapDistancePct: null,
    lapDistancePct: null,
    sessionState: null,
    plannedDurationMinutes: null,
    averageLapSeconds: null,
    fuelPerLap: null,
    fuelLitres: null,
    reserveLaps: 0.5,
    lapsOnFuel: null,
    stintCapacityLaps: null,
    ...input,
  });

describe("resolveFinishHorizon — tijdrace", () => {
  it("rekent met de actuele sessieklok, niet met de geplande duur", () => {
    const uitkomst = horizon({
      sessionTimeRemainingSeconds: 3600,
      averageLapSeconds: 90,
      plannedDurationMinutes: 240,
    });

    expect(uitkomst.basis).toBe("clock");
    expect(uitkomst.phase).toBe("racing");
    expect(uitkomst.finished).toBe(false);
    expect(uitkomst.exactLaps).toBe(40);
    expect(uitkomst.laps).toBe(40);
    expect(uitkomst.reasonCode).toBe("ok");
  });

  it("telt de laatste ronde mee als de klok op nul staat", () => {
    // De klok is op, maar de auto is nog niet over de lijn: de laatste ronde
    // telt. Nul liter is hier dus onjuist.
    const uitkomst = horizon({
      sessionTimeRemainingSeconds: 0,
      averageLapSeconds: 90,
      lapDistancePct: 0.25,
      fuelPerLap: 3,
      fuelLitres: 10,
    });

    expect(uitkomst.phase).toBe("last_lap");
    expect(uitkomst.finished).toBe(false);
    expect(uitkomst.exactLaps).toBeCloseTo(0.75, 6);
    expect(uitkomst.laps).toBe(1);
    expect(uitkomst.fuelLitres).toBe(3);
    expect(uitkomst.reasonCode).toBe("last_lap");
  });

  it("geeft een bereik als de positie op de ronde onbekend is", () => {
    const uitkomst = horizon({ sessionTimeRemainingSeconds: 0, averageLapSeconds: 90 });

    expect(uitkomst.phase).toBe("last_lap");
    expect(uitkomst.exactLaps).toBe(1);
    expect(uitkomst.range).toEqual({ low: 0, high: 1 });
  });

  it("geeft geen getal zonder sessieklok en zonder raceafstand", () => {
    for (const klok of [null, -12, Number.NaN]) {
      const uitkomst = horizon({
        sessionTimeRemainingSeconds: klok,
        lapsCompleted: 23,
        plannedDurationMinutes: 120,
      });

      expect(uitkomst.basis).toBe("none");
      expect(uitkomst.phase).toBe("unknown");
      expect(uitkomst.finished).toBe(false);
      expect(uitkomst.laps).toBeNull();
      expect(uitkomst.reasonCode).toBe("no_clock");
    }
  });

  it("leest een geïnterpreteerde nul niet als finish", () => {
    // De geplande duur is verstreken, maar er is geen actuele klok: dat is geen
    // gemeten nul en dus geen finish.
    const uitkomst = horizon({
      plannedDurationMinutes: 120,
      lapsCompleted: 23,
      sessionTimeRemainingSeconds: null,
    });

    expect(uitkomst.finished).toBe(false);
    expect(uitkomst.laps).toBeNull();
    expect(uitkomst.reasonCode).toBe("no_clock");
  });

  it("geeft geen getal als de rondetijd ontbreekt", () => {
    const uitkomst = horizon({ sessionTimeRemainingSeconds: 600, averageLapSeconds: null });
    expect(uitkomst.laps).toBeNull();
    expect(uitkomst.reasonCode).toBe("no_reference_lap");
  });
});

describe("resolveFinishHorizon — afstandsrace", () => {
  it("neemt de leider als finish, niet de eigen geplande afstand", () => {
    // 120 rondes, eigen auto op 90, leider op 113: de race eindigt over 7
    // rondes, niet over 30.
    const uitkomst = horizon({ plannedLaps: 120, lapsCompleted: 90, leaderLapsCompleted: 113 });

    expect(uitkomst.basis).toBe("distance");
    expect(uitkomst.exactLaps).toBe(7);
    expect(uitkomst.laps).toBe(7);
    expect(uitkomst.reasonCode).toBe("ok");
  });

  it("laat de leiderpace de horizon niet veranderen", () => {
    const snel = horizon({
      plannedLaps: 120,
      lapsCompleted: 90,
      leaderLapsCompleted: 113,
      averageLapSeconds: 80,
    });
    const traag = horizon({
      plannedLaps: 120,
      lapsCompleted: 90,
      leaderLapsCompleted: 113,
      averageLapSeconds: 130,
    });

    expect(snel.laps).toBe(7);
    expect(traag.laps).toBe(7);
    expect(snel.reasonCode).toBe("ok");
  });

  it("neemt de connectorwaarde voor resterende raceafstand als die er is", () => {
    const uitkomst = horizon({ plannedLaps: 120, lapsCompleted: 90, sessionLapsRemaining: 7 });

    expect(uitkomst.exactLaps).toBe(7);
    expect(uitkomst.laps).toBe(7);
    expect(uitkomst.range).toEqual({ low: 6, high: 7 });
  });

  it("geeft zonder leider een benoemde bovengrens", () => {
    const uitkomst = horizon({ plannedLaps: 40, lapsCompleted: 10, lapDistancePct: 0.5 });

    expect(uitkomst.exactLaps).toBe(29.5);
    expect(uitkomst.laps).toBe(30);
    expect(uitkomst.reasonCode).toBe("no_leader");
    expect(uitkomst.reason).toMatch(/bovengrens/i);
  });

  it("geeft een bereik als de eigen positie op de ronde onbekend is", () => {
    const uitkomst = horizon({ plannedLaps: 40, lapsCompleted: 10 });

    expect(uitkomst.exactLaps).toBe(30);
    expect(uitkomst.range).toEqual({ low: 29, high: 30 });
    expect(uitkomst.laps).toBe(30);
  });

  it("geeft geen getal zonder geldige raceafstand", () => {
    const uitkomst = horizon({ plannedLaps: null, lapsCompleted: 23, sessionLapsRemaining: null });

    expect(uitkomst.basis).toBe("none");
    expect(uitkomst.laps).toBeNull();
    expect(uitkomst.reasonCode).toBe("no_distance");
  });

  it("neemt de kortste grens als tijd en afstand allebei bekend zijn", () => {
    const uitkomst = horizon({
      plannedLaps: 120,
      lapsCompleted: 90,
      leaderLapsCompleted: 113,
      sessionTimeRemainingSeconds: 3600,
      averageLapSeconds: 90,
    });

    expect(uitkomst.basis).toBe("both");
    expect(uitkomst.laps).toBe(7);
  });
});

describe("resolveFinishHorizon — echte finish", () => {
  it.each(["cool_down", "cooldown", "cool down", "cool-down"])("herkent definitief sessie-einde %s", (sessionState) => {
    const uitkomst = horizon({
      sessionState,
      sessionTimeRemainingSeconds: 0,
      lapDistancePct: 0.9,
      fuelPerLap: 3,
      fuelLitres: 10,
    });

    expect(uitkomst.phase).toBe("finished");
    expect(uitkomst.finished).toBe(true);
    expect(uitkomst.laps).toBe(0);
    expect(uitkomst.fuelLitres).toBe(0);
    expect(uitkomst.reasonCode).toBe("finished");
  });

  it.each([null, 40])("bewijst geen eigen finish uit de sessievlag (afstand %s)", (plannedLaps) => {
    const result = horizon({ sessionState: "checkered", plannedLaps, lapsCompleted: 38,
      leaderLapsCompleted: 40, lapDistancePct: 0.99, sessionTimeRemainingSeconds: 0, fuelPerLap: 3 });
    expect(result).toMatchObject({ finished: false, reasonCode: "finish_pending", laps: null,
      sufficient: null, fuelLitres: null, fuelLitresWithReserve: null });
  });

  it("verwerpt een gebroken eigen rondeteller als bewijs bij de vlag", () => {
    expect(horizon({ sessionState: "checkered", plannedLaps: 40, lapsCompleted: 40.1 }).finished).toBe(false);
  });

  it("herkent het einde van de raceafstand als echte finish", () => {
    const uitkomst = horizon({
      sessionLapsRemaining: 0,
      plannedLaps: 40,
      lapsCompleted: 40,
      sessionState: "racing",
    });

    expect(uitkomst.finished).toBe(true);
    expect(uitkomst.laps).toBe(0);
  });

  it("herkent de voltooide eigen raceafstand zonder sessiestatus", () => {
    const uitkomst = horizon({ plannedLaps: 40, lapsCompleted: 40 });

    expect(uitkomst.finished).toBe(true);
    expect(uitkomst.phase).toBe("finished");
    expect(uitkomst.laps).toBe(0);
  });
});

describe("resolveFinishHorizon — brandstof, reserve en stops", () => {
  it("rekent liters met hetzelfde verbruik en dezelfde reserve", () => {
    const uitkomst = horizon({
      sessionTimeRemainingSeconds: 900,
      averageLapSeconds: 90,
      fuelPerLap: 3,
      fuelLitres: 40,
      reserveLaps: 0.5,
    });

    expect(uitkomst.exactLaps).toBe(10);
    expect(uitkomst.fuelLitres).toBe(30);
    expect(uitkomst.fuelLitresWithReserve).toBe(31.5);
    expect(uitkomst.sufficient).toBe(true);
  });

  it("telt de resterende stops met dezelfde horizon", () => {
    const uitkomst = horizon({
      plannedLaps: 40,
      lapsCompleted: 10,
      lapDistancePct: 0,
      lapsOnFuel: 10,
      stintCapacityLaps: 9,
    });

    expect(uitkomst.exactLaps).toBe(30);
    expect(uitkomst.stopsRequired).toBe(3); // (30 − 10) / 9
  });

  it("zegt onvoldoende als de tank de horizon niet haalt", () => {
    const uitkomst = horizon({
      plannedLaps: 40,
      lapsCompleted: 10,
      lapDistancePct: 0,
      fuelPerLap: 3,
      fuelLitres: 20,
    });

    expect(uitkomst.fuelLitres).toBe(90);
    expect(uitkomst.sufficient).toBe(false);
  });
});
it("requires proof beyond a zero counter, lap edge or leader crossing",()=>{
 expect(horizon({sessionLapsRemaining:0,sessionTimeRemainingSeconds:90,averageLapSeconds:90}).finished).toBe(false);
 expect(horizon({sessionLapsRemaining:0}).laps).toBeNull();
 expect(horizon({sessionTimeRemainingSeconds:0,lapDistancePct:1}).phase).toBe("last_lap");
 expect(horizon({plannedLaps:40,lapsCompleted:38,leaderLapsCompleted:40}).laps).toBe(1);
 expect(horizon({sessionTimeRemainingSeconds:604800,sessionLapsRemaining:32767,averageLapSeconds:90}).laps).toBeNull();
});

it("does not round away a live final crossing close to the line", () => {
  for (const lapDistancePct of [0.9999999999,1]) {
    expect(horizon({sessionTimeRemainingSeconds:0,lapDistancePct,fuelPerLap:3}))
      .toMatchObject({laps:1,finished:false,phase:"last_lap",fuelLitres:3});
  }
});
