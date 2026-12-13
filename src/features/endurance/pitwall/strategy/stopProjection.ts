import { ceilToStep, floorToStep, litresAtArrival, roomToLimit } from "./fuelModel";
import type {
  RaceProjection,
  StintProjection,
  StopProjection,
  StopProjectionReason,
} from "./types";

/**
 * Stopprojectie: wat er bij de genoemde stop werkelijk bij moet, en of de rest
 * van de race met het geplande aantal stops haalbaar is.
 *
 * De oude rekenregel gebruikte de ruimte op dit moment. Dat is het verkeerde
 * moment: tussen nu en de box wordt er nog brandstof verbruikt. Deze module
 * rekent daarom eerst naar de aankomst en pas daarna naar de opdracht:
 *
 *   bijAankomst = huidig − verbruikTotPitbox
 *   ruimte      = toegestaanMaximum − bijAankomst
 *   nodig       = max(0, behoefteVanBoxTotDoelInclReserve − bijAankomst)
 *   toevoegen   = min(ruimte, nodig)
 *
 * Daarna simuleert `simulateRace` alle resterende stints, met de laatste korte
 * stint apart. Volle stints worden tot het toegestane maximum gevuld; de
 * reserve zit één keer in de behoefte tot de finish en wordt niet per stint
 * opnieuw van de tankinhoud afgetrokken.
 *
 * Elke onbekende invoer levert een expliciete weigering op, geen getal. Een
 * verkeerd tankvolume kost de race; "—" kost niets. Het pitmoment zelf staat
 * buiten deze module: dat blijft staan als alleen de liters ontbreken.
 *
 * Het volume is een **toevoeging**, geen doelstand. Het V3-contract bevat geen
 * veld dat zegt of het spel om een toevoeging of om een eindniveau vraagt; de
 * UI noemt het daarom "bijtanken" en toont de doelstand ("doel na service")
 * apart. Nooit "tank tot X" als dat niet bewezen is.
 */

export interface StopProjectionInput {
  /** Huidige inhoud van de tank in liters. */
  fuelLitres: number | null;
  /** Gemeten verbruik per ronde in liters. */
  fuelPerLap: number | null;
  /**
   * Bewezen afstand tot de pitbox in rondes, inclusief het nog te rijden deel
   * van de huidige ronde. Null betekent: afstand onbekend, dus geen volume.
   */
  lapsToBox: number | null;
  /** Afstand van de box tot het volgende doel (finish of volgende stop). */
  lapsBoxToTarget: number | null;
  /**
   * Toegestaan maximum per tankbeurt in liters. Dit is de sessielimiet, niet
   * automatisch de fysieke tankinhoud; ontbreekt hij, dan geen opdracht.
   */
  allowedMaxLitres: number | null;
  /** Reserve in rondes; één keer meegerekend in de behoefte vanaf de box. */
  reserveLaps?: number;
  /** Bewezen instelstap van de tank in liters; null als die niet bewezen is. */
  fillStepLitres?: number | null;
  /** Afstand tot de finish vanaf nu, alleen voor de meerstops-simulatie. */
  lapsToFinish?: number | null;
  /** Aantal resterende tankbeurten vanaf nu (incl. deze), voor de simulatie. */
  remainingFillStops?: number | null;
  /** Staat de auto al in de pitbox? Nul aankomst is alleen dan veilig. */
  inBox?: boolean;
  /**
   * Laatste haalbare pitmoment in rondes vanaf nu, zoals de motor het noemt.
   * Ligt de opgegeven box later, dan is de stop gewijzigd of gemist.
   */
  latestStopLaps?: number | null;
}

const DEFAULT_RESERVE_LAPS = 0.5;
const EPSILON = 1e-6;
/** Bovengrens tegen een oneindige lus bij onmogelijke invoer. */
const MAX_STINTS = 64;

const isGetal = (waarde: unknown): waarde is number =>
  typeof waarde === "number" && Number.isFinite(waarde);

/**
 * Aantal decimalen dat de bewezen instelstap rechtvaardigt.
 *
 * Bij een stap kleiner dan 0,1 L is één decimaal te grof: 10,53 L zou dan als
 * 10,5 L of 10,6 L lezen terwijl de tank die waarde niet kan instellen. Dan
 * tonen we twee (of drie) decimalen in plaats van een misleidend rond getal.
 */
