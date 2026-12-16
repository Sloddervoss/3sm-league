import type { FuelEstimate } from "./types";

/**
 * Brandstof per ronde.
 *
 * De connector stuurt ook een eigen schatting mee, maar die is niet te
 * controleren en slaat bij een pitstop of een gele vlag volledig op hol. Wij
 * meten daarom zelf: mediaan met een MAD-uitbijtertoets (robuust tegen één
 * verkeerde ronde) en daarna een pessimistische bovengrens.
 *
 * Pessimistisch is bewust: te weinig brandstof kost de race, te veel kost een
 * seconde of twee.
 */

const MAD_SCALE = 1.4826; // MAD -> standaardafwijking bij normaal verdeelde ruis
const MIN_OUTLIER_BAND = 0.05; // liter per ronde; anders keurt MAD rond nul alles goed
const MAX_UPLIFT = 0.25; // nooit meer dan 25% boven de mediaan
const MIN_SAMPLES_MEASURED = 3;

export function median(values: number[]): number | null {
  const bruikbaar = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (bruikbaar.length === 0) return null;
  const midden = Math.floor(bruikbaar.length / 2);
  return bruikbaar.length % 2 === 1
    ? bruikbaar[midden]
    : (bruikbaar[midden - 1] + bruikbaar[midden]) / 2;
}

/** Mediaan absolute afwijking, geschaald naar een standaardafwijking. */
export function madSigma(values: number[]): number | null {
  const med = median(values);
  if (med == null) return null;
  const afwijkingen = values.filter((v) => Number.isFinite(v)).map((v) => Math.abs(v - med));
  const mad = median(afwijkingen);
  return mad == null ? null : mad * MAD_SCALE;
}

export interface FuelOptions {
  /** Rondes onder deze drempel tellen niet mee: te kort voor een betrouwbare meting. */
  minPlausible?: number;
  /** Rondes boven deze drempel zijn een invoerfout of een reset. */
  maxPlausible?: number;
}

export function estimateFuelPerLap(
  samples: number[],
  prior: number | null = null,
  options: FuelOptions = {},
): FuelEstimate {
  const min = options.minPlausible ?? 0.2;
  const max = options.maxPlausible ?? 15;

  if (prior != null && (!Number.isFinite(prior) || prior < min || prior > max)) prior = null;
  const plausibel = samples.filter(
    (v) => Number.isFinite(v) && v >= min && v <= max,
  );

  if (plausibel.length === 0) {
    return {
      perLap: prior,
      sigma: null,
      samples: 0,
      rejected: samples.length,
      source: prior != null ? "prior" : "none",
    };
  }

  const med = median(plausibel)!;
  const sigmaRuw = madSigma(plausibel) ?? 0;
  const band = Math.max(3 * sigmaRuw, MIN_OUTLIER_BAND);
  const behouden = plausibel.filter((v) => Math.abs(v - med) <= band);

  // Als de toets alles weggooit, is de reeks zelf het probleem: dan liever de
  // mediaan van alles dan geen antwoord.
  const basis = behouden.length > 0 ? behouden : plausibel;
  const basisMediaan = median(basis)!;
  const basisSigma = madSigma(basis) ?? 0;

  if (basis.length < MIN_SAMPLES_MEASURED) {
    // Een paar losse rondes mogen een bruikbare bron niet verdringen.
    return {
      perLap: prior,
      sigma: null,
      samples: 0,
      rejected: samples.length,
      source: prior == null ? "none" : "prior",
    };
  }

  const uplift = basisSigma > 0
    ? Math.min((2 * basisSigma) / Math.sqrt(basis.length), basisMediaan * MAX_UPLIFT)
    : 0;

  return {
    perLap: basisMediaan + uplift,
    sigma: basisSigma,
    samples: basis.length,
    rejected: samples.length - basis.length,
    source: "measured",
  };
}

const scale = 1_000_000;

export function exactMicrolitres(litres: number): number | null {
  const units = Math.round(litres * scale);
  return Number.isSafeInteger(units) && units / scale === litres ? units : null;
}

/** Use integer microlitres only when both inputs round-trip exactly. Never
 * round a learned upper bound down or grant a tolerance on the reserve. */
