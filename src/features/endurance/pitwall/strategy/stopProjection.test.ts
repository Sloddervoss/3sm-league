import { describe, expect, it } from "vitest";
import { advise } from "./advise";
import { projectStop } from "./stopProjection";
import type { StopProjectionInput } from "./stopProjection";
import type { StrategySnapshot } from "./types";

/**
 * De stopprojectie.
 *
 * De getallen in deze tests zijn onafhankelijk nagerekend uit de referentie in
 * het plan, niet uit de implementatie:
 *
 *   bijAankomst = huidig − verbruikTotPitbox
 *   ruimte      = toegestaanMaximum − bijAankomst
 *   nodig       = max(0, behoefteVanBoxTotDoelInclReserve − bijAankomst)
 *   toevoegen   = min(ruimte, nodig)
 *
 * De kernvraag is niet "hoeveel past er nu bij", maar "hoeveel moet er bij de
 * stop die het advies noemt". Dat verschil is 70 versus 85 liter in het
 * verplichte proefgeval.
 */

const input = (overrides: Partial<StopProjectionInput> = {}): StopProjectionInput => ({
  fuelLitres: 30,
  fuelPerLap: 3,
  lapsToBox: 5,
  lapsBoxToTarget: 55,
  allowedMaxLitres: 100,
  reserveLaps: 0.5,
  fillStepLitres: 1,
  ...overrides,
});

describe("projectStop — verplicht proefgeval", () => {
  it("rekent met de aankomst, niet met de ruimte nu: 85 L, niet 70 L", () => {
    const projectie = projectStop(input());

    // 30 − 5 × 3 = 15 L bij aankomst.
    expect(projectie.arrivalLitres).toBe(15);
    // Ruimte nu is 100 − 30 = 70; die mag niet als tankopdracht dienen.
    expect(projectie.roomNowLitres).toBe(70);
    // Ruimte bij aankomst is 100 − 15 = 85.
    expect(projectie.roomAtArrivalLitres).toBe(85);
    // 55 rondes + 0,5 reserve = 55,5 × 3 = 166,5 L nodig vanaf de box.
    expect(projectie.neededFromBoxLitres).toBe(166.5);
    // 166,5 − 15 = 151,5 L tekort bij aankomst; de tank begrenst tot 85.
    expect(projectie.neededLitres).toBe(151.5);
    expect(projectie.fuelToAddLitres).toBe(85);
    expect(projectie.fuelToAddLitres).not.toBe(70);
    expect(projectie.targetAfterServiceLitres).toBe(100);
    // Wat deze stop niet kan dekken, blijft zichtbaar als tekort.
    expect(projectie.uncoveredLitres).toBe(66.5);
    expect(projectie.boxReachable).toBe(true);
    expect(projectie.reasonCode).toBe("ok");
  });

  it("houdt het totaaltekort tot de finish apart van het volume van deze stop", () => {
    // 60,5 ronden × 3 = 181,5 L nodig; 30 L nu + 2 keer maximaal 100 L = 230.
    const projectie = projectStop(input({ lapsToFinish: 60, remainingFillStops: 2 }));
    expect(projectie.fuelToAddLitres).toBe(85);
    expect(projectie.totalShortfallLitres).toBe(0);

    // Zonder bewezen aantal resterende tankbeurten is er geen totaaltekort.
    expect(projectStop(input({ lapsToFinish: 60, remainingFillStops: null })).totalShortfallLitres).toBeNull();
  });

  it("toont een bewezen tekort als zelfs maximale tankbeurten niet toereikend zijn", () => {
    // 181,5 L nodig, 10 L nu + één keer 20 L = 30 L beschikbaar.
    const projectie = projectStop(
      input({ fuelLitres: 10, allowedMaxLitres: 20, lapsToBox: 1, lapsToFinish: 60, remainingFillStops: 1 }),
    );
    expect(projectie.totalShortfallLitres).toBe(151.5);
  });
});

