import { estimateFuelToFinish } from "./fuelToFinish";
import { resolveFinishHorizon, type FinishHorizonInput } from "./finish";
import {
  estimateFuelPerLap,
  lapsOnFuel as computeLapsOnFuel,
} from "./fuelModel";
import { computePitLoss } from "./pitLoss";
import { pitBoxRepair } from "./pitService";
import { computePitWindow, stintCapacityLaps } from "./pitWindow";
import { boxDistance } from "./pitPassage";
import { projectStop } from "./stopProjection";
import { clientTyreEstimate, type TyreEstimate } from "./tyreGrade";
import { adviseTyreChange, type TyreAdvice } from "./tyreWear";
import type {
  Advice,
  BindingConstraint,
  Confidence,
  StrategySnapshot,
  TyreFuelComparison,
} from "./types";

/**
 * Het advies.
 *
 * Dit is de enige plek die een beslissing neemt. Alles eronder rekent; hier
 * wordt gekozen, en elke uitkomst draagt een reason_code zodat de UI kan uitleggen
 * waarom. Liever "geen advies" met een oorzaak dan een getal dat niet te
 * onderbouwen is.
 *
 * Er is één grens en die wordt hier één keer getrokken. Banden en tank staan
 * allebei in dezelfde eenheid — rondes tot hun grens — en `lapsUntilPit` is per
 * definitie de kleinste van de twee (`bindingConstraint`). Wie dat getal in de
 * UI opnieuw uitrekent, krijgt twee getallen die het niet eens zijn; dat is de
 * duurste faalvorm van dit paneel.
 */

/** Boven deze leeftijd is de meting te oud om op te sturen. */
const MAX_SAMPLE_AGE_SECONDS = 5;

/**
 * Twee grenzen die minder dan een halve ronde verschillen zijn in hele rondes
 * dezelfde grens. Dan is de eerlijke uitspraak "beide", niet een pijltje dat
 * elke ronde van kant wisselt.
 */
const BINDING_TIE_LAPS = 0.5;

function confidenceFor(snapshot: StrategySnapshot, samples: number, sigma: number | null, perLap: number | null): Confidence {
  if (snapshot.sampleAgeSeconds > MAX_SAMPLE_AGE_SECONDS) return "none";
  if (perLap == null || perLap <= 0) return "none";
  const ruis = sigma == null ? 0 : sigma / perLap;
  if (samples >= 8 && ruis <= 0.05) return "high";
  if (samples >= 4) return "medium";
  if (samples >= 1) return "low";
  return "none";
}

/**
 * Resterende sessietijd in seconden.
 *
 * Alleen de klok die de connector zelf meestuurt. De geplande duur is geen
 * resterende tijd: een sessie kan worden verlengd of ingekort, en uit een
 * catalogusduur afgeleide "resterende" tijd is een aanname, geen meting. Nul is
 * een echte meting (de klok is op); null betekent onbekend.
 */
export function remainingSessionSeconds(snapshot: StrategySnapshot): number | null {
  const direct = snapshot.sessionTimeRemainingSeconds;
  return typeof direct === "number" && Number.isFinite(direct) && direct >= 0 ? direct : null;
}

/** Rondetijd waarmee de resterende tijd naar rondes gaat: gemiddelde, anders de laatste ronde. */
export function referenceLapSeconds(snapshot: StrategySnapshot): number | null {
  const gemiddeld = snapshot.averageLapSeconds;
  if (typeof gemiddeld === "number" && Number.isFinite(gemiddeld) && gemiddeld > 0) return gemiddeld;
  return snapshot.currentLapSeconds != null && snapshot.currentLapSeconds > 0
    ? snapshot.currentLapSeconds
    : null;
}

/** De invoer van de ene finishhorizon, uit de momentopname. */
function finishHorizonInput(snapshot: StrategySnapshot): FinishHorizonInput {
  return {
    sessionTimeRemainingSeconds: snapshot.sessionTimeRemainingSeconds ?? null,
    sessionLapsRemaining: snapshot.sessionLapsRemaining ?? null,
    plannedLaps: snapshot.plannedLaps,
    lapsCompleted: snapshot.lapsCompleted,
    leaderLapsCompleted: snapshot.leaderLapsCompleted ?? null,
    leaderLapDistancePct: snapshot.leaderLapDistancePct ?? null,
    lapDistancePct: snapshot.lapDistancePct ?? null,
    sessionState: snapshot.sessionState ?? null,
    plannedDurationMinutes: snapshot.plannedDurationMinutes,
    averageLapSeconds: referenceLapSeconds(snapshot),
  };
}