export function decimalsForStep(step: number | null | undefined): number {
  if (!isGetal(step) || step <= 0) return 1;
  const tekst = step.toString();
  if (tekst.includes("e-")) return 3;
  const decimalen = tekst.includes(".") ? tekst.split(".")[1].length : 0;
  return Math.max(1, Math.min(3, decimalen));
}

/** Nederlandse weergave met de precisie die de instelstap toelaat. */
export function formatLitres(waarde: number, step?: number | null): string {
  const decimalen = decimalsForStep(step);
  const factor = 10 ** decimalen;
  const afgerond = Math.round(waarde * factor) / factor;
  return afgerond
    .toFixed(decimalen)
    .replace(/0+$/, "")
    .replace(/\.$/, "")
    .replace(".", ",");
}

const rond = (waarde: number): number => Math.round(waarde * 1e6) / 1e6;

interface RaceInput {
  fuelLitres: number;
  fuelPerLap: number;
  lapsToBox: number;
  lapsToFinish: number;
  allowedMaxLitres: number;
  reserveLaps: number;
  fillStepLitres: number | null;
  plannedStops: number;
  inBox: boolean;
}

/**
 * Simuleer alle resterende stints.
 *
 * De eerste stint loopt tot de opgegeven box. Daarna wordt bij elke stop ofwel
 * tot het toegestane maximum gevuld (als er nog een volle stint nodig is),
 * ofwel alleen tot de finish (de laatste korte stint). Het aantal stops is het
 * bewezen plan (`plannedStops`); er worden geen extra stops verzonnen om de
 * finish alsnog haalbaar te noemen.
 */