describe("projectStop — afronding op de bewezen instelstap", () => {
  it("rekent 10,5 L nodig uit en rondt pas daarna naar boven af", () => {
    // 8 ronden + 0,5 reserve = 8,5 × 3 = 25,5; aankomst 15 → 10,5 L nodig.
    const projectie = projectStop(input({ lapsBoxToTarget: 8 }));
    expect(projectie.neededLitres).toBe(10.5);
    expect(projectie.fuelToAddLitres).toBe(11); // op een stap van 1 L
    expect(projectie.roundedToStep).toBe(true);
    expect(projectie.targetAfterServiceLitres).toBe(26);
  });

  it("laat 10,5 L staan als de stap 0,5 L is", () => {
    const projectie = projectStop(input({ lapsBoxToTarget: 8, fillStepLitres: 0.5 }));
    expect(projectie.neededLitres).toBe(10.5);
    expect(projectie.fuelToAddLitres).toBe(10.5);
    expect(projectie.roundedToStep).toBe(false);
  });

  it("geeft geen schijnzekere liters zonder bewezen instelstap", () => {
    const projectie = projectStop(input({ lapsBoxToTarget: 8, fillStepLitres: null }));
    expect(projectie.neededLitres).toBe(10.5);
    expect(projectie.fuelToAddLitres).toBeNull();
    expect(projectie.targetAfterServiceLitres).toBeNull();
    expect(projectie.reasonCode).toBe("unknown_fill_step");
  });

  it("rondt niet boven de limiet af en laat het resttekort staan", () => {
    // Ruimte 10,4 L, nodig 10,5 L, stap 1 L: 11 past niet, 10 wel.
    const projectie = projectStop(
      input({ allowedMaxLitres: 25.4, lapsBoxToTarget: 8, fillStepLitres: 1 }),
    );
    expect(projectie.roomAtArrivalLitres).toBeCloseTo(10.4, 6);
    expect(projectie.fuelToAddLitres).toBe(10);
    expect(projectie.uncoveredLitres).toBeCloseTo(0.5, 6);
  });
});

