/**
 * Types voor de pitwall-rekenkern.
 *
 * De kern is puur: geen fetch, geen React, geen Supabase. Invoer is een
 * momentopname, uitvoer is een advies met een reason_code. Daardoor is elke
 * regel te testen en kan dezelfde motor later ook in een edge function draaien.
 */

import type { TyreAdvice, TyreSample } from "./tyreWear";
import type { LapRange, TyreEstimate } from "./tyreGrade";
import type { FinishHorizon, FinishPhase } from "./finish";

export type Confidence = "high" | "medium" | "low" | "none";

/** De gesloten set adviezen. Er komt niets bij zonder dit type aan te passen. */
export type Decision = "STAY_OUT" | "PIT_THIS_LAP" | "PIT_IN_LAPS" | "NO_ADVICE";

export type FuelBasis = "connector" | "team" | "prior" | "measured" | "learned" | "none";
export interface FuelEstimate {
  basis?: FuelBasis;
  modelVersion?: string;
  tankLitres?: number | null;
  reserveLaps?: number;
  /** Liter per ronde, pessimistisch (mediaan + 2σ/√n). */
  perLap: number | null;
  /** Onzekerheid op perLap, in liter per ronde. */
  sigma: number | null;
  /** Aantal gebruikte monsters na uitbijterverwijdering. */
  samples: number;
  /** Aantal verworpen monsters. */
  rejected: number;
  source: "measured" | "prior" | "none";
}

export interface PitServiceInput {
  /** Tijd van pit-entry tot pit-exit zonder tanken of banden, in seconden. */
  pitLaneSeconds: number | null;
  /** Liters die getankt moeten worden. */
  fuelLitres: number | null;
  /** Tanktijd per liter, in seconden per liter. */
  secondsPerLitre: number | null;
  /** Tijd voor vier banden, in seconden. */
  tyreSeconds: number | null;
  /** Tijd voor eventuele reparatie, in seconden. */
  repairSeconds?: number | null;
}

export interface PitLossBreakdown {
  total: number | null;
  pitLane: number | null;
  fuel: number | null;
  tyre: number | null;
  repair: number | null;
  /** Welke bewerking de stop bepaalde; de rest valt er in iRacing parallel onder. */
  boundedBy: "pitLane" | "fuel" | "tyre" | "repair" | null;
}

/** Eén gemeten pitstay: van de pit-in-vlag tot de eerstvolgende pit-uit-vlag. */
export interface MeasuredPitStop {
  /** Moment van pit-in (in_pit_lane false -> true). */
  entryAt: string;
  /** Moment van pit-uit; null zolang de auto bij het einde van de data nog binnen staat. */
  exitAt: string | null;
  /** Werkelijk gemeten seconden in de pitstraat; null als de pit-uit ontbreekt. */
  seconds: number | null;
}

/**
 * Wat er aan pitverlies gemeten is.
 *
 * `pitLaneSeconds` is de mediaan van de bruikbare stops, niet een vaste waarde
 * en niet een schatting. Zonder in_pit_lane-vlaggen is er niets gemeten en staat
 * het veld op null; de UI hoort dan "nog niet gemeten" te zeggen.
 */
export interface PitStopMeasurement {
  /**
   * Mediaan van de bruikbare, BLOOT gemeten pitstraattijden (service
   * inbegrepen). Dit is geen servicevrije basis en mag niet in
   * `computePitLoss` terechtkomen.
   */
  pitLaneSeconds: number | null;
  /** Aantal stops dat in de mediaan meewoog. */
  sampleCount: number;
  source: "measured" | "none";
  /** Moment van de laatst gemeten pit-uit, indien bekend. */
  lastStopAt: string | null;
  /** Laatste afgeronde stop, voor de aparte bruto benchmark. */
  lastStop?: MeasuredPitStop | null;
  stops: MeasuredPitStop[];
}

/** Wat er aan reparatie in de pitbox bekend is. */
export type RepairState = "mandatory" | "optional" | "unknown";

/**
 * De pitbox-fase.
 *
 * Alleen gevuld zolang de auto in de pitstraat staat (`track.onPitRoad`). De
 * strook zegt wat de auto zelf over reparatie meldt: verplicht (de auto komt er
 * niet zonder weg), optioneel (tijdwinst) of onbekend (de connector gaf geen
 * reparatietijd). Zonder melding is er geen strook — geen "waarschijnlijk niets".
 */