function simulateRace(input: RaceInput): RaceProjection {
  const stints: StintProjection[] = [];
  const step = input.fillStepLitres;
  let fuel = input.fuelLitres;
  let positie = 0;
  let stopsUsed = 0;
  let stopsLeft = input.plannedStops;
  let nextStop = input.lapsToBox;
  let totalShortfall = 0;
  let beurten = 0;

  const finish = input.lapsToFinish;
  const perLap = input.fuelPerLap;
  const reserve = input.reserveLaps;

  // De finish is al bereikt: geen stint meer, en dus ook geen reserve-aftrek.
  if (finish <= EPSILON) {
    const bewezen = step != null;
    return {
      stints,
      plannedStops: input.plannedStops,
      stopsUsed: 0,
      finishFeasible: bewezen ? true : null,
      totalShortfallLitres: bewezen ? 0 : null,
      reasonCode: bewezen ? "ok" : "unknown",
      reason: bewezen
        ? "Finish al bereikt; geen resterende stint."
        : "Finish niet als haalbaar bewezen: de instelstap van de tank ontbreekt.",
    };
  }

  while (positie < finish - EPSILON && beurten++ < MAX_STINTS) {
    if (nextStop > finish + EPSILON) {
      return {
        stints,
        plannedStops: input.plannedStops,
        stopsUsed,
        finishFeasible: false,
        totalShortfallLitres: null,
        reasonCode: "contradictory_distance",
        reason: "De pitbox ligt voorbij de finish.",
      };
    }

    const eind = Math.min(nextStop, finish);
    const leg = eind - positie;
    if (leg < -EPSILON) {
      return {
        stints,
        plannedStops: input.plannedStops,
        stopsUsed,
        finishFeasible: false,
        totalShortfallLitres: null,
        reasonCode: "contradictory_distance",
        reason: "De pitbox ligt achter de huidige positie.",
      };
    }

    const finalLeg = eind >= finish - EPSILON;
    const arrival = fuel - leg * perLap;
    const stint: StintProjection = {
      index: stints.length + 1,
      laps: rond(leg),
      startLitres: rond(fuel),
      arrivalLitres: rond(arrival),
      fuelToAddLitres: finalLeg ? 0 : null,
      targetAfterServiceLitres: null,
      shortfallLitres: 0,
      toFinish: finalLeg,
    };

    // Voor een box geldt: aankomen met nul is alleen veilig als de auto er al
    // staat. Voor de finish mag de tank precies leeg zijn; daar rijd je over de
    // streep en is er geen volgende stint meer.
    const margeOk = finalLeg
      ? arrival >= -EPSILON
      : arrival > EPSILON || (leg <= EPSILON && input.inBox);

    if (!margeOk) {
      const tekort = Math.max(0, -arrival);
      stint.shortfallLitres = rond(tekort);
      totalShortfall += tekort;
      stints.push(stint);
      return {
        stints,
        plannedStops: input.plannedStops,
        stopsUsed,
        finishFeasible: false,
        totalShortfallLitres: rond(totalShortfall),
        reasonCode: "physical_shortfall",
        reason:
          arrival < -EPSILON
            ? `De stint eindigt ${formatLitres(tekort)} L onder nul vóór de box.`
            : "Geen marge bij aankomst in de box; de tank is leeg.",
      };
    }

    if (finalLeg) {
      stints.push(stint);
      const bewezen = step != null;
      return {
        stints,
        plannedStops: input.plannedStops,
        stopsUsed,
        finishFeasible: bewezen ? true : null,
        totalShortfallLitres: bewezen ? 0 : null,
        reasonCode: bewezen ? "ok" : "unknown",
        reason: bewezen
          ? `Finish bereikt in ${stints.length} stint(s) met ${stopsUsed} stop(s).`
          : "Finish niet als haalbaar bewezen: de instelstap van de tank ontbreekt.",
      };
    }

    // We staan bij een box. Deze stop telt mee voor het plan.
    stopsUsed += 1;
    stopsLeft -= 1;

    const ruimte = Math.max(0, input.allowedMaxLitres - arrival);
    const remaining = finish - eind;
    // Een volle stint is de volledige toegestane tank, niet de tank min de
    // reserve: de reserve is één buffer voor de finish, geen tweede aftrek per
    // stint. De laatste korte stint krijgt hem wel mee.
    const volleStint = Math.floor(input.allowedMaxLitres / perLap + EPSILON);

    let laatsteStint = false;
    let volgendeLeg: number;
    let doelNiveau: number;

    if (stopsLeft <= 0 || remaining <= volleStint + EPSILON) {
      // Laatste geplande stop, of de finish past binnen één volle stint:
      // alleen vullen tot de finish plus één reserve. Sta je al op de finish,
      // dan is er niets meer nodig en telt de reserve niet.
      laatsteStint = true;
      volgendeLeg = remaining;
      doelNiveau = remaining <= EPSILON ? arrival : (remaining + reserve) * perLap;
    } else {
      // Er is nog een volle stint nodig: tot het toegestane maximum vullen.
      volgendeLeg = Math.min(remaining, volleStint);
      doelNiveau = input.allowedMaxLitres;
    }

    if (volgendeLeg <= EPSILON && remaining > EPSILON) {
      const tekort = Math.max(0, (remaining + reserve) * perLap - (arrival + ruimte));
      stint.shortfallLitres = rond(tekort);
      totalShortfall += tekort;
      stints.push(stint);
      return {
        stints,
        plannedStops: input.plannedStops,
        stopsUsed,
        finishFeasible: false,
        totalShortfallLitres: rond(totalShortfall),
        reasonCode: "physical_shortfall",
        reason: `De tank kan geen volgende stint starten; ${formatLitres(tekort, step)} L tekort.`,
      };
    }

    const nodig = Math.max(0, doelNiveau - arrival);
    const ruimteBegrensd = Math.min(ruimte, nodig);
    let toevoegen: number;
    if (step != null) {
      const naarBoven = ceilToStep(ruimteBegrensd, step) ?? ruimteBegrensd;
      const ruimteOpStap = floorToStep(ruimte, step) ?? ruimte;
      toevoegen = rond(Math.max(0, Math.min(naarBoven, ruimteOpStap)));
    } else {
      // Zonder bewezen stap rekenen we de fysieke behoefte wel uit, maar de
      // opdracht blijft null; haalbaarheid wordt niet groen genoemd.
      toevoegen = rond(ruimteBegrensd);
    }

    const naService = arrival + toevoegen;
    stint.fuelToAddLitres = step != null ? rond(toevoegen) : null;
    stint.targetAfterServiceLitres = step != null ? rond(naService) : null;

    if (laatsteStint) {
      const eindNiveau = naService - remaining * perLap;
      if (eindNiveau < -EPSILON) {
        const tekort = -eindNiveau;
        stint.shortfallLitres = rond(tekort);
        totalShortfall += tekort;
        stints.push(stint);
        stints.push({
          index: stints.length + 1,
          laps: rond(remaining),
          startLitres: rond(naService),
          arrivalLitres: rond(eindNiveau),
          fuelToAddLitres: 0,
          targetAfterServiceLitres: null,
          shortfallLitres: rond(tekort),
          toFinish: true,
        });
        return {
          stints,
          plannedStops: input.plannedStops,
          stopsUsed,
          finishFeasible: false,
          totalShortfallLitres: rond(totalShortfall),
          reasonCode: "plan_shortfall",
          reason:
            `Met ${Math.max(input.plannedStops, stopsUsed)} stop(s) blijft er ` +
            `${formatLitres(tekort, step)} L tekort in de laatste stint; ` +
            "een extra stop kan nodig zijn.",
        };
      }

      stints.push(stint);
      stints.push({
        index: stints.length + 1,
        laps: rond(remaining),
        startLitres: rond(naService),
        arrivalLitres: rond(eindNiveau),
        fuelToAddLitres: 0,
        targetAfterServiceLitres: null,
        shortfallLitres: 0,
        toFinish: true,
      });
      const bewezen = step != null;
      return {
        stints,
        plannedStops: input.plannedStops,
        stopsUsed,
        finishFeasible: bewezen ? true : null,
        totalShortfallLitres: bewezen ? 0 : null,
        reasonCode: bewezen ? "ok" : "unknown",
        reason: bewezen
          ? `Finish bereikt in ${stints.length} stint(s) met ${stopsUsed} stop(s); laatste stint ${formatLitres(remaining)} rondes.`
          : "Finish niet als haalbaar bewezen: de instelstap van de tank ontbreekt.",
      };
    }

    const werkelijkeReikwijdte = Math.floor(naService / perLap - EPSILON);
    if (werkelijkeReikwijdte <= EPSILON) {
      const tekort = Math.max(0, (remaining + reserve) * perLap - naService);
      stint.shortfallLitres = rond(tekort);
      totalShortfall += tekort;
      stints.push(stint);
      return {
        stints,
        plannedStops: input.plannedStops,
        stopsUsed,
        finishFeasible: false,
        totalShortfallLitres: rond(totalShortfall),
        reasonCode: "physical_shortfall",
        reason: `Na de stop is er geen reserve meer om verder te rijden; ${formatLitres(tekort, step)} L tekort.`,
      };
    }

    const volgendeAfstand = Math.min(remaining, werkelijkeReikwijdte);
    stints.push(stint);
    positie = eind;
    fuel = naService;
    nextStop = positie + volgendeAfstand;
  }

  return {
    stints,
    plannedStops: input.plannedStops,
    stopsUsed,
    finishFeasible: false,
    totalShortfallLitres: null,
    reasonCode: "unknown",
    reason: "De stintsimulatie kon niet worden afgerond.",
  };
}

