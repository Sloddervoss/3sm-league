import { useEffect, useId, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ApiReliability } from "./ApiReliability";
import { useLanguage } from "@/i18n/useLanguage";
import { supabase } from "@/integrations/supabase/client";
import { kinds, reasons, snapshot, type Snapshot } from "./snapshot";

const MAX_AGE = 15 * 60_000;
const panel = "min-w-0 space-y-3 rounded-2xl border border-white/10 bg-white/[0.03] p-4";
const select = "mt-1 block w-full rounded-lg border border-white/20 bg-[#10131b] p-2 text-white";

async function loadReport() {
  const { data, error } = await supabase.rpc("admin_intelligence_v1");
  const result = snapshot.safeParse(data);
  if (error || !result.success) throw new Error("Report unavailable");
  return result.data;
}

export default function IntelligenceDashboard() {
  const { language } = useLanguage();
  const nl = language === "nl";
  // Each protected mount gets its own request, never another viewer's cached result.
  const mount = useId();
  const query = useQuery({ queryKey: ["control-room", "intelligence", mount], queryFn: loadReport,
    gcTime: 0, retry: false, refetchOnWindowFocus: true });
  return <section data-no-translate lang={language} className="space-y-5 text-sm text-gray-300 [overflow-wrap:anywhere]">
    <ApiReliability />
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h2 className="font-heading text-xl font-black text-white">{nl ? "Bandenslijtage en pitstops" : "Tyre wear and pit stops"}</h2>
      <button type="button" className="rounded-lg border border-white/20 px-4 py-2 font-semibold text-white hover:bg-white/10 disabled:opacity-60"
        onClick={() => query.refetch()} disabled={query.isFetching}>{nl ? "Vernieuwen" : "Refresh"}</button>
    </div>
    {query.isPaused || query.isError ? <p role="alert">{nl ? "Rapport niet beschikbaar. Controleer je verbinding en toegang." : "Report unavailable. Check your connection and access."}</p>
      : query.isPending ? <p role="status">{nl ? "Rapport laden…" : "Loading report…"}</p>
      : <Report data={query.data} />}
  </section>;
}

function Metric({ label, value }: { label: string; value: string | number }) {
  return <div><dt className="text-xs">{label}</dt><dd className="mt-1 text-lg font-bold tabular-nums text-white">{value}</dd></div>;
}

