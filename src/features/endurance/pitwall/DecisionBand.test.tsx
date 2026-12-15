import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { LanguageContext } from "@/i18n/languageContextCore";
import { DecisionBand } from "./DecisionBand";
import { advise } from "./strategy/advise";
import type { Advice, RaceProjection, StopProjection, StrategySnapshot, TyreFuelComparison } from "./strategy/types";
import type { TyreAdvice } from "./strategy/tyreWear";
import type { TyreEstimate } from "./strategy/tyreGrade";

afterEach(cleanup);

it("keeps the call stable across polls and separates a planned driver from the actual driver", () => {
  const show = (capturedAt: string) => <DecisionBand advice={advice({ stopProjection: projection(), fuelToAddLitres: 85 })}
    live capturedAt={capturedAt} currentDriver="Alex" nextDriver="Robin" />;
  const { rerender, container } = render(show("2026-01-01T10:01:02Z"));
  const status = screen.getByRole("status");
  expect(status).toHaveTextContent("PIT OVER 5 RONDES · Brandstof");
  // Extra grid rows used to push track markers and timing below the viewport.
  const context = container.querySelector(".pitwall-call-context");
  expect(context).toBeInTheDocument();
  expect(context?.closest(".pitwall-decision-content")).toBeNull();
  expect(context?.closest(".pitwall-call-stats")).toHaveTextContent("85 L");
  expect(container).toHaveTextContent("Nu: Alex");
  expect(container).toHaveTextContent("Gepland: Robin");
  expect(container).toHaveTextContent("15 L");
  expect(container).toHaveTextContent("85 L");
  rerender(show("2026-01-01T10:01:03Z"));
  expect(screen.getByRole("status")).toBe(status);
  expect(status).not.toHaveTextContent("10:01:03");
  expect(container).toHaveTextContent("10:01:03 UTC");
});
it("suppresses old action, litres and driver even when a stale view receives the previous advice", () => {
  const { container } = render(<DecisionBand live={false} currentDriver="Alex" capturedAt="2026-01-01T10:01:02Z"
    advice={advice({ stopProjection: projection(), fuelToAddLitres: 85 })} />);
  expect(container).not.toHaveTextContent(/Alex|PIT OVER|85 L|15 L/);
  expect(container).toHaveTextContent("Laatste meting 10:01:02 UTC");
});
it("localises the main call and distinguishes missing consumption from missing telemetry", () => {
  const view = (a: Advice) => <LanguageContext.Provider value={{ language: "en", setLanguage: () => {}, toggleLanguage: () => {}, t: x => x }}>
    <DecisionBand live advice={a} /></LanguageContext.Provider>;
  const { rerender, container } = render(view(advice()));
  rerender(view(advice({ fuelToAddLitres: null, stopProjection: projection({ reasonCode: "unknown_distance", reason: "Tankvolume onbekend", fuelToAddLitres: null }),
    tyres: tyres({ action: "NO_ADVICE", reasonCode: "too_few_samples", reason: "Onvoldoende metingen" }) })));
  expect(container).toHaveTextContent("Distance to the pit box is unconfirmed");
  expect(container).toHaveTextContent("Not enough laps with tyre readings");
  expect(container).toHaveTextContent("Fuel is the limit");
  expect(container).not.toHaveTextContent(/banden|rondes|Tankvolume|Onvoldoende|de grens/i);
  expect(screen.getByRole("status")).toHaveTextContent("PIT IN 5 LAPS · Fuel");
  rerender(view(advice({ decision: "NO_ADVICE", reasonCode: "no_consumption", reason: "" })));
  expect(screen.getByRole("status")).toHaveTextContent("Learning fuel use");
});

const tyres = (overrides: Partial<TyreAdvice> = {}): TyreAdvice => ({
  action: "CHANGE_AT_PLANNED_STOP",
  wearPerLap: 0.45,
  lapsRemaining: 24,
  weakestCorner: "fl",
  mustSurviveLaps: 18,
  horizon: "planned_stop",
  reliable: true,
  samples: 8,
  reasonCode: "change_at_planned_stop",
  reason: "Banden gaan nog 24 rondes mee (0,45 punt per ronde op linksvoor); de geplande stop is over 18, dus wisselen bij die stop.",
  ...overrides,
});

