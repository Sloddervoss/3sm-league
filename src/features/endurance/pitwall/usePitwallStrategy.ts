import { useMemo, useRef } from "react";
import type { PitwallStrategyRow, V3Normalized } from "./pitwallHelpers";
import { advise, buildStrategySnapshot } from "./strategy";
import type { Advice } from "./strategy/types";
import { recordTyreSample, type TyreSample } from "./strategy/tyreWear";
import type { TyreEstimate } from "./strategy/tyreGrade";
import { sourceInputFromV3, useSourceIdentity } from "./sourceIdentity";

/**
 * Dunne laag tussen de bestaande pitwalldata en de rekenkern.
 *
 * Bewust geen eigen polling: de hook rekent op wat usePitwallData al ophaalt.
 * Twee pollers naast elkaar zouden verschillende momentopnames door elkaar
 * gooien, en dan klopt de leeftijd van de meting niet meer.
 */
export interface PitwallStrategyInput {
  sourceKey?: string;
  strategy: PitwallStrategyRow | null;
  v3: V3Normalized | null;
  lapTimeSamples?: number[];
  excludeLastLap?: boolean;
  plannedLaps?: number | null;
  plannedDurationMinutes?: number | null;
  pitLaneSeconds?: number | null;
  secondsPerLitre?: number | null;
  tyreSeconds?: number | null;
  learnedFuelVersion?: string | null;
  learnedFuelUpper?: number | null;
  /** Bandenslijtage per ronde uit de server, als die er al is. */
  tyreSamples?: TyreSample[];
  /** Het bandenbeeld uit de pitwall-RPC (`tyre_estimate`, S2); null als het er niet is. */
  tyreEstimate?: TyreEstimate | null;
  nowMs?: number;
}

export function usePitwallStrategy(input: PitwallStrategyInput): Advice {
  const {
    strategy,
    v3,
    plannedLaps,
    plannedDurationMinutes,
    pitLaneSeconds,
    secondsPerLitre,
    tyreSeconds,
    tyreSamples,
    tyreEstimate,
    nowMs,
  } = input;
  const learnedFuelUpper = input.learnedFuelUpper;

  // De bandenslijtage per ronde komt uit de live stroom: één meting per ronde.
  // De reeks hoort bij deze sessie; een andere transport-sessie begint opnieuw.
  const recorder = useRef<{ key: string; samples: TyreSample[] }>({ key: "", samples: [] });
  // Zonder expliciete, al gehouden sourceKey (bijvoorbeeld de deelbare
  // meekijkpagina) bouwen we hier dezelfde korte hold uit het frame. Zo wisselt
  // ook daar een ontbrekend veld de reeks niet.
  const fallbackSource = useSourceIdentity("tyre-recorder", sourceInputFromV3(v3));
  const recorderKey = input.sourceKey && input.sourceKey.length > 0 ? input.sourceKey : fallbackSource.key;

  return useMemo(() => {
    const samples = tyreSamples ?? recordLiveTyreSample(recorder.current, v3, recorderKey);

    const result = advise(
      buildStrategySnapshot({
        strategy,
        v3,
        nowMs: nowMs ?? Date.now(),
        lapTimeSamples: input.lapTimeSamples,
        excludeLastLap: input.excludeLastLap,
        plannedLaps,
        plannedDurationMinutes,
        pitLaneSeconds,
        secondsPerLitre,
        tyreSeconds,
        tyreSamples: samples,
        tyreEstimate: tyreEstimate ?? null,
        learnedFuelVersion: input.learnedFuelVersion,
        learnedFuelUpper,
      }),
    );
    // Recovery builds withdraw the recommendation on every reader, not the
    // measured tank, pit-box repair status or a stronger stale-frame warning.
    if (import.meta.env.VITE_PITWALL_ADVICE !== "off" || result.reasonCode === "stale_telemetry") return result;
    return {
      ...result, decision: "NO_ADVICE" as const, confidence: "none" as const,
      reasonCode: "advice_disabled", reason: "Advies tijdelijk uitgeschakeld.",
      lapsUntilPit: null, fuelToAddLitres: null, window: null, pitLoss: null,
      lapsOnFuel: null, lapsToFinish: null, fuelToFinish: null, finish: null,
      stopProjection: null, tyres: null, binding: null, tyreFuel: null, tyreEstimate: null,
    };
  }, [
    strategy,
    v3,
    plannedLaps,
    plannedDurationMinutes,
    pitLaneSeconds,
    secondsPerLitre,
    tyreSeconds,
    tyreSamples,
    tyreEstimate,
    nowMs,
    learnedFuelUpper,
    input.lapTimeSamples,
    input.excludeLastLap,
    input.learnedFuelVersion,
    recorderKey,
  ]);
}

/**
 * De live lezing als meting van deze ronde vastleggen. Zonder rondeteller of
 * zonder vier wielen is er niets om vast te leggen; dan blijft de reeks zoals
 * hij was. De laatste lezing van een ronde overschrijft de eerdere, want de
 * slijtage loopt tijdens de ronde op en pas aan het eind staat er wat de ronde
 * kostte.
 *
 * De reeks is voertuighistorie: hij hangt aan de bewezen bron (sessie, auto,
 * circuit) en niet aan de rijder. Een korte leemte in een identiteitsveld of
 * een bestuurderswissel binnen dezelfde auto wist de metingen niet; een
 * bewezen nieuwe sessie of auto wel. De aanroeper levert daarvoor de al
 * gehouden `sourceKey`; zonder die sleutel is er geen betrouwbare grens en
 * beginnen we liever leeg dan met een gemengde reeks.
 */
export function recordLiveTyreSample(
  state: { key: string; samples: TyreSample[] },
  v3: V3Normalized | null,
  sourceKey?: string,
): TyreSample[] {
  const key = sourceKey && sourceKey.length > 0
    ? sourceKey
    : JSON.stringify([v3?.transportSessionId,v3?.identity?.carId,v3?.identity?.trackId,v3?.identity?.trackConfig]);
  if (key !== state.key) {
    state.key = key;
    state.samples = [];
  }

  const lap = v3?.timing?.completedLaps;
  const auto = v3?.vehicle;
  if (lap == null || !auto) return state.samples;

  const hoek = (t: { wearPercent?: number | null } | null | undefined): number =>
    typeof t?.wearPercent === "number" && Number.isFinite(t.wearPercent) ? t.wearPercent : NaN;

  state.samples = recordTyreSample(state.samples, {
    lap,
    lapTime: v3?.timing?.lastLapTimeSeconds ?? null,
    fl: hoek(auto.frontLeft),
    fr: hoek(auto.frontRight),
    rl: hoek(auto.rearLeft),
    rr: hoek(auto.rearRight),
  });

  return state.samples;
}