function Report({ data: { generatedAt, rows, pit } }: { data: Snapshot }) {
  const { language } = useLanguage();
  const nl = language === "nl";
  const [car, setCar] = useState("");
  const [track, setTrack] = useState("");
  const [kind, setKind] = useState("");
  const [, tick] = useState(0);
  const run = generatedAt ? Date.parse(generatedAt) : NaN;
  const fresh = run <= Date.now() && Date.now() < run + MAX_AGE;
  useEffect(() => {
    if (!fresh) return;
    const timer = window.setTimeout(() => tick(n => n + 1), run + MAX_AGE - Date.now());
    return () => window.clearTimeout(timer);
  }, [run, fresh]);

  const available = fresh ? rows : [];
  const groups = [...available, ...pit];
  const cars = [...new Set(groups.map(r => r.car))].sort();
  const tracks = [...new Set(groups.map(r => r.trackId))].sort((a, b) => a - b);
  const selectedCar = cars.includes(car) ? car : "";
  const selectedTrack = tracks.includes(Number(track)) ? track : "";
  const matches = (r: { car: string; trackId: number }) => (!selectedCar || selectedCar === r.car) && (!selectedTrack || selectedTrack === String(r.trackId));
  const tyres = available.filter(r => matches(r) && (!kind || r.kind === kind));
  const visits = pit.filter(matches);
  const all = nl ? "Alle" : "All";
  const noMatch = nl ? "Geen resultaten voor deze filters." : "No matches for these filters.";
  const circuit = nl ? "Circuit" : "Track";
  const format = new Intl.NumberFormat(language, { maximumSignificantDigits: 5 });
  return <>
    <div role="status">
      {generatedAt && <p>{nl ? "Laatste bandenrapport" : "Last tyre report"}: <time dateTime={generatedAt}>{new Date(run).toLocaleString(language, { timeZone: "UTC" })} UTC</time></p>}
      {!generatedAt ? <p>{nl ? "Geen bandenrapport beschikbaar." : "No tyre report available."}</p>
        : !fresh && <p className="text-amber-200">{run > Date.now()
          ? (nl ? "Ongeldig tijdstip. Controleer de klok." : "Invalid report time. Check the clock.")
          : (nl ? "Bandenrapport ouder dan 15 minuten. Vernieuw voor actuele gegevens." : "Tyre report older than 15 minutes. Refresh for current data.")}</p>}
    </div>
    {groups.length > 0 && <div className="grid gap-3 sm:grid-cols-3">
      <label className="min-w-0">{nl ? "Auto" : "Car"}<select className={select} value={selectedCar} onChange={e => setCar(e.target.value)}>
        <option value="">{all}</option>{cars.map(id => <option key={id} value={id}>{id}</option>)}
      </select></label>
      <label className="min-w-0">{circuit}<select className={select} value={selectedTrack} onChange={e => setTrack(e.target.value)}>
        <option value="">{all}</option>{tracks.map(id => <option key={id} value={id}>{id}</option>)}
      </select></label>
      {available.length > 0 && <label className="min-w-0">{nl ? "Sessietype" : "Session type"}<select className={select} value={kind} onChange={e => setKind(e.target.value)}>
        <option value="">{all}</option>{Object.entries(kinds).map(([id, name]) => <option key={id} value={id}>{name[language]}</option>)}
      </select></label>}
    </div>}
    {fresh && <section className="space-y-3">
      <h3 className="text-base font-bold text-orange-300">{nl ? "Bandenmetingen en voorspellingen" : "Tyre evidence and predictions"} · {nl ? "Groepen" : "Groups"}: {tyres.length}</h3>
      {!rows.length ? <p>{nl ? "Geen bruikbare bandenmetingen in dit rapport." : "No eligible tyre readings in this report."}</p>
        : !tyres.length ? <p>{noMatch}</p> : <p>{nl ? "Gemiddelde absolute fout (MAE) in procentpunten per ronde. Model en referentie gebruiken dezelfde getoetste voorspellingen. Lager is beter." : "Mean absolute error (MAE) in percentage points per lap. Model and baseline use the same scored predictions. Lower is better."}</p>}
      <div className="grid gap-4 xl:grid-cols-2">
        {tyres.map(r => <article key={`${r.car}:${r.trackId}:${r.kind}`} className={panel}>
          <h4 className="font-bold text-white">{r.car} · {circuit} {r.trackId} · {kinds[r.kind][language]}</h4>
          <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3">
            <Metric label={nl ? "Meetblokken" : "Blocks"} value={r.blocks} />
            <Metric label={nl ? "Schone ronden" : "Clean laps"} value={r.cleanLaps} />
            <Metric label={nl ? "Wielmetingen" : "Wheel samples"} value={r.wheelSamples} />
          </dl>
          <dl className="grid grid-cols-2 gap-3 border-t border-white/10 pt-3">
            <Metric label={nl ? "Uitgegeven" : "Issued"} value={r.issued} />
            <Metric label={nl ? "Getoetst" : "Scored"} value={r.scored} />
            {r.scored > 0 && <>
              <Metric label="Model MAE" value={format.format(r.mae)} />
              <Metric label={nl ? "Referentie MAE" : "Baseline MAE"} value={format.format(r.baselineMae)} />
            </>}
          </dl>
          {!r.scored && <p>{nl ? "Nog geen getoetste voorspellingen." : "No scored predictions yet."}</p>}
          {Object.keys(r.rejected).length > 0 && <div className="border-t border-white/10 pt-3">
            <p className="font-semibold text-amber-200">{nl ? "Redenen voor afwijzing" : "Rejection reasons"}</p>
            <dl>{Object.entries(r.rejected).map(([key, count]) => <div key={key} className="flex justify-between gap-2">
              <dt>{reasons[key as keyof typeof reasons][language]}</dt><dd>{count}</dd>
            </div>)}</dl>
          </div>}
        </article>)}
      </div>
    </section>}
    <section className="space-y-3">
      <h3 className="text-base font-bold text-orange-300">{nl ? "Pitbezoeken" : "Pit visits"} · {nl ? "Groepen" : "Groups"}: {visits.length}</h3>
      <p>{nl ? "Alleen races. Deze aantallen zeggen niets over de beschikbaarheid van persoonlijk strategieadvies." : "Races only. These counts do not indicate whether personal strategy advice is available."}</p>
      {!pit.length ? <p>{nl ? "Geen bruikbare pitbezoeken." : "No eligible pit visits."}</p> : !visits.length && <p>{noMatch}</p>}
      <div className="grid gap-4 xl:grid-cols-2">
        {visits.map(r => <article key={`${r.car}:${r.trackId}`} className={panel}>
          <h4 className="font-bold text-white">{r.car} · {circuit} {r.trackId}</h4>
          <dl className="grid grid-cols-2 gap-3">
            <Metric label={nl ? "Bezoeken" : "Visits"} value={r.visits} />
            <Metric label={nl ? "Gekoppelde bezoeken" : "Paired visits"} value={r.paired} />
          </dl>
        </article>)}
      </div>
    </section>
  </>;
}