/** Graad A met de getallen uit plan-03 T14(a): 62% · −1,8/r · nog 12. */
const estimate = (overrides: Partial<TyreEstimate> = {}): TyreEstimate => ({
  grade: "A",
  source: "server",
  weakest: "fl",
  restPct: 62,
  ratePerLap: 1.8,
  marginPp: 4,
  sigmaLaps: 1.1,
  lapsToThreshold: 12.22,
  lapsRange: { low: 11, high: 14 },
  pctRange: null,
  cause: null,
  causeLap: null,
  causeLaps: 21,
  limitPct: 40,
  samples: 1,
  ...overrides,
});

/** Twee grenzen in dezelfde eenheid: banden 12, tank 15. */
const tyreFuel = (banden = 12, tank = 15): TyreFuelComparison => ({
  tyres: { laps: banden, range: { low: 11, high: 14 }, limitPct: 40 },
  fuel: { laps: tank, range: { low: 14, high: 16 }, limitPct: 0 },
});

const advice = (overrides: Partial<Advice> = {}): Advice => ({
  decision: "PIT_IN_LAPS",
  lapsUntilPit: 5,
  fuelToAddLitres: 42,
  confidence: "high",
  reasonCode: "in_window",
  reason: "Over 5 rondes naar binnen voor brandstof.",
  window: null,
  fuel: { perLap: 3, sigma: 0.02, samples: 10, rejected: 0, source: "measured" },
  pitLoss: null,
  lapsOnFuel: 6,
  lapsToFinish: 40,
  tyres: null,
  binding: "fuel",
  tyreFuel: tyreFuel(12, 5),
  tyreEstimate: null,
  ...overrides,
});

/**
 * De vijf brandstofgrootheden rond één stop. Het verplichte proefgeval uit het
 * plan: 30 L nu, 5 rondes tot de box, 100 L toegestaan → 15 L bij aankomst en
 * 85 L bijtanken, niet de 70 L die "ruimte nu" zou opleveren.
 */
const projection = (overrides: Partial<StopProjection> = {}): StopProjection => ({
  lapsToBox: 5,
  lapsBoxToTarget: 55,
  arrivalLitres: 15,
  roomNowLitres: 70,
  roomAtArrivalLitres: 85,
  neededFromBoxLitres: 166.5,
  neededLitres: 151.5,
  fuelToAddLitres: 85,
  targetAfterServiceLitres: 100,
  uncoveredLitres: 66.5,
  totalShortfallLitres: 0,
  boxReachable: true,
  roundedToStep: false,
  fillStepLitres: 1,
  race: null,
  reasonCode: "ok",
  reason: "Verwacht 15 L bij aankomst; 85 L bijtanken tot 100 L.",
  ...overrides,
});

const race = (overrides: Partial<RaceProjection> = {}): RaceProjection => ({
  stints: [],
  plannedStops: 3,
  stopsUsed: 3,
  finishFeasible: true,
  totalShortfallLitres: 0,
  reasonCode: "ok",
  reason: "Finish bereikt in 4 stint(s) met 3 stop(s).",
  ...overrides,
});