export interface PitBoxRepair {
  phase: "IN_BOX";
  repair: RepairState;
  /** Reparatietijd in seconden; null als de bron die niet gaf. */
  repairSeconds: number | null;
}

export interface PitWindow {
  /** Eerste ronde waarin je mag stoppen; in de praktijk: nu. */
  earliestLap: number;
  /** Laatste ronde waarin de finish nog haalbaar is. */
  latestLap: number;
  /** Aantal stops dat nog nodig is om de finish te halen. */
  stopsRequired: number;
  /** Rondes die de huidige tank meegaat. */
  lapsOnFuel: number;
  /** True als je moet sparen om met dit aantal stops uit te komen. */
  saveRequired: boolean;
  /** Aantal rondes dat je dan zou moeten sparen. */
  lapsToSave: number;
  /**
   * Rondes van de laatste stop tot de finish; 0 als er geen stop meer nodig is.
   * Optioneel zodat bestaande fixtures zonder dit veld blijven compileren; de
   * motor vult hem altijd.
   */
  finalStintLaps?: number;
}

/**
 * De vijf brandstofhoeveelheden rond één genoemde stop, plus het totaaltekort.
 *
 * Ze staan bewust apart: "er past nu 70 L bij" is een ander getal dan "er moet
 * bij deze stop 85 L bij". Wie die twee door elkaar haalt, geeft de rijder een
 * opdracht die bij aankomst niet meer klopt.
 */
export interface StopProjection {
  /** Bewezen afstand tot de pitbox, in rondes; mag een deelronde zijn. */
  lapsToBox: number | null;
  /** Resterende afstand van de box tot het doel (finish of volgende stop). */
  lapsBoxToTarget: number | null;
  /** Verwacht brandstofniveau bij aankomst in de box. */
  arrivalLitres: number | null;
  /** Ruimte in de tank op dit moment: toegestaan maximum − huidig niveau. */
  roomNowLitres: number | null;
  /** Ruimte bij aankomst: toegestaan maximum − verwacht niveau bij aankomst. */
  roomAtArrivalLitres: number | null;
  /** Liters die vanaf de box tot het doel nodig zijn, inclusief één keer reserve. */
  neededFromBoxLitres: number | null;
  /** Nodig bij deze stop vóór afronding op de bewezen instelstap. */
  neededLitres: number | null;
  /**
   * Werkelijk toe te voegen bij deze Stop. Null als een bewijsbron ontbreekt:
   * zonder maximum, afstand of instelstap geen schijnzekere liters.
   */
  fuelToAddLitres: number | null;
  /** Verwacht niveau na service: aankomst + toevoegen. */
  targetAfterServiceLitres: number | null;
  /** Wat deze stop niet kan dekken; 0 als het doel wel past. */
  uncoveredLitres: number | null;
  /**
   * Minimaal tekort tot de finish als elke resterende stop tot het maximum
   * vult. Nul betekent "geen bewezen tekort", niet "finish gegarandeerd".
   */
  totalShortfallLitres: number | null;
  /** Is de box met de huidige tank haalbaar? Null als dat niet te bepalen is. */
  boxReachable: boolean | null;
  /** Is de toevoeging op de bewezen instelstap afgerond? */
  roundedToStep: boolean;
  /** Bewezen instelstap, zodat de UI niet fijner afrondt dan de tank kan. */
  fillStepLitres?: number | null;
  /** De simulatie van alle resterende stints; null als die niet te maken is. */
  race?: RaceProjection | null;
  reasonCode: StopProjectionReason;
  /** Eén zin die de UI letterlijk kan tonen als het volume onbekend is. */
  reason: string;
}

export type StopProjectionReason =
  | "ok"
  | "unknown_fuel"
  | "unknown_consumption"
  | "unknown_distance"
  | "unknown_target"
  | "unknown_limit"
  | "unknown_fill_step"
  | "box_unreachable"
  | "no_arrival_margin"
  | "contradictory_distance";