describe("projectStop — grensgevallen", () => {
  it("meldt voldoende brandstof tot de finish zonder te tanken", () => {
    const projectie = projectStop(input({ fuelLitres: 50, lapsToBox: 0, lapsBoxToTarget: 10 }));
    expect(projectie.arrivalLitres).toBe(50);
    expect(projectie.neededLitres).toBe(0);
    expect(projectie.fuelToAddLitres).toBe(0);
    expect(projectie.uncoveredLitres).toBe(0);
    expect(projectie.reasonCode).toBe("ok");
  });

  it("vult een exact passende tank tot de limiet", () => {
    const projectie = projectStop(
      input({ fuelLitres: 0, lapsToBox: 0, lapsBoxToTarget: 50, reserveLaps: 0, fuelPerLap: 2 }),
    );
    expect(projectie.arrivalLitres).toBe(0);
    expect(projectie.roomAtArrivalLitres).toBe(100);
    expect(projectie.neededLitres).toBe(100);
    expect(projectie.fuelToAddLitres).toBe(100);
    expect(projectie.targetAfterServiceLitres).toBe(100);
    expect(projectie.uncoveredLitres).toBe(0);
  });

  it("rekent vanuit een lege tank bij de box", () => {
    const projectie = projectStop(
      input({ fuelLitres: 0, lapsToBox: 0, lapsBoxToTarget: 20, reserveLaps: 0 }),
    );
    expect(projectie.arrivalLitres).toBe(0);
    expect(projectie.roomNowLitres).toBe(100);
    expect(projectie.neededLitres).toBe(60);
    expect(projectie.fuelToAddLitres).toBe(60);
  });

  it("waarschuwt apart als de box niet meer haalbaar is", () => {
    const projectie = projectStop(input({ fuelLitres: 5, lapsToBox: 5 }));
    expect(projectie.arrivalLitres).toBe(-10);
    expect(projectie.boxReachable).toBe(false);
    expect(projectie.fuelToAddLitres).toBeNull();
    expect(projectie.roomAtArrivalLitres).toBeNull();
    expect(projectie.neededLitres).toBeNull();
    expect(projectie.reasonCode).toBe("box_unreachable");
    expect(projectie.reason).toContain("10 L");
  });

  it("meldt een gemiste stop ook als de tank leeg raakt vóór de box", () => {
    const projectie = projectStop(input({ lapsToBox: 12 }));
    expect(projectie.arrivalLitres).toBe(-6);
    expect(projectie.boxReachable).toBe(false);
    expect(projectie.fuelToAddLitres).toBeNull();
  });

  it("beperkt een verkorte tank tot de ruimte en toont het resttekort", () => {
    const projectie = projectStop(input({ allowedMaxLitres: 40 }));
    expect(projectie.fuelToAddLitres).toBe(25);
    expect(projectie.targetAfterServiceLitres).toBe(40);
    expect(projectie.uncoveredLitres).toBe(126.5);
  });

  it("geeft bij een vervroegde stop de ruimte van dat eerdere moment", () => {
    const projectie = projectStop(input({ lapsToBox: 2 }));
    expect(projectie.arrivalLitres).toBe(24);
    expect(projectie.roomAtArrivalLitres).toBe(76);
    expect(projectie.fuelToAddLitres).toBe(76);
  });

  it("tankt niet voor een laatste korte stint die de tank al haalt", () => {
    const projectie = projectStop(input({ lapsBoxToTarget: 4 }));
    expect(projectie.arrivalLitres).toBe(15);
    expect(projectie.neededLitres).toBe(0);
    expect(projectie.fuelToAddLitres).toBe(0);
  });

  it("rekent het nog te rijden deel van de huidige ronde mee", () => {
    // 3,4 ronde tot de box is 10,2 L, geen 9 L en geen 0 L.
    const projectie = projectStop(input({ lapsToBox: 3.4, fillStepLitres: 0.1 }));
    expect(projectie.arrivalLitres).toBeCloseTo(19.8, 6);
    expect(projectie.roomAtArrivalLitres).toBeCloseTo(80.2, 6);
    expect(projectie.fuelToAddLitres).toBeCloseTo(80.2, 6);
  });

  it("telt de reserve één keer, niet twee keer", () => {
    const zonder = projectStop(input({ reserveLaps: 0 })).neededLitres;
    const half = projectStop(input({ reserveLaps: 0.5 })).neededLitres;
    const anderhalf = projectStop(input({ reserveLaps: 1.5 })).neededLitres;
    expect(zonder).toBe(150);
    expect(half).toBe(151.5);
    expect(anderhalf).toBe(154.5);
    expect(anderhalf! - half!).toBe(3); // één ronde extra, niet twee
  });
});

describe("projectStop — weigert zonder bewijs", () => {
  it("verzint geen liters zonder toegestaan maximum", () => {
    const projectie = projectStop(input({ allowedMaxLitres: null }));
    expect(projectie.arrivalLitres).toBe(15);
    expect(projectie.roomNowLitres).toBeNull();
    expect(projectie.roomAtArrivalLitres).toBeNull();
    expect(projectie.neededLitres).toBe(151.5);
    expect(projectie.fuelToAddLitres).toBeNull();
    expect(projectie.reasonCode).toBe("unknown_limit");
  });

  it("verzint geen liters zonder bewezen afstand tot de box", () => {
    const projectie = projectStop(input({ lapsToBox: null }));
    expect(projectie.arrivalLitres).toBeNull();
    expect(projectie.roomNowLitres).toBe(70);
    expect(projectie.fuelToAddLitres).toBeNull();
    expect(projectie.boxReachable).toBeNull();
    expect(projectie.reasonCode).toBe("unknown_distance");
  });

  it("verzint geen liters zonder afstand na de stop", () => {
    const projectie = projectStop(input({ lapsBoxToTarget: null }));
    expect(projectie.arrivalLitres).toBe(15);
    expect(projectie.neededFromBoxLitres).toBeNull();
    expect(projectie.neededLitres).toBeNull();
    expect(projectie.fuelToAddLitres).toBeNull();
    expect(projectie.reasonCode).toBe("unknown_target");
  });

  it("verzint geen liters zonder brandstofniveau", () => {
    const projectie = projectStop(input({ fuelLitres: null }));
    expect(projectie.arrivalLitres).toBeNull();
    expect(projectie.roomNowLitres).toBeNull();
    expect(projectie.fuelToAddLitres).toBeNull();
    expect(projectie.reasonCode).toBe("unknown_fuel");
  });

  it("verzint geen liters zonder verbruik", () => {
    expect(projectStop(input({ fuelPerLap: 0 })).reasonCode).toBe("unknown_consumption");
    expect(projectStop(input({ fuelPerLap: null })).reasonCode).toBe("unknown_consumption");
  });

  it("wijst negatieve invoer af in plaats van ermee te rekenen", () => {
    expect(projectStop(input({ fuelLitres: -1 })).reasonCode).toBe("unknown_fuel");
    expect(projectStop(input({ lapsToBox: -1 })).reasonCode).toBe("unknown_distance");
    expect(projectStop(input({ lapsBoxToTarget: -1 })).reasonCode).toBe("unknown_target");
    expect(projectStop(input({ allowedMaxLitres: 0 })).reasonCode).toBe("unknown_limit");
  });
});