describe("DecisionBand", () => {
  it("toont het advies als één regel met de deadline", () => {
    render(<DecisionBand advice={advice()} />);
    expect(screen.getByText("PIT OVER 5 RONDES")).toBeInTheDocument();
    expect(screen.getByText("Over 5 rondes naar binnen voor brandstof.")).toBeInTheDocument();
    expect(screen.getByText("42 L")).toBeInTheDocument();
  });

  it("zegt blijven buiten als de tank het haalt", () => {
    render(<DecisionBand advice={advice({ decision: "STAY_OUT", lapsUntilPit: null, reasonCode: "fuel_to_finish" })} />);
    expect(screen.getByText("BLIJF BUITEN")).toBeInTheDocument();
  });

  it("vat blijven buiten samen in één regel in plaats van twee rijen", () => {
    const { container } = render(
      <DecisionBand
        advice={advice({
          decision: "STAY_OUT",
          lapsUntilPit: null,
          lapsToFinish: 9,
          lapsOnFuel: 9,
          binding: null,
          tyreFuel: tyreFuel(12, 8),
          tyreEstimate: estimate(),
        })}
      />,
    );
    expect(container.querySelector("[data-pitwall-stay-out]")?.textContent).toBe(
      "banden 62% · tank 9 rondes · beide halen de finish (9 rondes)",
    );
    expect(container.querySelector("[data-pitwall-tyre-fuel]")).toBeNull();
  });

  it("gebruikt bereik en geen pitdeadline of experimentele band als bewijs voor de finish", () => {
    const {container} = render(<DecisionBand advice={advice({decision:"STAY_OUT", binding:null,
      lapsUntilPit:null, lapsOnFuel:1, lapsToFinish:1, tyreFuel:tyreFuel(2,0),
      tyreEstimate:estimate({experimenteel:true})})} />);
    expect(container.querySelector("[data-pitwall-stay-out]")).toHaveTextContent("tank 1 ronde · haalt de finish (1 ronde)");
    expect(container).not.toHaveTextContent(/beide halen|tank 0 rondes/);
  });

  it("maakt van geen advies een rustige toestand met oorzaak", () => {
    render(
      <DecisionBand
        advice={advice({
          decision: "NO_ADVICE",
          lapsUntilPit: null,
          fuelToAddLitres: null,
          confidence: "none",
          reasonCode: "stale_telemetry",
          reason: "Telemetrie is 12 s oud; geen advies op verouderde cijfers.",
          lapsOnFuel: null,
          binding: null,
          tyreFuel: null,
        })}
      />,
    );
    expect(screen.getByText("GEEN ADVIES")).toBeInTheDocument();
    expect(screen.getByText(/12 s oud/)).toBeInTheDocument();
    // Geen lege vakjes bij een lege meting: de reden is dan de hele boodschap.
    expect(screen.queryByText("bijtanken")).not.toBeInTheDocument();
    expect(screen.queryByText("zekerheid tank")).not.toBeInTheDocument();
  });

  it("toont een streepje in plaats van een verzonnen getal", () => {
    render(<DecisionBand advice={advice({ fuelToAddLitres: null })} />);
    expect(screen.getAllByText("—")).toHaveLength(1);
  });

  it("toont de bandenrij met de graad, het woord en het bereik in rondes", () => {
    const { container } = render(<DecisionBand advice={advice({ tyres: tyres(), tyreEstimate: estimate() })} />);
    expect(screen.getByText("wisselen bij stop")).toBeInTheDocument();
    expect(screen.getByText("A · sterk")).toBeInTheDocument();
    // Geen percentage rest meer: het bereik in rondes is de mededeling.
    expect(container.querySelector("[data-pitwall-tyre-grade='A']")?.textContent).toContain(
      "11–14 rondes tot 40%",
    );
    expect(container.textContent).not.toContain("62%");
  });

  it("toont bij graad D alleen de oorzaak en geen percentage", () => {
    const { container } = render(
      <DecisionBand
        advice={advice({
          tyres: tyres({ action: "NO_ADVICE", lapsRemaining: null }),
          tyreEstimate: estimate({
            grade: "D",
            restPct: null,
            ratePerLap: null,
            lapsToThreshold: null,
            lapsRange: null,
            limitPct: null,
            cause: "stalled_values",
            causeLap: 7,
          }),
        })}
      />,
    );
    expect(screen.getByText("geen bandenadvies")).toBeInTheDocument();
    // Graad D heet "plan": de stop komt dan uit het plan, niet uit de band.
    expect(screen.getByText("D · plan")).toBeInTheDocument();
    expect(container.querySelector("[data-pitwall-tyre-grade='D']")?.textContent).toContain(
      "— · waarde staat stil sinds r7",
    );
  });

  it("houdt de invariant: het getal in de kop is het getal van de bindende rij", () => {
    const { container } = render(
      <DecisionBand
        advice={advice({
          decision: "PIT_IN_LAPS",
          lapsUntilPit: 12,
          reasonCode: "tyre_life",
          reason: "Banden zijn over 12 rondes op de grens van 40%.",
          tyres: tyres({ action: "CHANGE_BEFORE_PLANNED_STOP", lapsRemaining: 12 }),
          tyreEstimate: estimate(),
          binding: "tyres",
          tyreFuel: tyreFuel(12, 15),
        })}
      />,
    );

    expect(screen.getByText("PIT OVER 12 RONDES")).toBeInTheDocument();
    const bandenrij = container.querySelector("[data-pitwall-constraint='tyres']");
    const tankrij = container.querySelector("[data-pitwall-constraint='fuel']");
    expect(bandenrij?.getAttribute("data-pitwall-constraint-active")).toBe("true");
    expect(tankrij?.getAttribute("data-pitwall-constraint-active")).toBeNull();
    expect(bandenrij?.textContent).toContain("nog 12 rondes");
    // De zin komt uit dezelfde keuze als de pijl, dus hij kan het er niet mee oneens zijn.
    expect(container.querySelector("[data-pitwall-binding-sentence]")?.textContent).toBe(
      "banden zijn de grens; wissel bij de stop van r12",
    );
  });

  it("zegt bij een onbekende band dat de tank de grens is, niet dat de banden ok zijn", () => {
    const { container } = render(
      <DecisionBand
        advice={advice({
          decision: "PIT_IN_LAPS",
          lapsUntilPit: 5,
          binding: "fuel",
          tyreFuel: { tyres: { laps: null, range: null, limitPct: null }, fuel: { laps: 5, range: null, limitPct: 0 } },
          tyreEstimate: estimate({ grade: "C", pctRange: { low: 55, high: 70 }, limitPct: null, lapsToThreshold: null }),
          tyres: tyres({ action: "NO_ADVICE" }),
        })}
      />,
    );
    expect(container.querySelector("[data-pitwall-binding-sentence]")?.textContent).toBe(
      "tank is de grens; banden onbekend",
    );
    expect(screen.queryByText("banden ok")).not.toBeInTheDocument();
  });
});

