import { useState } from "react";
import { ChevronDown, Flag } from "lucide-react";
import { useLanguage } from "@/i18n/useLanguage";
import PreviewModal from "@/components/preview/PreviewModal";
import type { Interest, Round } from "../repository/roundInterest";
import { InterestPanel, RoundHeart } from "./RoundInterest";

export const expectedMonth = (r: Round, nl: boolean) => new Intl.DateTimeFormat(nl ? "nl-NL" : "en-GB", {
  month: "long", year: "numeric", timeZone: "UTC",
}).format(new Date(`${r.expectedMonth}-01T00:00:00Z`));

export function ExpectedSpecials({ items, interest, showAll }: { items: Round[]; interest: Interest; showAll: boolean }) {
  const nl = useLanguage().language === "nl";
  const [expanded, setExpanded] = useState(false);
  const [key, setKey] = useState<string>();
  const active = items.find(r => r.key === key);
  if (!items.length) return null;
  const label = nl ? "Verwacht" : "Expected";
  const note = nl ? "De maanden zijn gebaseerd op 2026. iRacing heeft deze edities nog niet bevestigd." : "Months are based on 2026. iRacing has not confirmed these editions yet.";
  return <section aria-label="Special Events 2027" className="space-y-3 rounded-3xl bg-gradient-to-br from-violet-500/10 to-[#111318] p-3 ring-1 ring-violet-300/20 sm:p-5">
    <h3 className="flex flex-wrap items-center gap-2 font-heading text-xl font-black text-white"><Flag aria-hidden className="h-5 w-5 text-violet-300" />Special Events 2027 <span className="rounded-full bg-violet-400/15 px-3 py-1 text-xs text-violet-200">{label} · {items.length}</span></h3>
    <p className="text-sm text-gray-300">{note}</p>
    <div className="grid gap-2 lg:grid-cols-2 2xl:grid-cols-3">
      {(showAll || expanded ? items : items.slice(0,3)).map(r => <div key={r.key} className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-2xl bg-black/30 px-3 py-2 ring-1 ring-white/10">
        <button type="button" aria-label={`${label} · ${expectedMonth(r,nl)} ${r.track}`} aria-haspopup="dialog" onClick={() => setKey(r.key)} className="min-h-12 flex-1 rounded-lg text-left text-white hover:text-violet-200 focus-visible:outline-violet-300">
          <span className="block text-xs font-semibold capitalize text-violet-300">{expectedMonth(r,nl)}</span>
          <strong className="text-base">{r.track} →</strong>
        </button>
        <RoundHeart round={r} interest={interest} />
      </div>)}
    </div>
    {!showAll && items.length > 3 && <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)} className="flex min-h-11 w-full items-center justify-center gap-2 rounded-xl text-sm font-bold text-violet-200 hover:bg-violet-400/10">
      {expanded ? (nl ? "Toon minder" : "Show less") : (nl ? `Bekijk alle ${items.length} verwachte races` : `View all ${items.length} expected races`)}<ChevronDown className={`h-4 w-4 ${expanded ? "rotate-180" : ""}`} />
    </button>}
    {active && <PreviewModal open onClose={() => setKey(undefined)} ariaLabel={active.track} maxWidth="620px">
      <div className="space-y-4 p-5 text-white sm:p-8">
        <p className="text-sm font-bold text-violet-300">{label} · {expectedMonth(active,nl)}</p>
        <h3 className="font-heading text-3xl font-black">{active.track}</h3>
        <p className="text-sm text-gray-300">{note} {nl ? "Datum en starttijden volgen." : "Date and starts to follow."}</p>
        <InterestPanel round={active} interest={interest} />
      </div>
    </PreviewModal>}
  </section>;
}