/**
 * Integratie met de echte motor. Deze tests gaan door `advise()` en bewijzen
 * dat het pitmoment blijft staan als de liters niet bewezen zijn.
 */
describe("advise — stopprojectie in de echte motor", () => {
  const snapshot = (overrides: Partial<StrategySnapshot> = {}): StrategySnapshot => ({
    raceClockSeconds: 600,
    lapsCompleted: 10,
    currentLapSeconds: 90,
    fuelLitres: 30,
    tankCapacityLitres: 100,
    plannedLaps: 70,
    plannedDurationMinutes: null,
    fuelPerLapSamples: [3, 3, 3, 3],
    fuelPerLapPrior: null,
    sampleAgeSeconds: 1,
    pitLaneSeconds: null,
    secondsPerLitre: 1,
    tyreSeconds: 30,
    lapsToPitBox: 8,
    sessionFuelLimitLitres: 100,
    fuelFillStepLitres: 1,
    ...overrides,
  });

  it("gebruikt de projectie voor het volume bij de genoemde stop", () => {
    const advies = advise(snapshot());

    expect(advies.decision).toBe("PIT_IN_LAPS");
    expect(advies.lapsUntilPit).toBe(8);
    expect(advies.stopProjection).not.toBeNull();
    expect(advies.stopProjection!.arrivalLitres).toBe(6); // 30 − 8 × 3
    expect(advies.stopProjection!.roomNowLitres).toBe(70);
    expect(advies.stopProjection!.roomAtArrivalLitres).toBe(94);
    expect(advies.fuelToAddLitres).toBe(94);
    expect(advies.fuelToAddLitres).not.toBe(70);
  });

  it("houdt het pitmoment als de liters niet bewezen zijn", () => {
    const advies = advise(
      snapshot({ lapsToPitBox: null, sessionFuelLimitLitres: null, fuelFillStepLitres: null }),
    );

    // De stopzelf blijft staan; alleen het volume verdwijnt.
    expect(advies.decision).toBe("PIT_IN_LAPS");
    expect(advies.lapsUntilPit).toBe(8);
    expect(advies.fuelToAddLitres).toBeNull();
    expect(advies.stopProjection).not.toBeNull();
    expect(advies.stopProjection!.reasonCode).not.toBe("ok");
  });

  it("geeft bij blijven buiten geen stopprojectie", () => {
    const advies = advise(snapshot({ plannedLaps: 40, fuelLitres: 100 }));
    expect(advies.decision).toBe("STAY_OUT");
    expect(advies.stopProjection).toBeNull();
    expect(advies.fuelToAddLitres).toBe(0);
  });

  it("geeft bij verouderde telemetrie geen stopprojectie", () => {
    const advies = advise(snapshot({ sampleAgeSeconds: 12 }));
    expect(advies.decision).toBe("NO_ADVICE");
    expect(advies.stopProjection).toBeNull();
    expect(advies.fuelToAddLitres).toBeNull();
  });
});
