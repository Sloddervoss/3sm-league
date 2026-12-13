import { ceilToStep, floorToStep, litresAtArrival, roomToLimit } from "./fuelModel";
import type { StopProjection, StopProjectionReason } from "./types";

/**
 * Stopprojectie: wat er bij de genoemde stop werkelijk bij moet.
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
  /** Afstand tot de finish vanaf nu, alleen voor het totaaltekort. */
  lapsToFinish?: number | null;
  /** Aantal resterende tankbeurten vanaf nu (incl. deze), voor het totaaltekort. */
  remainingFillStops?: number | null;
}

const DEFAULT_RESERVE_LAPS = 0.5;
const EPSILON = 1e-6;

const isGetal = (waarde: unknown): waarde is number =>
  typeof waarde === "number" && Number.isFinite(waarde);

/** Nederlandse weergave met hoogstens één decimaal; geen schijnprecisie. */
export function formatLitres(waarde: number): string {
  const afgerond = Math.round(waarde * 10) / 10;
  return Number.isInteger(afgerond)
    ? `${afgerond}`
    : afgerond.toFixed(1).replace(".", ",");
}

const rond = (waarde: number): number => Math.round(waarde * 1e6) / 1e6;

/**
 * Het minimale tekort tot de finish als elke resterende stop tot het maximum
 * vult. Dat is een ondergrens: nul betekent "geen bewezen tekort", niet
 * "finish gegarandeerd".
 */
function totalShortfall(
  input: StopProjectionInput,
  reserveLaps: number,
  fuelLitres: number,
  fuelPerLap: number,
  allowedMaxLitres: number,
): number | null {
  const { lapsToFinish, remainingFillStops } = input;
  if (!isGetal(lapsToFinish) || lapsToFinish < 0) return null;
  if (
    !isGetal(remainingFillStops) ||
    remainingFillStops < 0 ||
    !Number.isInteger(remainingFillStops)
  ) {
    return null;
  }
  const nodig = (lapsToFinish + reserveLaps) * fuelPerLap;
  const beschikbaar = fuelLitres + remainingFillStops * allowedMaxLitres;
  return rond(Math.max(0, nodig - beschikbaar));
}

export function projectStop(input: StopProjectionInput): StopProjection {
  const reserveLaps =
    isGetal(input.reserveLaps) && input.reserveLaps >= 0
      ? input.reserveLaps
      : DEFAULT_RESERVE_LAPS;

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

  if (!isGetal(input.lapsToBox) || input.lapsToBox < 0) {
    return leeg(
      "unknown_distance",
      "Tankvolume onbekend: de afstand tot de pitbox is niet bewezen.",
      { roomNowLitres },
    );
  }

  const lapsToBox = input.lapsToBox;
  const arrivalLitres = litresAtArrival(fuelLitres, fuelPerLap, lapsToBox)!;
  const boxReachable = arrivalLitres >= 0;

  // Eerst de vraag of de box überhaupt haalbaar is. Een negatieve aankomst is
  // een acuut tekort, geen tankopdracht.
  if (!boxReachable) {
    return leeg(
      "box_unreachable",
      `De box is niet haalbaar: ${formatLitres(Math.abs(arrivalLitres))} L tekort vóór aankomst.`,
      { lapsToBox, arrivalLitres, roomNowLitres, boxReachable: false },
    );
  }

  if (!isGetal(input.lapsBoxToTarget) || input.lapsBoxToTarget < 0) {
    return leeg(
      "unknown_target",
      "Tankvolume onbekend: de afstand na de stop is niet bewezen.",
      { lapsToBox, arrivalLitres, roomNowLitres, boxReachable: true },
    );
  }

  const neededFromBoxLitres = rond((input.lapsBoxToTarget + reserveLaps) * fuelPerLap);
  const neededLitres = rond(Math.max(0, neededFromBoxLitres - arrivalLitres));
  const totalShortfallLitres =
    isGetal(input.allowedMaxLitres) && input.allowedMaxLitres > 0
      ? totalShortfall(input, reserveLaps, fuelLitres, fuelPerLap, input.allowedMaxLitres)
      : null;

  const basis = {
    lapsToBox,
    lapsBoxToTarget: input.lapsBoxToTarget,
    arrivalLitres,
    roomNowLitres,
    neededFromBoxLitres,
    neededLitres,
    boxReachable: true as const,
    totalShortfallLitres,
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
      `Bij aankomst ${formatLitres(arrivalLitres)} L; geen bijtanken nodig tot het doel.`,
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
  // zichtbaar, de opdracht niet.
  const step = input.fillStepLitres;
  if (!isGetal(step) || step <= 0) {
    return leeg(
      "unknown_fill_step",
      "Tankvolume onbekend: de instelstap van de tank is niet bewezen.",
      { ...basis, roomAtArrivalLitres },
    );
  }

  const exactAdd = Math.min(roomAtArrivalLitres, neededLitres);
  const naarBoven = ceilToStep(exactAdd, step) ?? exactAdd;
  const ruimteOpStap = floorToStep(roomAtArrivalLitres, step) ?? roomAtArrivalLitres;
  const fuelToAddLitres = rond(Math.max(0, Math.min(naarBoven, ruimteOpStap)));
  const targetAfterServiceLitres = rond(arrivalLitres + fuelToAddLitres);
  const uncoveredLitres = rond(Math.max(0, neededLitres - fuelToAddLitres));
  const roundedToStep = Math.abs(fuelToAddLitres - exactAdd) > EPSILON;

  const reason = [
    `Verwacht ${formatLitres(arrivalLitres)} L bij aankomst; ` +
      `${formatLitres(fuelToAddLitres)} L bijtanken tot ${formatLitres(targetAfterServiceLitres)} L.`,
    roundedToStep ? `Afgerond op ${formatLitres(step)} L.` : "",
    uncoveredLitres > EPSILON
      ? `Deze stop dekt ${formatLitres(uncoveredLitres)} L van het tekort niet.`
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