/**
 * De stopprojectie in de band.
 *
 * De band toont één volume: dat van de genoemde stop. "Ruimte nu", "nodig" en
 * het totaaltekort staan apart in de motor en mogen niet als tweede opdracht
 * lezen. Zonder bewijs blijft het pitmoment staan en zegt de band waarom de
 * liters ontbreken.
 */
describe("DecisionBand — stopprojectie", () => {
  it("toont 85 L voor de stop en niet de 70 L ruimte van nu", () => {
    const { container } = render(
      <DecisionBand
        advice={advice({ fuelToAddLitres: 85, stopProjection: projection({ race: race() }) })}
      />,
    );

    expect(screen.getByText("PIT OVER 5 RONDES")).toBeInTheDocument();
    expect(screen.getByText("bijtanken")).toBeInTheDocument();
    expect(screen.getByText("85 L")).toBeInTheDocument();

    const blok = container.querySelector("[data-pitwall-stop-projection='ok']");
    expect(blok?.getAttribute("data-pitwall-stop-add")).toBe("85");
    expect(blok?.getAttribute("data-pitwall-room-now")).toBe("70");
    expect(blok?.getAttribute("data-pitwall-finish-feasible")).toBe("true");
    expect(blok?.textContent).toContain("verwacht bij aankomst 15 L");
    expect(blok?.textContent).toContain("ruimte 85 L");
    expect(blok?.textContent).toContain("doel na service 100 L");

    // Het tekort en de ruimte van nu zijn geen tweede tankopdracht.
    expect(container.textContent).not.toContain("151,5");
    expect(container.textContent).not.toContain("66,5");
    expect(container.textContent).not.toContain("70 L");
  });

  it("houdt het pitmoment als het toegestane maximum onbekend is", () => {
    const { container } = render(
      <DecisionBand
        advice={advice({
          fuelToAddLitres: null,
          stopProjection: projection({
            roomNowLitres: null,
            roomAtArrivalLitres: null,
            neededLitres: 151.5,
            fuelToAddLitres: null,
            targetAfterServiceLitres: null,
            uncoveredLitres: null,
            totalShortfallLitres: null,
            reasonCode: "unknown_limit",
            reason: "Tankvolume onbekend: het toegestane maximum voor deze sessie ontbreekt.",
          }),
        })}
      />,
    );

    expect(screen.getByText("PIT OVER 5 RONDES")).toBeInTheDocument();
    expect(screen.queryByText("GEEN ADVIES")).not.toBeInTheDocument();
    expect(screen.getByText("—")).toBeInTheDocument();
    expect(screen.getByText(/toegestane maximum/)).toBeInTheDocument();
    expect(container.querySelector("[data-pitwall-stop-unknown]")).not.toBeNull();
    // De aankomst is wél bekend; alleen de opdracht ontbreekt.
    expect(container.querySelector("[data-pitwall-stop-arrival]")?.textContent).toContain("15 L");
    // Zonder maximum geen groen haalbaarheidsoordeel, ook niet impliciet.
    expect(
      container
        .querySelector("[data-pitwall-stop-projection]")
        ?.getAttribute("data-pitwall-finish-feasible"),
    ).toBe("unknown");
  });

  it("zegt waarom de liters ontbreken als de afstand tot de box onbekend is", () => {
    const { container } = render(
      <DecisionBand
        advice={advice({
          fuelToAddLitres: null,
          stopProjection: projection({
            lapsToBox: null,
            arrivalLitres: null,
            roomAtArrivalLitres: null,
            neededFromBoxLitres: null,
            neededLitres: null,
            fuelToAddLitres: null,
            targetAfterServiceLitres: null,
            uncoveredLitres: null,
            totalShortfallLitres: null,
            boxReachable: null,
            reasonCode: "unknown_distance",
            reason: "Tankvolume onbekend: de afstand tot de pitbox is niet bewezen.",
          }),
        })}
      />,
    );

    expect(screen.getByText("PIT OVER 5 RONDES")).toBeInTheDocument();
    expect(screen.getByText(/afstand tot de pitbox/)).toBeInTheDocument();
    expect(container.querySelector("[data-pitwall-stop-arrival]")).toBeNull();
    expect(container.querySelector("[data-pitwall-stop-projection='unknown_distance']")).not.toBeNull();
  });

  it("toont de afgeronde tankstap en niet de onafgeronde behoefte", () => {
    const { container } = render(
      <DecisionBand
        advice={advice({
          fuelToAddLitres: 11,
          stopProjection: projection({
            neededLitres: 10.5,
            fuelToAddLitres: 11,
            targetAfterServiceLitres: 26,
            uncoveredLitres: 0,
            roundedToStep: true,
            reason: "Verwacht 15 L bij aankomst; 11 L bijtanken tot 26 L. Afgerond op 1 L.",
          }),
        })}
      />,
    );

    expect(screen.getByText("11 L")).toBeInTheDocument();
    expect(container.textContent).not.toContain("10,5 L");
    expect(container.querySelector("[data-pitwall-stop-projection='ok']")?.getAttribute(
      "data-pitwall-stop-target",
    )).toBe("26");
  });

  it("toont 10,5 L bij een bewezen stap van 0,5 L", () => {
    render(
      <DecisionBand
        advice={advice({
          fuelToAddLitres: 10.5,
          stopProjection: projection({
            neededLitres: 10.5,
            fuelToAddLitres: 10.5,
            targetAfterServiceLitres: 25.5,
            uncoveredLitres: 0,
            fillStepLitres: 0.5,
            reason: "Verwacht 15 L bij aankomst; 10,5 L bijtanken tot 25,5 L.",
          }),
        })}
      />,
    );

    expect(screen.getByText("10,5 L")).toBeInTheDocument();
  });

  it("toont 10,55 L bij een stap van 0,05 L en geen 10,6 L", () => {
    const { container } = render(
      <DecisionBand
        advice={advice({
          fuelToAddLitres: 10.55,
          stopProjection: projection({
            neededLitres: 10.53,
            fuelToAddLitres: 10.55,
            targetAfterServiceLitres: 25.55,
            uncoveredLitres: 0,
            roundedToStep: true,
            fillStepLitres: 0.05,
            reason: "Verwacht 15 L bij aankomst; 10,55 L bijtanken tot 25,55 L.",
          }),
        })}
      />,
    );

    expect(screen.getByText("10,55 L")).toBeInTheDocument();
    expect(container.textContent).toContain("doel na service 25,55 L");
    expect(container.textContent).not.toContain("10,6 L");
    expect(container.textContent).not.toContain("10,5 L");
  });

  it("meldt een tegenstrijdige stop zonder het pitmoment te verliezen", () => {
    const { container } = render(
      <DecisionBand
        advice={advice({
          fuelToAddLitres: null,
          stopProjection: projection({
            arrivalLitres: null,
            roomAtArrivalLitres: null,
            neededFromBoxLitres: null,
            neededLitres: null,
            fuelToAddLitres: null,
            targetAfterServiceLitres: null,
            uncoveredLitres: null,
            totalShortfallLitres: null,
            boxReachable: null,
            reasonCode: "contradictory_distance",
            reason:
              "De opgegeven stop ligt later dan het laatste haalbare pitmoment; de stop is gewijzigd of gemist.",
          }),
        })}
      />,
    );

    expect(screen.getByText("PIT OVER 5 RONDES")).toBeInTheDocument();
    expect(screen.getByText(/gewijzigd of gemist/)).toBeInTheDocument();
    expect(container.querySelector("[data-pitwall-stop-arrival]")).toBeNull();
    expect(container.querySelector("[data-pitwall-stop-unknown]")).not.toBeNull();
  });

  it("maakt van een tekort in het plan geen groene haalbaarheidsclaim", () => {
    const { container } = render(
      <DecisionBand
        advice={advice({
          fuelToAddLitres: 85,
          stopProjection: projection({
            race: race({
              finishFeasible: false,
              reasonCode: "plan_shortfall",
              totalShortfallLitres: 29,
              reason: "Met 2 stop(s) blijft er 29 L tekort in de laatste stint.",
            }),
          }),
        })}
      />,
    );

    expect(
      container
        .querySelector("[data-pitwall-stop-projection]")
        ?.getAttribute("data-pitwall-finish-feasible"),
    ).toBe("false");
    // De band noemt de finish niet haalbaar en toont het plan- tekort niet als
    // tankopdracht; alleen het volume van de genoemde stop staat er.
    expect(container.textContent).not.toContain("haalbaar");
    expect(container.textContent).not.toContain("29 L");
  });

  it("toont geen stopprojectie bij blijven buiten", () => {
    const { container } = render(
      <DecisionBand
        advice={advice({
          decision: "STAY_OUT",
          lapsUntilPit: null,
          fuelToAddLitres: 0,
          stopProjection: projection(),
        })}
      />,
    );

    expect(screen.getByText("BLIJF BUITEN")).toBeInTheDocument();
    expect(container.querySelector("[data-pitwall-stop-projection]")).toBeNull();
    expect(container.textContent).not.toContain("bij aankomst");
  });
});