/** Eén stint in de meerstops-simulatie. */
export interface StintProjection {
  /** 1 = de stint die nu begint. */
  index: number;
  /** Afstand in deze stint, in rondes. */
  laps: number;
  /** Brandstof bij het begin van de stint (nu of na de vorige service). */
  startLitres: number;
  /** Brandstof bij aankomst aan het einde (box of finish). */
  arrivalLitres: number;
  /**
   * Toevoegen aan het einde van deze stint. 0 voor de laatste stint (geen stop
   * na de finish), null als de instelstap of het maximum niet bewezen is.
   */
  fuelToAddLitres: number | null;
  /** Niveau na service; null voor de laatste stint of zonder bewijs. */
  targetAfterServiceLitres: number | null;
  /** Liters die ontbreken om deze stint te voltooien; 0 als hij past. */
  shortfallLitres: number | null;
  /** Eindigt deze stint bij de finish in plaats van bij een box? */
  toFinish: boolean;
}

/**
 * De simulatie van alle resterende stints.
 *
 * `finishFeasible` is alleen `true` als de finish met het bewezen aantal stops,
 * het bewezen maximum en de bewezen instelstap wordt gehaald. `false` betekent
 * "niet binnen dit plan", niet "fysiek onmogelijk": een extra stop kan helpen.
 * Zonder bewijs is het `null`, nooit een groene claim.
 */
export interface RaceProjection {
  stints: StintProjection[];
  /** Brandstofstops uit het pitwindow; 0 betekent geen brandstofstop nodig. */
  plannedStops: number | null;
  /** Werkelijk gesimuleerde service-stops, inclusief de genoemde (ook banden)stop. */
  stopsUsed: number | null;
  finishFeasible: boolean | null;
  totalShortfallLitres: number | null;
  reasonCode: "ok" | "plan_shortfall" | "physical_shortfall" | "unknown" | "contradictory_distance";
  reason: string;
}

export interface TyreEvaluation {
  /** Helling van brandstofgecorrigeerde rondetijd tegen bandleeftijd, s/ronde. */
  slopeSecondsPerLap: number | null;
  /** Halve breedte van het betrouwbaarheidsinterval. */
  halfWidth: number | null;
  /** Aantal rondes dat meewoog. */
  samples: number;
  /** Of de helling betrouwbaar genoeg is om een wissel op te baseren. */
  reliable: boolean;
  reasonCode: string;
}

export interface FuelToFinishInput {
  /** Resterende sessietijd in seconden (de klok, niet de verstreken tijd). */
  remainingSeconds: number | null;
  /** Gemiddelde rondetijd in seconden. */
  averageLapSeconds: number | null;
  /**
   * Resterende afstand in rondes, als de race op afstand loopt in plaats van
   * op tijd. Gaat vóór de klok: bij een wedstrijd over 30 rondes is de finish
   * na 30 rondes, ook als de sessietijd nog uren toelaat.
   */
  lapsRemaining?: number | null;
  /** Verbruik per ronde in liters (pessimistische schatting). */
  fuelPerLap: number | null;
  /** Huidige inhoud van de tank; alleen nodig voor het oordeel "voldoende". */
  fuelLitres?: number | null;
  /** Tankinhoud in liters; bovengrens voor één tankbeurt. */
  tankCapacityLitres?: number | null;
  /** De finish is echt bereikt; de race is voorbij. */
  finished?: boolean;
  /** Fase van de finish, uit de finishhorizon. */
  phase?: FinishPhase;
  /** Verdedigbaar bereik in rondes; low = vroegst, high = laatst. */
  lapsRange?: LapRange | null;
  /** Reserve in rondes; alleen voor het aparte getal inclusief reserve. */
  reserveLaps?: number;
  /** Er is geen geldige raceafstand; dat is een andere oorzaak dan een ontbrekende klok. */
  noDistance?: boolean;
  /** De klok is er wel, maar de rondetijd ontbreekt. */
  noReferenceLap?: boolean;
  /** Het getal is een bovengrens (de leider is onbekend). */
  upperBound?: boolean;
}

export type FuelToFinishReason =
  | "ok"
  | "no_time_remaining"
  | "no_average_lap"
  | "no_consumption"
  | "no_race_limit"
  | "last_lap"
  | "race_finished";