export function projectStop(input: StopProjectionInput): StopProjection {
  const reserveLaps =
    isGetal(input.reserveLaps) && input.reserveLaps >= 0
      ? input.reserveLaps
      : DEFAULT_RESERVE_LAPS;
  const fillStep =
    isGetal(input.fillStepLitres) && input.fillStepLitres > 0 ? input.fillStepLitres : null;

  const leeg = (
    reasonCode: StopProjectionReason,
    reason: string,
    extra: Partial<StopProjection> = {},
  ): StopProjection => ({
    lapsToBox: isGetal(input.lapsToBox) && input.lapsToBox >= 0 ? input.lapsToBox : null,
    lapsBoxToTarget:
      isGetal(input.lapsBoxToTarget) && input.lapsBoxToTarget >= 0
        ? input.lapsBoxToTarget
        : null,
    arrivalLitres: null,
    roomNowLitres: null,
    roomAtArrivalLitres: null,
    neededFromBoxLitres: null,
    neededLitres: null,
    fuelToAddLitres: null,
    targetAfterServiceLitres: null,
    uncoveredLitres: null,
    totalShortfallLitres: null,
    boxReachable: null,
    roundedToStep: false,
    fillStepLitres: fillStep,
    race: null,
    reasonCode,
    reason,
    ...extra,
  });

  if (!isGetal(input.fuelLitres) || input.fuelLitres < 0) {
    return leeg("unknown_fuel", "Tankvolume onbekend: de auto meldt geen brandstofniveau.");
  }
  if (!isGetal(input.fuelPerLap) || input.fuelPerLap <= 0) {
    return leeg(
      "unknown_consumption",
      "Tankvolume onbekend: er is geen betrouwbaar verbruik per ronde.",
    );
  }

  const fuelLitres = input.fuelLitres;
  const fuelPerLap = input.fuelPerLap;
  const roomNowLitres = roomToLimit(input.allowedMaxLitres, fuelLitres);

  if (!isGetal(input.lapsToBox)) {
    return leeg(
      "unknown_distance",
      "Tankvolume onbekend: de afstand tot de pitbox is niet bewezen.",
      { roomNowLitres },
    );
  }
  if (input.lapsToBox < 0) {
    return leeg(
      "contradictory_distance",
      "De boxafstand is negatief; de stop ligt achter de huidige positie.",
      { roomNowLitres },
    );
  }

  const lapsToBox = input.lapsToBox;
  const finishKnown = isGetal(input.lapsToFinish) && input.lapsToFinish >= 0;
  const finish = finishKnown ? input.lapsToFinish! : null;

  // Een box voorbij de finish, of een boxafstand die samen met het doel voorbij
  // de finish komt, is geen projectie maar een tegenspraak.
  if (finish != null && lapsToBox > finish + EPSILON) {
    return leeg(
      "contradictory_distance",
      "De pitbox ligt voorbij de finish; de stopafstand is tegenstrijdig.",
      { lapsToBox, roomNowLitres },
    );
  }
  if (
    finish != null &&
    isGetal(input.lapsBoxToTarget) &&
    input.lapsBoxToTarget >= 0 &&
    lapsToBox + input.lapsBoxToTarget > finish + EPSILON
  ) {
    return leeg(
      "contradictory_distance",
      "De box plus de afstand daarna ligt voorbij de finish; de stopafstand is tegenstrijdig.",
      { lapsToBox, roomNowLitres },
    );
  }
  if (
    isGetal(input.latestStopLaps) &&
    input.latestStopLaps >= 0 &&
    (input.latestStopLaps === 0 ? lapsToBox >= 1 : lapsToBox > input.latestStopLaps + EPSILON)
  ) {
    return leeg(
      "contradictory_distance",
      "De opgegeven stop ligt later dan het laatste haalbare pitmoment; de stop is gewijzigd of gemist.",
      { lapsToBox, roomNowLitres },
    );
  }
  const arrivalLitres = litresAtArrival(fuelLitres, fuelPerLap, lapsToBox)!;
  const inBox = input.inBox === true;
  // Nul bij aankomst is alleen veilig als de auto al in de box staat. Anders
  // is er geen marge en is de stop niet meer dan een gok.
  const boxReachable =
    arrivalLitres > EPSILON ||
    (Math.abs(arrivalLitres) <= EPSILON && lapsToBox <= EPSILON && inBox);

  if (!boxReachable) {
    const nulMarge = Math.abs(arrivalLitres) <= EPSILON;
    return leeg(
      nulMarge ? "no_arrival_margin" : "box_unreachable",
      nulMarge
        ? "Geen marge bij aankomst: de tank is leeg vóór de box."
        : `De box is niet haalbaar: ${formatLitres(Math.abs(arrivalLitres), fillStep)} L tekort vóór aankomst.`,
      { lapsToBox, arrivalLitres, roomNowLitres, boxReachable: false },
    );
  }

  if (!isGetal(input.lapsBoxToTarget)) {
    return leeg(
      "unknown_target",
      "Tankvolume onbekend: de afstand na de stop is niet bewezen.",
      { lapsToBox, arrivalLitres, roomNowLitres, boxReachable: true },
    );
  }
  if (input.lapsBoxToTarget < 0) {
    return leeg(
      "contradictory_distance",
      "De afstand na de stop is negatief; het doel ligt achter de box.",
      { lapsToBox, arrivalLitres, roomNowLitres, boxReachable: true },
    );
  }

  const neededFromBoxLitres =
    input.lapsBoxToTarget <= EPSILON
      ? 0
      : rond((input.lapsBoxToTarget + reserveLaps) * fuelPerLap);
  const neededLitres = rond(Math.max(0, neededFromBoxLitres - arrivalLitres));

  const magSimuleren =
    finish != null &&
    isGetal(input.remainingFillStops) &&
    Number.isInteger(input.remainingFillStops) &&
    input.remainingFillStops >= 0 &&
    isGetal(input.allowedMaxLitres) &&
    input.allowedMaxLitres > 0;

  const race = magSimuleren
    ? simulateRace({
        fuelLitres,
        fuelPerLap,
        lapsToBox,
        lapsToFinish: finish!,
        allowedMaxLitres: input.allowedMaxLitres!,
        reserveLaps,
        fillStepLitres: fillStep,
        plannedStops: input.remainingFillStops!,
        inBox,
      })
    : null;

  const totalShortfallLitres = race?.totalShortfallLitres ?? null;

  const basis = {
    lapsToBox,
    lapsBoxToTarget: input.lapsBoxToTarget,
    arrivalLitres,
    roomNowLitres,
    neededFromBoxLitres,
    neededLitres,
    boxReachable: true as const,
    totalShortfallLitres,
    fillStepLitres: fillStep,
    race,
  };

  // Zonder toegestaan maximum is er wel een behoefte, maar geen ruimte en dus
  // geen opdracht. De fysieke tankinhoud is hier bewust geen vervanger.
  if (!isGetal(input.allowedMaxLitres) || input.allowedMaxLitres <= 0) {
    return leeg(
      "unknown_limit",
      "Tankvolume onbekend: het toegestane maximum voor deze sessie ontbreekt.",
      basis,
    );
  }

  const allowedMaxLitres = input.allowedMaxLitres;
  const roomAtArrivalLitres = rond(Math.max(0, allowedMaxLitres - arrivalLitres));

  // Niets nodig: ook zonder bewezen instelstap is 0 L een zeker antwoord.
  if (neededLitres <= EPSILON) {
    return leeg(
      "ok",
      `Bij aankomst ${formatLitres(arrivalLitres, fillStep)} L; geen bijtanken nodig tot het doel.`,
      {
        ...basis,
        roomAtArrivalLitres,
        fuelToAddLitres: 0,
        targetAfterServiceLitres: arrivalLitres,
        uncoveredLitres: 0,
        roundedToStep: false,
      },
    );
  }

  // Zonder bewezen instelstap geen schijnzekere liters: de behoefte blijft
  // zichtbaar, de opdracht niet. De simulatie mag wel de fysieke grens laten
  // zien, maar noemt de finish niet haalbaar.
  if (fillStep == null) {
    return leeg(
      "unknown_fill_step",
      "Tankvolume onbekend: de instelstap van de tank is niet bewezen.",
      { ...basis, roomAtArrivalLitres },
    );
  }

  const exactAdd = Math.min(roomAtArrivalLitres, neededLitres);
  const naarBoven = ceilToStep(exactAdd, fillStep) ?? exactAdd;
  const ruimteOpStap = floorToStep(roomAtArrivalLitres, fillStep) ?? roomAtArrivalLitres;
  const fuelToAddLitres = rond(Math.max(0, Math.min(naarBoven, ruimteOpStap)));
  const targetAfterServiceLitres = rond(arrivalLitres + fuelToAddLitres);
  const uncoveredLitres = rond(Math.max(0, neededLitres - fuelToAddLitres));
  const roundedToStep = Math.abs(fuelToAddLitres - exactAdd) > EPSILON;

  const reason = [
    `Verwacht ${formatLitres(arrivalLitres, fillStep)} L bij aankomst; ` +
      `${formatLitres(fuelToAddLitres, fillStep)} L bijtanken tot ${formatLitres(targetAfterServiceLitres, fillStep)} L.`,
    roundedToStep ? `Afgerond op ${formatLitres(fillStep, fillStep)} L.` : "",
    uncoveredLitres > EPSILON
      ? `Deze stop dekt ${formatLitres(uncoveredLitres, fillStep)} L van het tekort niet.`
      : "",
  ]
    .filter(Boolean)
    .join(" ");

  return {
    ...basis,
    roomAtArrivalLitres,
    fuelToAddLitres,
    targetAfterServiceLitres,
    uncoveredLitres,
    roundedToStep,
    reasonCode: "ok",
    reason,
  };
}