/** Resterende rondes tot de finish, of null als de finish onbekend is. */
export function lapsToFinish(snapshot: StrategySnapshot): number | null {
  return resolveFinishHorizon(finishHorizonInput(snapshot)).laps;
}

export interface BindingInput {
  /** Rondes tot de bandengrens; null als de graad geen getal toelaat (C/D). */
  tyreLaps: number | null;
  /** Rondes tot de tankgrens; null als de tankinhoud onbekend is. */
  fuelLaps: number | null;
}

export interface BindingResult {
  binding: BindingConstraint | null;
  /** De bindende grens; altijd `min(tyreLaps, fuelLaps)` van wat bekend is. */
  laps: number | null;
}

/**
 * De enige selector tussen de twee grenzen.
 *
 * Harde invariant, en de hele reden dat deze functie bestaat:
 * `laps === min(band, tank)`. Onbekend telt niet als oneindig en ook niet als
 * nul — is één van de twee onbekend, dan is de ander de grens en zegt `binding`
 * welke dat is. Zijn ze allebei onbekend, dan is er geen grens en geen advies.
 */
export function bindingConstraint(input: BindingInput): BindingResult {
  const { tyreLaps, fuelLaps } = input;
  if (tyreLaps == null && fuelLaps == null) return { binding: null, laps: null };
  if (tyreLaps == null) return { binding: "fuel", laps: fuelLaps };
  if (fuelLaps == null) return { binding: "tyres", laps: tyreLaps };

  if (Math.abs(tyreLaps - fuelLaps) < BINDING_TIE_LAPS) {
    return { binding: "both", laps: Math.min(tyreLaps, fuelLaps) };
  }
  return tyreLaps < fuelLaps
    ? { binding: "tyres", laps: tyreLaps }
    : { binding: "fuel", laps: fuelLaps };
}

/**
 * Presentatie-uitkomst zonder live telemetrie.
 *
 * De rekenkern weigert zelf al op een oude meting, maar de UI mag daar niet van
 * afhangen: een server kan de strategierij verversen zonder dat er een nieuw
 * frame is. Deze functie maakt van elke bestaande Advice expliciet "geen
 * advies", zonder de oude stop, liters of banden te laten staan.
 */
export function withoutLiveTelemetry(advice: Advice, reason = "Geen actuele telemetrie — geen advies."): Advice {
  return {
    ...advice,
    decision: "NO_ADVICE",
    // Explicit null prevents the fuel panel falling back to the delayed frame.
    fuel: { ...advice.fuel, tankLitres: null },
    lapsOnFuel: null,
    fuelToFinish: null,
    lapsUntilPit: null,
    fuelToAddLitres: null,
    confidence: "none",
    reasonCode: "stale_telemetry",
    reason,
    window: null,
    binding: null,
    tyreFuel: null,
    tyres: null,
    tyreEstimate: null,
    inBox: null,
    stopProjection: null,
    finish: null,
  };
}

