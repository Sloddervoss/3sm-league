import { Check, Heart, Users } from "lucide-react";
import { useLanguage } from "@/i18n/useLanguage";
import { picks, type Interest, type Round } from "../repository/roundInterest";
import { formatCatalogInstant } from "./iracingCatalogPresentation";

type Props = { round: Round; interest: Interest };
export function RoundHeart({ round, interest }: Props) {
  const nl = useLanguage().language === "nl";
  const label = round.mine ? (nl ? "Interesse intrekken" : "Remove interest") : (nl ? "Ik heb interesse" : "I'm interested");
  return <button type="button" aria-pressed={round.mine} aria-label={`${label} · ${round.track} · ${round.total}`} title={label}
    disabled={interest.pending} onClick={() => interest.save({ round, interested: !round.mine })}
    className="inline-flex min-h-11 items-center gap-2 rounded-full bg-[#111318]/95 px-4 text-sm font-bold text-white shadow-lg ring-1 ring-white/20 transition hover:ring-orange-400 focus-visible:outline-orange-400 disabled:opacity-70 aria-pressed:bg-orange-500 aria-pressed:text-black">
    <Heart className={`h-4 w-4 ${round.mine ? "fill-current" : "text-orange-400"}`} />
    {round.mine ? (nl ? "Mijn interesse" : "Interested") : (nl ? "Interesse" : "Interested?")}
    <span className="border-l border-current/30 pl-2 tabular-nums">{round.total}</span>
  </button>;
}

export function InterestPanel({ round, interest }: Props) {
  const { language } = useLanguage();
  const nl = language === "nl";
  const times = picks(round);
  const slots = round.options.filter(o => Date.parse(o.at) > Date.now());
  const peak = Math.max(0, ...slots.map(t => t.count));
  const drivers = round.drivers;
  const waiting = Boolean(round.expectedMonth && !slots.length);
  const unknown = nl ? "Geen voorkeur" : "No preference";
  return <section className="space-y-4 rounded-2xl bg-black/30 p-4 ring-1 ring-white/10 sm:p-5">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h4 className="flex items-center gap-2 font-heading text-lg font-black text-white"><Users className="h-5 w-5 text-orange-400" />{waiting ? (nl ? "Interesse" : "Interest") : nl ? "Wie kan wanneer?" : "Who can race when?"}</h4>
      <RoundHeart round={round} interest={interest} />
    </div>
    <p className="text-sm text-gray-300">{waiting ? (nl ? "Bewaar deze race in Mijn races. Je kunt later je starttijd kiezen. Je bent nog niet ingeschreven." : "Save this race in My races. Choose a start later. This does not register you.") : nl ? "Kies alle starts die je passen, of geef alleen interesse aan. Je bent nog niet ingeschreven." : "Pick every start that works, or just show interest. This is not a registration."}</p>
    {round.changed && <p role="status" className="rounded-xl bg-amber-400/10 p-3 text-sm text-amber-200">{nl ? "Het schema of de klassen zijn gewijzigd. Controleer je keuzes en bevestig opnieuw." : "Times or classes changed. Check and confirm your choices again."}</p>}
    {!waiting && <>
    <div className="space-y-2">
      {slots.map(t => {
        const best = peak > 0 && t.count === peak;
        return <button key={t.at} type="button" aria-pressed={t.picked} disabled={interest.pending}
          onClick={() => interest.save({ round, interested: true, times: t.picked ? times.filter(x => x !== t.at) : [...times, t.at] })}
          className="relative flex min-h-14 w-full items-center gap-3 overflow-hidden rounded-xl bg-white/5 px-3 py-3 text-left text-sm text-white ring-1 ring-white/10 hover:ring-orange-400 focus-visible:outline-orange-400 aria-pressed:bg-orange-500/10 aria-pressed:ring-orange-400">
          <span className={`grid h-5 w-5 shrink-0 place-items-center rounded-md ring-1 ${t.picked ? "bg-orange-400 text-black ring-orange-400" : "ring-white/30"}`}>{t.picked && <Check className="h-4 w-4" />}</span>
          <span className="flex-1 font-semibold tabular-nums">{formatCatalogInstant(t.at, "amsterdam", language)}
            {best && <span className="block text-xs font-medium text-orange-300">{nl ? "Meeste animo" : "Most popular"}</span>}</span>
          <span className="flex items-center gap-1.5 font-bold"><Users className="h-4 w-4" />{t.count}</span>
          <span aria-hidden className="absolute bottom-0 left-0 h-0.5 bg-orange-400 transition-all" style={{width: `${100 * t.count / Math.max(1, round.total)}%`}} />
        </button>;
      })}
    </div>
    <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-gray-300">
      <span>{nl ? "Nederlandse tijd" : "Amsterdam time"}</span>
      {round.mine && <span role="status" className="text-emerald-300">{nl ? (times.length ? `${times.length} gekozen` : "Interesse · tijden nog open") : (times.length ? `${times.length} selected` : "Interested · times undecided")}</span>}
    </div>
    </>}
    {round.mine && round.classes.length > 0 && <label className="block text-sm font-bold text-white">{nl ? "Klassevoorkeur (optioneel)" : "Preferred class (optional)"}
      <select value={round.choice ?? ""} disabled={interest.pending} onChange={e => interest.save({ round, interested: true, choice: e.target.value || null })}
        className="mt-2 block h-11 w-full rounded-xl bg-[#181a20] px-3 text-base ring-1 ring-white/15 focus:outline-orange-400">
        <option value="">{unknown}</option>{round.classes.map(c => <option key={c}>{c}</option>)}
      </select>
    </label>}
    {round.changed && <button type="button" disabled={interest.pending} className="font-bold text-orange-300" onClick={() => interest.save({ round, interested: true })}>{nl ? "Bevestig huidige keuzes" : "Confirm current choices"}</button>}
    {interest.failed === round.key && <p role="alert" className="text-red-300">{nl ? "Niet opgeslagen. Controleer je keuzes en probeer opnieuw." : "Not saved. Check your choices and retry."}</p>}
    {drivers && drivers.length > 0 && <details className="border-t border-white/10 pt-3 text-sm text-gray-200">
      <summary className="cursor-pointer font-bold text-orange-300">{nl ? "Coureurs & klassen" : "Drivers & classes"} · {drivers.length}</summary>
      <div className="my-3 flex flex-wrap gap-2">{[...new Set(drivers.map(d => d.choice))].map(c => <span key={c ?? "any"} className="rounded-lg bg-white/5 px-2 py-1">{c ?? unknown} · {drivers.filter(d => d.choice === c).length}</span>)}</div>
      {drivers.map((d,i) => <div key={i} className="border-t border-white/5 py-2"><strong>{d.name}</strong> · {d.choice ?? unknown}
        <p className="text-xs text-gray-400">{d.times.map(t => formatCatalogInstant(t, "amsterdam", language)).join(" · ") || (nl ? "Nog geen tijd gekozen" : "No time selected")}{d.changed && (nl ? " · Herbevestiging nodig" : " · Needs confirmation")}</p></div>)}
    </details>}
  </section>;
}
