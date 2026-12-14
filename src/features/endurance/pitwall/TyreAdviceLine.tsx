import { gradeEn, tyreCauseEn } from "./decisionEnglish";
import { Disc3 } from "lucide-react";
import type { TyreEstimate } from "./strategy/tyreGrade";
import { adviceLine, causeLine, gradeWord, lapsAdvice, rangeAria } from "./tyreCopy";

/**
 * De ene regel onder de hoekgrid.
 *
 * Dit component kent alleen "graad → vorm". Het rekent niets: het bereik komt
 * uit `TyreEstimate` en de woorden uit `tyreCopy`. Daarmee is er één plek waar
 * een graad een getal wordt en één plek waar een getal een zin wordt.
 *
 *   A  `11–14 rondes tot 40%`   sterk: bereik uit drie of meer metingen
 *   B  `10–14 rondes tot 40%`   matig: bereik met een brede band
 *   C  `rondes onbekend · wacht op stop`   zwak: geen tempo, geen rondes
 *   D  `— · <oorzaak>`          plan: de stop komt uit het plan, niet uit de band
 *
 * Het percentage rest is hier bewust weg: het zegt niets over het aantal rondes
 * dat je ermee doet, en dat is de enige vraag aan een pitwall. Het graadwoord
 * (sterk/matig/zwak/plan) staat één keer in het label erboven; deze regel zegt
 * het getal, niet nog een keer de graad of de herkomst.
 *
 * De streep bij D is het antwoord "geen", niet een ontbrekend getal (plan-04 §8
 * punt 7). Kleur is nooit de enige drager: de letter en het woord staan in de kop
 * van het paneel, de regel zelf zegt het met rondes of met een oorzaak.
 */
export function TyreAdviceLine({ estimate, en = false }: { estimate: TyreEstimate | null; en?: boolean }) {
  if (!estimate) return null;

  const { grade } = estimate;
  const gradeText = en ? gradeEn[grade] : gradeWord(grade);
  const metRondes = grade === "A" || grade === "B";

  // Een experimenteel bereik staat niet in het advies. Het getal blijft in het
  // modelpaneel staan; hier staat alleen de uitkomst, zonder rondes — een getal
  // in de band leest als een advies, en dat is dit bereik niet.
  if (estimate.experimenteel) {
    return (
      <div
        className="flex items-baseline gap-2 text-[12px] leading-5 text-gray-400"
        data-pitwall-tyre-grade={grade}
        data-pitwall-tyre-confidence={gradeText}
        data-pitwall-tyre-line="experimenteel"
      >
        <Disc3 className="h-3.5 w-3.5 shrink-0 text-gray-500" aria-hidden />
        <p className="min-w-0 flex-1 font-mono italic">
          <span className="sr-only">{en ? `Tyres: ${gradeText}, no advice. ` : `Banden: ${gradeText}, geen advies. `}</span>
          {en ? "No advice · experimental range" : "geen advies · experimenteel bereik"}
        </p>
      </div>
    );
  }

  return (
    <div
      className={`flex items-baseline gap-2 text-[12px] leading-5 ${toonKleur(grade)}`}
      data-pitwall-tyre-grade={grade}
      data-pitwall-tyre-confidence={gradeText}
      data-pitwall-tyre-line={adviceLine(estimate)}
    >
      <Disc3 className={`h-3.5 w-3.5 shrink-0 ${grade === "D" ? "text-gray-600" : "text-gray-400"}`} aria-hidden />
      <p
        className={`min-w-0 flex-1 font-mono tabular-nums ${grade === "C" ? "italic" : ""}`}
        title={grade === "D" ? (en ? tyreCauseEn(estimate) : causeLine(estimate)) : undefined}
      >
        <span className="sr-only">{en ? `Tyres: ${gradeText}. ` : `Banden: ${gradeText}. `}</span>
        {metRondes ? <RondesRegel estimate={estimate} en={en} /> : !en ? adviceLine(estimate) : grade === "C" ? "Laps unknown · wait for stop" : `— · ${tyreCauseEn(estimate)}`}
      </p>
    </div>
  );
}

/**
 * Het bereik als losse delen, zodat de voorlezer `11–14` als "elf tot veertien
 * rondes" hoort en niet als "elf en veertien". De rest van de regel is gewone
 * tekst: daar valt niets te verwarren.
 */
function RondesRegel({ estimate, en }: { estimate: TyreEstimate; en: boolean }) {
  const { rangeText, range, limit } = lapsAdvice(estimate);

  if (en) return <>
    {rangeText == null ? "Laps unknown" : <span aria-label={range ? `${range.low} to ${range.high} laps` : undefined}>{rangeText} {rangeText === "1" ? "lap" : "laps"}</span>}
    {estimate.limitPct != null && ` to ${estimate.limitPct}%`}
  </>;
  return (
    <>
      {rangeText == null ? (
        <>rondes onbekend</>
      ) : (
        <>
          {range == null ? rangeText : <span aria-label={rangeAria(range) ?? undefined}>{rangeText}</span>}
          {" rondes"}
        </>
      )}
      {limit != null && <> {limit}</>}
    </>
  );
}

function toonKleur(grade: TyreEstimate["grade"]): string {
  switch (grade) {
    case "A":
      return "text-gray-100";
    case "B":
      return "text-gray-200";
    case "C":
      return "text-gray-300";
    default:
      return "text-gray-400";
  }
}