export function advise(snapshot: StrategySnapshot): Advice {
  const reserve = snapshot.reserveLaps ?? 0.5;
  const measuredFuel = estimateFuelPerLap(snapshot.fuelPerLapSamples, snapshot.fuelPerLapPrior);
  const learned = snapshot.learnedFuelUpper;
  const adjusted = typeof learned === "number" && Number.isFinite(learned) && learned >= 0.2 && learned <= 15
    ? { ...measuredFuel, perLap: Math.max(measuredFuel.perLap ?? 0, learned),
      source: measuredFuel.source === "none" ? "prior" as const : measuredFuel.source }
    : measuredFuel;
  const fuel: Advice["fuel"] = {
    ...adjusted, reserveLaps: reserve, tankLitres: snapshot.fuelLitres,
    modelVersion: adjusted.perLap !== measuredFuel.perLap ? snapshot.learnedFuelVersion ?? undefined : undefined,
    basis: adjusted.perLap !== measuredFuel.perLap ? "learned" : measuredFuel.source === "prior"
      ? snapshot.fuelPriorSource ?? "prior" : measuredFuel.source,
  };
  const perLap = fuel.perLap;
  const voorraad = computeLapsOnFuel(snapshot.fuelLitres, perLap, reserve);

  // De stintlengte deelt dezelfde deling als de stopprojectie. Voor de planning
  // mag de fysieke tank als bovengrens gelden; voor een tankopdracht geldt dat
  // niet en is alleen het toegestane maximum genoeg.
  const stintCapaciteit = stintCapacityLaps(
    snapshot.sessionFuelLimitLitres ?? snapshot.tankCapacityLitres,
    perLap,
  );

  /**
   * Eén horizon voor alles wat van de finish afhangt. Band, pitwindow,
   * brandstof tot de finish, reserve en het aantal stops lezen hier hetzelfde
   * getal; niemand rekent de finish opnieuw uit. Het verbruik en de tank zijn
   * alleen invoer voor de afgeleide liters, nooit voor de afstand zelf: een
   * persoonlijk leermodel mag de finish niet verplaatsen.
   */
  const finish = resolveFinishHorizon({
    ...finishHorizonInput(snapshot),
    fuelPerLap: perLap,
    fuelLitres: snapshot.fuelLitres,
    reserveLaps: reserve,
    lapsOnFuel: voorraad,
    stintCapacityLaps: stintCapaciteit,
  });
  const resterend = finish.laps;

  const tyreSamples = snapshot.tyreSamples ?? [];

  /**
   * Het bandenbeeld: de servermeting als die er is, anders de live reeks met
   * dezelfde vorm en een voorzichtiger graad. Nooit een getal zonder graad.
   */
  const estimate = snapshot.tyreEstimate ?? clientTyreEstimate(tyreSamples);
  const tyreEstimate: TyreEstimate = estimate.experimenteel
    ? { ...estimate, lapsToThreshold: null, lapsRange: null, limitPct: null, ratePerLap: null }
    : estimate;

  /**
   * De reparatiestrook. Alleen bij verse telemetrie: een reparatieverplichting
   * uit een meting van een halve minuut oud is geschiedenis, geen mededeling.
   */
  const inBox =
    snapshot.sampleAgeSeconds > MAX_SAMPLE_AGE_SECONDS
      ? null
      : pitBoxRepair({
          onPitRoad: snapshot.onPitRoad ?? null,
          requiredRepairSeconds: snapshot.requiredRepairSeconds ?? null,
          optionalRepairSeconds: snapshot.optionalRepairSeconds ?? null,
        });

  /**
   * De bandengrens in rondes. Alleen graad A en B mogen een getal leveren; C en
   * D leveren een bereik of een oorzaak, en dan is de tank de enige grens.
   */
  const tyreLapsRaw =
    tyreEstimate.grade === "A" || tyreEstimate.grade === "B" ? tyreEstimate.lapsToThreshold : null;
  const tyreLaps = tyreLapsRaw == null ? null : Math.max(0, Math.floor(tyreLapsRaw));

  const brandstofTotFinish = estimateFuelToFinish({
    lapsRemaining: finish.laps,
    remainingSeconds: null,
    averageLapSeconds: referenceLapSeconds(snapshot),
    fuelPerLap: perLap,
    fuelLitres: snapshot.fuelLitres,
    tankCapacityLitres: snapshot.sessionFuelLimitLitres ?? snapshot.tankCapacityLitres,
    finished: finish.finished,
    phase: finish.phase,
    lapsRange: finish.range,
    reserveLaps: reserve,
    noDistance: finish.reasonCode === "no_distance",
    noReferenceLap: finish.reasonCode === "no_reference_lap",
    upperBound: finish.reasonCode === "no_leader",
  });

  /** Geen bandenadvies, met de reden die de band letterlijk toont. */
  const geenBandAdvies = (reasonCode: string, reason: string): TyreAdvice => ({
    action: "NO_ADVICE",
    wearPerLap: null,
    lapsRemaining: null,
    weakestCorner: null,
    mustSurviveLaps: null,
    horizon: "planned_stop",
    reliable: false,
    samples: tyreSamples.length,
    reasonCode,
    reason,
  });

  const leeg = (
    reasonCode: string,
    reason: string,
    confidence: Confidence = "none",
    tyres: TyreAdvice = geenBandAdvies(
      "no_baseline",
      "Geen bandenadvies: zonder brandstof- en afstandsbeeld is niet te bepalen hoever de banden moeten komen.",
    ),
  ): Advice => ({
    decision: "NO_ADVICE",
    lapsUntilPit: null,
    fuelToAddLitres: null,
    confidence,
    reasonCode,
    reason,
    window: null,
    fuel,
    pitLoss: null,
    lapsOnFuel: voorraad,
    lapsToFinish: resterend,
    lapsCompleted: snapshot.lapsCompleted,
    fuelToFinish: brandstofTotFinish,
    finish,
    tyres,
    binding: null,
    tyreFuel: null,
    tyreEstimate,
    inBox,
    stopProjection: null,
  });

  if (snapshot.sampleAgeSeconds > MAX_SAMPLE_AGE_SECONDS) {
    return leeg(
      "stale_telemetry",
      `Telemetrie is ${Math.round(snapshot.sampleAgeSeconds)} s oud; geen advies op verouderde cijfers.`,
      "none",
      geenBandAdvies(
        "stale_telemetry",
        `Geen bandenadvies: de bandenmeting is ${Math.round(snapshot.sampleAgeSeconds)} s oud.`,
      ),
    );
  }

  if (["not_in_world", "warmup", "parade_laps"].includes(snapshot.sessionState ?? "")) {
    return { ...leeg("pre_race", "Nog geen actieve race."), finish: null, lapsToFinish: null,
      fuelToFinish: null, tyres: null };
  }
  // Session end is authoritative even when the last fuel frame is incomplete.
  if (finish.finished) {
    return leeg(
      "race_finished",
      finish.reason,
      "none",
      geenBandAdvies("race_finished", "De race is gefinisht; er is geen bandenadvies meer nodig."),
    );
  }

  if (finish.reasonCode === "finish_pending") {
    return { ...leeg("finish_pending", finish.reason), tyres: null };
  }

  // Pit road covers entry, service and exit. It is not proof of a completed
  // fill. Keep the tank and repair strip, not a second call during service.
  if (snapshot.onPitRoad === true) {
    return { ...leeg("pit_lane", "In de pitstraat. Nieuw advies na het uitrijden."), tyres: null };
  }

  if (snapshot.fuelLitres == null) {
    return leeg("no_fuel_reading", "De auto meldt geen brandstofniveau.");
  }

  if (perLap == null || perLap <= 0) {
    return leeg("no_consumption", "Nog geen betrouwbaar verbruik per ronde gemeten.");
  }

  const window = computePitWindow({
    lapsToFinish: resterend,
    lapsOnFuel: voorraad,
    stintCapacityLaps: stintCapaciteit,
    lapsCompleted: snapshot.lapsCompleted,
  });

  if (voorraad == null) {
    return leeg("no_range", "Brandstofvoorraad in rondes is niet te bepalen.");
  }

  // De tankgrens: één ronde marge op wat de tank meegaat, en nooit negatief.
  const tankLaps = Math.max(0, voorraad - 1);
  const binding = bindingConstraint({ tyreLaps, fuelLaps: tankLaps });

  /**
   * De stopprojectie voor de stop die dit advies noemt, plus de simulatie van
   * alle resterende stints.
   *
   * De afstand tot de box, het toegestane maximum en de instelstap moeten
   * bewezen zijn. Ontbreekt er één, dan blijft het pitmoment staan en vervalt
   * alleen het volume — nooit een getal dat bij aankomst niet meer klopt.
   * `latestStopLaps` is het moment dat de motor zelf als laatste haalbare stop
   * noemt; een opgegeven box die daar voorbij ligt, is een
   * gewijzigde of gemiste stop en wordt geweigerd.
   */
  // The committed stop can be partway through a lap, but a distance from
  // an earlier stop must not be used for a later decision.
  const distance = snapshot.pitPassage
    ? boxDistance(snapshot.pitPassage, binding.laps) : snapshot.lapsToPitBox;
  const lapsToBox = distance != null && binding.laps != null && distance <= binding.laps - 1
    ? null : distance ?? null;
  const lapsBoxToTarget =
    resterend != null && lapsToBox != null ? Math.max(0, resterend - lapsToBox) : null;
  const stopProjection = projectStop({
    fuelLitres: snapshot.fuelLitres,
    fuelPerLap: perLap,
    lapsToBox,
    lapsBoxToTarget,
    allowedMaxLitres: snapshot.sessionFuelLimitLitres ?? null,
    reserveLaps: reserve,
    fillStepLitres: snapshot.fuelFillStepLitres ?? null,
    lapsToFinish: resterend,
    remainingFillStops:
      window?.stopsRequired != null ? Math.max(1, window.stopsRequired) : null,
    // onPitRoad covers the whole lane. No independent stall confirmation yet.
    inBox: false,
    latestStopLaps: binding.laps,
  });

  // Alleen een bewezen servicevrije basis mag hier binnen. De servermediaan
  // (`snapshot.pitLaneSeconds`) is bruto: daar zit service al in. Hem hier
  // optellen bij de langzaamste service zou de service dubbel tellen en een
  // te hoog "verlies" geven. Zonder servicevrije basis blijft het model
  // expliciet onbekend; de bruto meting staat apart als benchmark.
  //
  // Zonder bewezen tankvolume is ook de brandstofdienst onbekend. Een totaal
  // dat alleen de bandentijd meeneemt, zou de stop te kort voorstellen; dan
  // liever geen verlies dan een ondergrens die als meting leest.
  const pitLoss =
    stopProjection.fuelToAddLitres == null
      ? null
      : computePitLoss({
          pitLaneSeconds: snapshot.serviceFreePitLaneSeconds ?? null,
          fuelLitres: stopProjection.fuelToAddLitres,
          secondsPerLitre: snapshot.secondsPerLitre,
          tyreSeconds: snapshot.tyreSeconds,
        });

  // Een serverzijdig gemeten prior is bruikbaar, maar niet "hoog": het is geen
  // eigen meting van deze stint.
  const ruwe = confidenceFor(snapshot, fuel.samples, fuel.sigma, perLap);
  const confidence = ruwe === "none" && fuel.source === "prior" ? "low" : ruwe;

  const basis = {
    window,
    fuel,
    pitLoss,
    lapsOnFuel: voorraad,
    lapsToFinish: resterend,
    lapsCompleted: snapshot.lapsCompleted,
    confidence,
    fuelToAddLitres: stopProjection.fuelToAddLitres,
    fuelToFinish: brandstofTotFinish,
    finish,
    inBox,
    stopProjection,
  } as const;

  // Het bereik op de tank: dezelfde σ die de zekerheid bepaalt, in rondes.
  const fuelRange =
    snapshot.fuelLitres != null && fuel.sigma != null && fuel.sigma > 0 && perLap - fuel.sigma > 0
      ? {
          low: Math.max(0, Math.floor(snapshot.fuelLitres / (perLap + fuel.sigma) - reserve)),
          high: Math.max(0, Math.floor(snapshot.fuelLitres / (perLap - fuel.sigma) - reserve)),
        }
      : null;
  const fuelRangeNet =
    fuelRange && fuelRange.high < fuelRange.low
      ? { low: fuelRange.high, high: fuelRange.low }
      : fuelRange;

  const tyreFuel: TyreFuelComparison = {
    tyres: { laps: tyreLaps, range: tyreEstimate.lapsRange, limitPct: tyreEstimate.limitPct },
    fuel: { laps: tankLaps, range: fuelRangeNet, limitPct: 0 },
  };

  // Haalt de tank de finish? Dat is de vraag die het bandenadvies zijn horizon
  // geeft: haalt de tank het, dan moeten de banden dat ook.
  const haaltFinishOpTank = resterend != null && voorraad >= resterend;
  const tyres = adviseTyreChange({
    samples: tyreSamples,
    horizon: haaltFinishOpTank ? "finish" : "planned_stop",
    mustSurviveLaps: haaltFinishOpTank ? resterend : tankLaps,
  });

  const blijftBuiten =
    haaltFinishOpTank && (tyreLaps == null || tyreLaps >= resterend);

  // Ook bij klok nul is de laatste passage geen bevestiging van het tempo.
  if (blijftBuiten && snapshot.paceConfirmed !== true &&
      (finish.basis === "clock" || finish.basis === "both")) {
    return leeg("unconfirmed_pace", "Geen bevestigde referentieronde om de finish op deze tank te garanderen.");
  }
  if (blijftBuiten) {
    return {
      ...basis,
      tyres,
      binding: null,
      tyreFuel,
      tyreEstimate,
      decision: "STAY_OUT",
      lapsUntilPit: null,
      fuelToAddLitres: 0,
      stopProjection: null,
      reasonCode: "fuel_to_finish",
      reason: `Deze tank haalt de finish (${resterend} ${resterend === 1 ? "ronde" : "rondes"} te gaan, ${voorraad} in de tank).`,
    };
  }

  const laps = binding.laps;

  if (laps == null) {
    return leeg("no_range", "Brandstofvoorraad in rondes is niet te bepalen.");
  }

  // De bindende grens is bereikt: nu naar binnen. Welke grens dat is, bepaalt de
  // reden — de tank is pas "kritiek" als de tank het is.
  if (laps <= 0) {
    return {
      ...basis,
      tyres,
      binding: binding.binding,
      tyreFuel,
      tyreEstimate,
      decision: "PIT_THIS_LAP",
      lapsUntilPit: 0,
      reasonCode: binding.binding === "tyres" ? "tyre_life" : "fuel_critical",
      reason:
        binding.binding === "tyres"
          ? bandenZin(tyres, tyreEstimate, 0, binding.binding)
          : `Nog ${voorraad} ronde brandstof; wachten kan niet.`,
    };
  }

  // De band is de grens (of allebei): de stop schuift naar voren.
  if (binding.binding === "tyres" || binding.binding === "both") {
    return {
      ...basis,
      tyres,
      binding: binding.binding,
      tyreFuel,
      tyreEstimate,
      decision: "PIT_IN_LAPS",
      lapsUntilPit: laps,
      reasonCode: "tyre_life",
      reason: bandenZin(tyres, tyreEstimate, laps, binding.binding),
    };
  }

  if (window?.saveRequired) {
    return {
      ...basis,
      tyres,
      binding: binding.binding,
      tyreFuel,
      tyreEstimate,
      decision: "PIT_IN_LAPS",
      lapsUntilPit: laps,
      reasonCode: "fuel_save_required",
      reason: `Om met ${window.stopsRequired} stops te finish te halen moet je ${window.lapsToSave} ${window.lapsToSave === 1 ? "ronde" : "rondes"} sparen, of een extra stop accepteren.`,
    };
  }

  return {
    ...basis,
    tyres,
    binding: binding.binding,
    tyreFuel,
    tyreEstimate,
    decision: "PIT_IN_LAPS",
    lapsUntilPit: laps,
    reasonCode: window ? "in_window" : "fuel_based",
    reason: `Over ${laps} ${laps === 1 ? "ronde" : "rondes"} naar binnen voor brandstof.`,
  };
}

/**
 * De zin bij een bandengrens.
 *
 * Als het bandenadvies zelf al een zin heeft, is dat de zin — één formulering per
 * oorzaak. Anders zegt de motor het hier, met de graad erbij, zodat een A-getal
 * en een B-getal niet als hetzelfde klinken.
 */
function bandenZin(
  tyres: TyreAdvice,
  estimate: TyreEstimate,
  laps: number,
  binding: BindingConstraint,
): string {
  if (binding === "both") {
    return `Banden en tank zijn allebei op hun grens; wissel bij de stop van r${laps}.`;
  }
  if (tyres.action === "CHANGE_BEFORE_PLANNED_STOP") return tyres.reason;

  const grens = estimate.limitPct === 0 ? "kaal" : `${estimate.limitPct ?? 40}%`;
  const schatting = estimate.grade === "A" ? "" : " (geschat)";
  return `Banden zijn over ${laps} ${laps === 1 ? "ronde" : "rondes"} op de grens van ${grens}${schatting}; de band bepaalt de stop.`;
}