export interface FuelToFinishEstimate {
  /** Rondes tot de finish, naar boven afgerond (de laatste halve ronde telt). */
  lapsRemaining: number | null;
  /** Liters voor de hele resterende afstand; null als de invoer ontbreekt. */
  litres: number | null;
  /** Liters die in één tank passen (de tank als bovengrens). */
  litresWithinTank: number | null;
  /** Haalt de huidige inhoud de finish? null als inhoud of liters ontbreekt. */
  sufficient: boolean | null;
  reasonCode: FuelToFinishReason;
  /** Eén zin die de UI letterlijk kan tonen. */
  reason: string;
  /** Fase van de finish; ontbreekt bij handmatige fixtures. */
  phase?: FinishPhase;
  /** Bereik in rondes; null als er geen verdedigbaar bereik is. */
  lapsRange?: LapRange | null;
  /** Liters inclusief de reserve, als de motor die kent. */
  litresWithReserve?: number | null;
  /** Reserve in rondes waarmee `litresWithReserve` rekent. */
  reserveLaps?: number;
  /** Is de finish werkelijk bereikt? */
  finished?: boolean;
}

export interface StrategySnapshot {
  raceClockSeconds: number;
  lapsCompleted: number;
  currentLapSeconds: number | null;
  /** Resterende sessietijd zoals de connector hem meldt; null als hij ontbreekt. */
  sessionTimeRemainingSeconds?: number | null;
  /**
   * Gemiddelde rondetijd. Bij een tijdrace bepaalt die de resterende afstand;
   * zonder dit getal is er geen brandstof-tot-finish.
   */
  averageLapSeconds?: number | null;
  /** Explicitly false for live pace without independent timing support. */
  paceConfirmed?: boolean;
  /**
   * Resterende raceafstand volgens de connector (`sessionLapsRemaining`).
   * Leider-gebaseerd en daarom de finish voor iedereen, ook voor een auto die
   * een ronde achterligt. null als de bron hem niet levert.
   */
  sessionLapsRemaining?: number | null;
  /** Afgelegde rondes van de leider, uit de tegenstandersnapshot. */
  leaderLapsCompleted?: number | null;
  /** Voortgang van de leider in de huidige ronde (0..1). */
  leaderLapDistancePct?: number | null;
  /** Voortgang van deze auto in de huidige ronde (0..1). */
  lapDistancePct?: number | null;
  /** Sessiestatus uit het V3-contract; de vlag alleen bewijst geen eigen finish. */
  sessionState?: string | null;
  fuelLitres: number | null;
  tankCapacityLitres: number | null;
  plannedLaps: number | null;
  plannedDurationMinutes: number | null;
  /** Gemeten verbruik per ronde, één waarde per afgeronde ronde. */
  fuelPerLapSamples: number[];
  /** Validated learning upper bound; absent preserves the old fuel estimator. */
  learnedFuelVersion?: string | null;
  learnedFuelUpper?: number | null;
  /** Waarde uit de vorige sessie of het vorige event, als startpunt. */
  fuelPerLapPrior: number | null;
  fuelPriorSource?: "connector" | "team";
  /** Leeftijd van de laatste telemetrie in seconden. */
  sampleAgeSeconds: number;
  /**
   * Bewezen afstand tot de pitbox voor de stop die het advies noemt, in rondes
   * inclusief het nog te rijden deel van de huidige ronde. Null als die afstand
   * niet bewezen is: dan blijft het pitmoment staan maar vervalt het volume.
   */
  lapsToPitBox?: number | null;
  /** Confirmed entry and box; select the passage only after fuel and tyre limits bind. */
  pitPassage?: import("./pitPassage").PitPassage | null;
  /**
   * Toegestaan maximum per tankbeurt in liters (sessielimiet). Niet hetzelfde
   * als de fysieke tankinhoud: zonder bevestigd sessiebewijs kan een
   * sessie kan minder toestaan. Ontbreekt dit, dan geen tankopdracht.
   */
  sessionFuelLimitLitres?: number | null;
  /** Bewezen instelstap van de tank in liters; null als die niet bewezen is. */
  fuelFillStepLitres?: number | null;
  /** Basismeting van het pitverlies, bijvoorbeeld uit eerdere stops. */
  pitLaneSeconds: number | null;
  /**
   * Alleen een bewezen servicevrije pitlanebasis mag `computePitLoss` voeden.
   * De bestaande servermediaan is bruto (service inbegrepen) en hoort hier dus
   * niet in; die staat als aparte laatste-stop-benchmark in de UI.
   */
  serviceFreePitLaneSeconds?: number | null;
  secondsPerLitre: number | null;
  tyreSeconds: number | null;
  reserveLaps?: number;
  /**
   * Bandenslijtage per ronde, oud naar nieuw. Leeg als er nog geen reeks is:
   * dan is er geen bandenadvies en zegt de band dat ook.
   */
  tyreSamples?: TyreSample[];
  /**
   * Het bandenbeeld uit de pitwall-RPC (`tyre_estimate`, S2). Ontbreekt het —
   * bijvoorbeeld bij een oudere server — dan valt de motor terug op de live
   * reeks, met dezelfde vorm maar een voorzichtiger graad.
   */
  tyreEstimate?: TyreEstimate | null;
  /**
   * Staat de auto in de pitstraat volgens de laatste meting? De reparatiestrook
   * hangt hieraan: buiten de stop valt er niets te repareren.
   */
  onPitRoad?: boolean | null;
  /**
   * Reparatietijd uit `v3_normalized.pitService`. Nul is een meting ("niets
   * verplicht"), null is onbekend — die twee mogen niet op één hoop.
   */
  requiredRepairSeconds?: number | null;
  optionalRepairSeconds?: number | null;
}