export function fuelBalance(fuel: number, rate: number, laps: number) {
  const volume = exactMicrolitres(fuel);
  const burn = exactMicrolitres(rate);
  const required = burn == null ? null : burn * laps;
  if (volume != null && burn != null && required != null &&
      Number.isSafeInteger(laps * 2) && Number.isSafeInteger(required * 2)) {
    const left = volume - required;
    return { surplus: left / scale, wholeLaps: Math.max(0, Math.floor(left / burn)),
      toAdd: Math.max(0, Math.ceil(-left / (scale / 10)) / 10) };
  }
  const surplus = fuel - rate * laps;
  return { surplus, wholeLaps: Math.max(0, Math.floor(fuel / rate - laps)),
    toAdd: Math.max(0, Math.ceil(-surplus * 10) / 10) };
}

/** Hoeveel hele rondes de huidige tank nog meegaat, na aftrek van de reserve. */
export function lapsOnFuel(
  fuelLitres: number | null,
  perLap: number | null,
  reserveLaps = 0.5,
): number | null {
  if (fuelLitres == null || perLap == null || perLap <= 0) return null;
  return fuelBalance(fuelLitres, perLap, reserveLaps).wholeLaps;
}

/** Liters die nodig zijn om een aantal rondes te rijden. */
export function fuelForLaps(laps: number, perLap: number | null): number | null {
  if (perLap == null || perLap <= 0 || laps < 0) return null;
  return laps * perLap;
}

/** Marge waarmee zwevende-kommagetallen niet als "net niet" worden gelezen. */
const EPSILON = 1e-9;

/**
 * Brandstofniveau bij aankomst in de box.
 *
 * Het nog te rijden deel van de huidige ronde telt mee: "deze ronde" is niet
 * automatisch nul verbruik. De afstand moet bewezen zijn; zonder afstand is er
 * geen aankomstniveau en dus ook geen tankvolume.
 */
export function litresAtArrival(
  fuelLitres: number | null,
  fuelPerLap: number | null,
  lapsToBox: number | null,
): number | null {
  if (fuelLitres == null || !Number.isFinite(fuelLitres) || fuelLitres < 0) return null;
  if (fuelPerLap == null || !Number.isFinite(fuelPerLap) || fuelPerLap <= 0) return null;
  if (lapsToBox == null || !Number.isFinite(lapsToBox) || lapsToBox < 0) return null;
  return fuelLitres - fuelPerLap * lapsToBox;
}

/** Ruimte tot een toegestaan maximum; nooit negatief. Null zonder maximum. */
export function roomToLimit(
  allowedMaxLitres: number | null,
  fuelLitres: number | null,
): number | null {
  if (allowedMaxLitres == null || !Number.isFinite(allowedMaxLitres) || allowedMaxLitres <= 0) {
    return null;
  }
  if (fuelLitres == null || !Number.isFinite(fuelLitres) || fuelLitres < 0) return null;
  return Math.max(0, allowedMaxLitres - fuelLitres);
}

/** Rond een hoeveelheid naar boven af op een bewezen instelstap. */
export function ceilToStep(value: number, step: number | null | undefined): number | null {
  if (step == null || !Number.isFinite(step) || step <= 0) return null;
  if (!Number.isFinite(value)) return null;
  return Math.round(Math.ceil(value / step - EPSILON) * step * 1e6) / 1e6;
}

/** Rond een hoeveelheid naar beneden af op een bewezen instelstap. */
export function floorToStep(value: number, step: number | null | undefined): number | null {
  if (step == null || !Number.isFinite(step) || step <= 0) return null;
  if (!Number.isFinite(value)) return null;
  return Math.round(Math.floor(value / step + EPSILON) * step * 1e6) / 1e6;
}

/**
 * Liters die er op dit moment bij zouden moeten om de finish te halen.
 *
 * Let op: dit rekent met de ruimte van nu, niet met de aankomst bij een
 * toekomstige stop. Het is de oude momentopname en blijft alleen bestaan voor
 * bestaande aanroepers/tests. Het advies gebruikt `projectStop`, want tussen nu
 * en de box wordt er nog brandstof verbruikt.
 *
 * Geeft null als de finishafstand onbekend is: bij een tijdrace zonder duur is
 * er geen finish om naartoe te rekenen en dan is elk getal een verzinsel.
 */
export function fuelToAddForFinish(
  lapsToFinish: number | null,
  perLap: number | null,
  fuelLitres: number | null,
  tankCapacityLitres: number | null,
  reserveLaps = 0.5,
): number | null {
  if (lapsToFinish == null || perLap == null || fuelLitres == null) return null;
  const nodig = (lapsToFinish + reserveLaps) * perLap - fuelLitres;
  if (nodig <= 0) return 0;
  const ruimte = roomToLimit(tankCapacityLitres, fuelLitres);
  if (ruimte == null) return null;
  return Math.min(nodig, ruimte);
}