/**
 * Dezelfde motor, maar dan door de band heen. Zo is bewezen dat het getal dat
 * `advise()` rekent ook het getal is dat de rijder ziet.
 */
describe("DecisionBand — echte motor", () => {
  const engineSnapshot = (overrides: Partial<StrategySnapshot> = {}): StrategySnapshot => ({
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
    lapsToPitBox: 5,
    sessionFuelLimitLitres: 100,
    fuelFillStepLitres: 1,
    tyreEstimate: {
      grade: "A",
      source: "server",
      weakest: "fl",
      restPct: 60,
      ratePerLap: 4,
      marginPp: 1,
      sigmaLaps: 1,
      lapsToThreshold: 5,
      lapsRange: { low: 4, high: 6 },
      pctRange: null,
      cause: null,
      causeLap: null,
      causeLaps: 10,
      limitPct: 40,
      samples: 10,
    },
    ...overrides,
  });

  it("toont 85 L uit advise() en noemt de finish alleen bewezen haalbaar", () => {
    const { container } = render(<DecisionBand advice={advise(engineSnapshot())} />);

    expect(screen.getByText("PIT OVER 5 RONDES")).toBeInTheDocument();
    expect(screen.getByText("85 L")).toBeInTheDocument();
    expect(
      container
        .querySelector("[data-pitwall-stop-projection]")
        ?.getAttribute("data-pitwall-finish-feasible"),
    ).toBe("true");
    expect(container.textContent).toContain("verwacht bij aankomst 15 L");
  });

  it("toont 10,5 L uit advise() voor de laatste korte stint", () => {
    const advies = advise(engineSnapshot({ plannedLaps: 23, fuelFillStepLitres: 0.5 }));
    const { container } = render(<DecisionBand advice={advies} />);

    expect(screen.getByText("PIT OVER 5 RONDES")).toBeInTheDocument();
    expect(screen.getByText("10,5 L")).toBeInTheDocument();
    expect(container.textContent).toContain("doel na service 25,5 L");
  });
});