/** Wie de stop bepaalt: de band, de tank, of geen van beide. */
export type BindingConstraint = "tyres" | "fuel" | "both";

/**
 * Eén grens in dezelfde eenheid als de andere: rondes tot de grens.
 *
 * `range` is de onzekerheid in diezelfde eenheid, niet in procentpunten — anders
 * staan er weer twee eenheden naast elkaar.
 */
export interface TyreFuelRow {
  /** Rondes tot de grens, in hele rondes en naar beneden afgerond. */
  laps: number | null;
  /** Bereik in rondes, als de onzekerheid bekend is. */
  range: LapRange | null;
  /** Waar de grens ligt: 40 (restpercentage) of 0 (kaal). Null als onbekend. */
  limitPct: number | null;
}

/**
 * De twee grenzen naast elkaar. `TyreFuelCompare` rendert dit en rekent niets:
 * de getallen hier zijn exact de getallen waarmee `advise()` beslist.
 */
export interface TyreFuelComparison {
  tyres: TyreFuelRow;
  fuel: TyreFuelRow;
}

export interface Advice {
  decision: Decision;
  /** Rondes tot de stop; 0 bij PIT_THIS_LAP, null als onbekend. */
  lapsUntilPit: number | null;
  /** Liters die bij die stop bij moeten; alleen het volume voor de genoemde stop. */
  fuelToAddLitres: number | null;
  confidence: Confidence;
  reasonCode: string;
  /** Eén zin die de UI letterlijk kan tonen. */
  reason: string;
  window: PitWindow | null;
  fuel: FuelEstimate;
  pitLoss: PitLossBreakdown | null;
  /** Rondes die de huidige tank nog meegaat. */
  lapsOnFuel: number | null;
  /** Rondes tot de finish; null als de afstand onbekend is (tijdrace zonder duur). */
  lapsToFinish: number | null;
  /** Afgeronde ronden in dezelfde momentopname; ontbreekt bij handmatige fixtures. */
  lapsCompleted?: number;
  /**
   * Brandstof tot de finish uit resterende sessietijd en gemiddelde rondetijd.
   * Ontbreekt een van beide, dan staan de getallen op null en zegt
   * `reasonCode` waarom.
   */
  fuelToFinish?: FuelToFinishEstimate | null;
  /**
   * De ene finishhorizon waarop band, venster, brandstof, reserve en stops
   * rusten. Null bij een handmatige fixture zonder finishgegevens; nooit een
   * leeg object dat als meting leest.
   */
  finish?: FinishHorizon | null;
  /**
   * De stopprojectie voor de genoemde stop. Null bij "blijven buiten" of als er
   * geen stop is; nooit een leeg object dat als meting leest.
   */
  stopProjection?: StopProjection | null;
  /**
   * Het bandenadvies. Altijd gevuld, ook als er niets te adviseren valt — dan
   * staat er een reden in plaats van een getal.
   */
  tyres?: TyreAdvice | null;
  /** Wie de stop bepaalt; de harde invariant is `lapsUntilPit === min(band, tank)`. */
  binding?: BindingConstraint | null;
  /** De twee grenzen in dezelfde eenheid, voor `TyreFuelCompare`. */
  tyreFuel?: TyreFuelComparison | null;
  /** Het bandenbeeld met zijn graad; null als er niets gemeten is. */
  tyreEstimate?: TyreEstimate | null;
  /**
   * De reparatiestrook. Alleen gevuld als de auto in de pitbox staat én er
   * reparatiedata is; anders null en dan is er ook geen strook.
   */
  inBox?: PitBoxRepair | null;
}