/**
 * De reparatiestrook.
 *
 * Alleen bij IN_BOX (pitstraat, niet per se de box) en met drie woorden die niet
 * inwisselbaar zijn. De strook is een regel in de band, geen paneel: geen extra
 * sectie, geen tabel.
 */
describe("DecisionBand — reparatiestrook in de box", () => {
  const inBox = (repair: "mandatory" | "optional" | "unknown", repairSeconds: number | null) =>
    ({ phase: "IN_BOX" as const, repair, repairSeconds });

  it("zegt verplicht met de tijd als de auto gerepareerd moet worden", () => {
    const { container } = render(<DecisionBand advice={advice({ inBox: inBox("mandatory", 42) })} />);
    const strook = container.querySelector("[data-pitwall-in-box]");
    expect(strook?.getAttribute("data-pitwall-in-box")).toBe("mandatory");
    expect(strook?.textContent).toContain("pitstraat");
    expect(strook?.textContent).not.toContain("in de box");
    expect(strook?.textContent).toContain("reparatie verplicht");
    expect(strook?.textContent).toContain("42 s");
  });

  it("zegt optioneel als het tijdwinst is en geen voorwaarde", () => {
    const { container } = render(<DecisionBand advice={advice({ inBox: inBox("optional", 8) })} />);
    const strook = container.querySelector("[data-pitwall-in-box]");
    expect(strook?.getAttribute("data-pitwall-in-box")).toBe("optional");
    expect(strook?.textContent).toContain("reparatie optioneel");
    expect(strook?.textContent).toContain("8 s");
  });

  it("zegt onbekend met een streepje in plaats van een verzonnen tijd", () => {
    const { container } = render(<DecisionBand advice={advice({ inBox: inBox("unknown", null) })} />);
    const strook = container.querySelector("[data-pitwall-in-box]");
    expect(strook?.getAttribute("data-pitwall-in-box")).toBe("unknown");
    expect(strook?.textContent).toContain("reparatie onbekend");
    expect(strook?.querySelector("[data-pitwall-repair-seconds='unknown']")?.textContent).toBe("—");
    // En de voorlezer krijgt "onbekend", geen streepje.
    expect(strook?.querySelector("[data-pitwall-repair-seconds]")?.getAttribute("aria-label")).toBe(
      "reparatietijd onbekend",
    );
  });

  it("laat de strook weg buiten de pitbox", () => {
    const { container } = render(<DecisionBand advice={advice({ inBox: null })} />);
    expect(container.querySelector("[data-pitwall-in-box]")).toBeNull();
    expect(container.textContent).not.toContain("pitstraat");
  });

  it("leest in één oogopslag: eerst de reparatie, dan de band", () => {
    const { container } = render(
      <DecisionBand
        advice={advice({ inBox: inBox("mandatory", 42), tyres: tyres(), tyreEstimate: estimate() })}
      />,
    );
    const tekst = container.textContent?.replace(/\s+/g, " ").trim() ?? "";
    const reparatie = tekst.indexOf("reparatie verplicht");
    const band = tekst.indexOf("wisselen bij stop");
    // De strook staat vóór de bandenrij: in de box is de reparatie het nieuws.
    expect(reparatie).toBeGreaterThan(-1);
    expect(band).toBeGreaterThan(reparatie);
  });

  it("blijft binnen de bestaande band: geen tweede sectie of tabel", () => {
    const { container } = render(<DecisionBand advice={advice({ inBox: inBox("mandatory", 42) })} />);
    expect(container.querySelectorAll("section")).toHaveLength(1);
    expect(container.querySelectorAll("table")).toHaveLength(0);
    const band = container.querySelector("[data-pitwall-decision-band]");
    expect(band?.querySelector("[data-pitwall-in-box]")).not.toBeNull();
  });
});
