import { useEffect, useId, useState } from "react";
import * as Select from "@radix-ui/react-select";
import { ChevronDown } from "lucide-react";
import { onlineManager, useQuery } from "@tanstack/react-query";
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
  const labelId = useId();
  const [diagnostics, setDiagnostics] = useState(false);
  const [context, setContext] = useState("");
  // A reconnect must not re-expose the last snapshot before access is checked again.
  const [{ online, generation }, setConnection] = useState({ online: onlineManager.isOnline(), generation: 0 });
  useEffect(() => onlineManager.subscribe(connected => {
    setConnection(previous => ({ online: connected, generation: previous.generation + 1 }));
  }), []);
  const query = useQuery({ queryKey: ["control-room", "intelligence", mount, generation], queryFn: loadReport,
    enabled: online,
    gcTime: 0, staleTime: 0, retry: false, refetchOnWindowFocus: true, refetchOnReconnect: false });
  const failed = !online || query.isPaused || query.isError;
  const data = failed || query.isFetching ? undefined : query.data;
  const generatedAt = data?.generatedAt;
  const [, tick] = useState(0);
  const run = generatedAt ? Date.parse(generatedAt) : NaN;
  const fresh = run <= Date.now() && Date.now() < run + MAX_AGE;
  useEffect(() => {
    if (!fresh) return;
    const timer = window.setTimeout(() => tick(n => n + 1), run + MAX_AGE - Date.now());
    return () => window.clearTimeout(timer);
  }, [run, fresh]);

  const rows = fresh && data ? data.rows : [];
  const comparisons = rows.filter(row => row.scored > 0);
  const selected = comparisons.find(row => contextKey(row) === context);
  const format = new Intl.NumberFormat(language, { maximumSignificantDigits: 5 });
  const button = "w-32 max-w-full rounded-lg border border-white/20 px-3 py-2 font-semibold text-white hover:bg-white/10 disabled:opacity-60";
  return <section data-no-translate lang={language} className="space-y-3 text-sm text-gray-300 [overflow-wrap:anywhere]">
    <div className="flex flex-wrap items-center gap-2">
      <button type="button" className={button} onClick={() => query.refetch()} disabled={!online || query.isFetching}>
        {nl ? "Vernieuwen" : "Refresh"}
      </button>
      <button type="button" className={`${button} aria-pressed:bg-white/10`} aria-pressed={diagnostics}
        disabled={!diagnostics && !rows.length && !data?.pit.length} onClick={() => setDiagnostics(!diagnostics)}>
        {nl ? "Diagnostiek" : "Diagnostics"}
      </button>
    </div>
    <ApiReliability />
    {failed && <p role="alert">{nl ? "Controleer je verbinding en toegang." : "Check your connection and access."}</p>}
    {diagnostics ? <Diagnostics rows={rows} pit={data?.pit ?? []} generatedAt={generatedAt ?? null} />
      : comparisons.length > 0 && <>
        <div className="max-w-lg">
          <label htmlFor={labelId}>{nl ? "Vergelijk voorspelfouten bij bandenslijtage" : "Compare tyre wear prediction errors"}</label>
          <Select.Root value={selected ? context : "none"} onValueChange={setContext}>
            <Select.Trigger id={labelId} className="mt-1 flex w-full items-center justify-between gap-2 rounded-lg border border-white/20 bg-[#10131b] p-2 text-left text-white focus-visible:ring-2">
              <Select.Value />
              <Select.Icon asChild><ChevronDown className="size-4 shrink-0" /></Select.Icon>
            </Select.Trigger>
            <Select.Portal>
              <Select.Content data-no-translate lang={language} position="popper" sideOffset={4}
                className="z-50 max-h-[var(--radix-select-content-available-height)] w-[var(--radix-select-trigger-width)] rounded-lg border border-white/20 bg-[#10131b] text-sm text-white [overflow-wrap:anywhere]">
                <Select.Viewport>
                  <ContextOption value="none">{nl ? "Kies auto, circuit en sessie" : "Choose car, track and session"}</ContextOption>
                  {comparisons.map(row => <ContextOption key={contextKey(row)} value={contextKey(row)}>
                    {row.car} <span className="inline-block">· {nl ? "Circuit" : "Track"} {row.trackId}</span>{" "}
                    <span className="inline-block">· {kinds[row.kind][language]}</span>
                  </ContextOption>)}
                </Select.Viewport>
              </Select.Content>
            </Select.Portal>
          </Select.Root>
        </div>
        {selected && <article className={`${panel} max-w-lg`}>
          <h2 className="font-semibold text-white">{nl ? "Gemiddelde absolute fout (procentpunt per ronde)" : "Mean absolute error (percentage points per lap)"}</h2>
          <dl className="grid grid-cols-2 gap-3">
            <Metric label="Model" value={format.format(selected.mae)} />
            <Metric label={nl ? "Referentie" : "Baseline"} value={format.format(selected.baselineMae)} />
          </dl>
        </article>}
      </>}
  </section>;
}

function ContextOption({ value, children }: { value: string; children: React.ReactNode }) {
  return <Select.Item value={value} className="cursor-pointer p-2 outline-none data-[state=checked]:text-orange-300 data-[highlighted]:bg-white/15">
    <Select.ItemText>{children}</Select.ItemText>
  </Select.Item>;
}

function contextKey(row: Snapshot["rows"][number]) {
  return `${row.car}:${row.trackId}:${row.kind}`;
}

function Metric({ label, value }: { label: string; value: string | number }) {
  return <div><dt className="text-xs">{label}</dt><dd className="mt-1 text-lg font-bold tabular-nums text-white">{value}</dd></div>;
}

function Diagnostics({ generatedAt, rows, pit }: Snapshot) {
  const { language } = useLanguage();
  const nl = language === "nl";
  const [car, setCar] = useState("");
  const [track, setTrack] = useState("");
  const [kind, setKind] = useState("");
  const groups = [...rows, ...pit];
  const cars = [...new Set(groups.map(r => r.car))].sort();
  const tracks = [...new Set(groups.map(r => r.trackId))].sort((a, b) => a - b);
  if (car && !cars.includes(car)) cars.push(car);
  if (track && !tracks.includes(Number(track))) tracks.push(Number(track));
  const matches = (r: { car: string; trackId: number }) => (!car || car === r.car) && (!track || track === String(r.trackId));
  const tyres = rows.filter(r => matches(r) && (!kind || r.kind === kind));
  const visits = pit.filter(matches);
  const all = nl ? "Alle" : "All";
  const circuit = nl ? "Circuit" : "Track";
  return <>
    {generatedAt && <p>{nl ? "Laatste bandenrapport" : "Last tyre report"}: <time dateTime={generatedAt}>{new Date(generatedAt).toLocaleString(language, { timeZone: "UTC" })} UTC</time></p>}
    {groups.length > 0 && <div className="grid gap-3 sm:grid-cols-3">
      <label className="min-w-0">{nl ? "Auto" : "Car"}<select className={select} value={car} onChange={e => setCar(e.target.value)}>
        <option value="">{all}</option>{cars.map(id => <option key={id} value={id}>{id}</option>)}
      </select></label>
      <label className="min-w-0">{circuit}<select className={select} value={track} onChange={e => setTrack(e.target.value)}>
        <option value="">{all}</option>{tracks.map(id => <option key={id} value={id}>{id}</option>)}
      </select></label>
      {rows.length > 0 && <label className="min-w-0">{nl ? "Sessietype" : "Session type"}<select className={select} value={kind} onChange={e => setKind(e.target.value)}>
        <option value="">{all}</option>{Object.entries(kinds).map(([id, name]) => <option key={id} value={id}>{name[language]}</option>)}
      </select></label>}
    </div>}
    {tyres.length > 0 && <section className="space-y-3">
      <h3 className="text-base font-bold text-orange-300">{nl ? "Bandenslijtage" : "Tyre wear"}</h3>
      <div className="grid gap-4 xl:grid-cols-2">
        {tyres.map(r => <article key={contextKey(r)} className={panel}>
          <h4 className="font-bold text-white">{r.car} · {circuit} {r.trackId} · {kinds[r.kind][language]}</h4>
          <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3">
            <Metric label={nl ? "Meetblokken" : "Blocks"} value={r.blocks} />
            <Metric label={nl ? "Schone ronden" : "Clean laps"} value={r.cleanLaps} />
            <Metric label={nl ? "Wielmetingen" : "Wheel samples"} value={r.wheelSamples} />
          </dl>
          <dl className="grid grid-cols-2 gap-3 border-t border-white/10 pt-3">
            <Metric label={nl ? "Uitgegeven" : "Issued"} value={r.issued} />
            <Metric label={nl ? "Getoetst" : "Scored"} value={r.scored} />
          </dl>
          {Object.keys(r.rejected).length > 0 && <div className="border-t border-white/10 pt-3">
            <p className="font-semibold text-amber-200">{nl ? "Redenen voor afwijzing" : "Rejection reasons"}</p>
            <dl>{Object.entries(r.rejected).map(([key, count]) => <div key={key} className="flex justify-between gap-2">
              <dt>{reasons[key as keyof typeof reasons][language]}</dt><dd>{count}</dd>
            </div>)}</dl>
          </div>}
        </article>)}
      </div>
    </section>}
    {visits.length > 0 && <section className="space-y-3">
      <h3 className="text-base font-bold text-orange-300">{nl ? "Pitbezoeken · races" : "Pit visits · races"}</h3>
      <div className="grid gap-4 xl:grid-cols-2">
        {visits.map(r => <article key={`${r.car}:${r.trackId}`} className={panel}>
          <h4 className="font-bold text-white">{r.car} · {circuit} {r.trackId}</h4>
          <dl className="grid grid-cols-2 gap-3">
            <Metric label={nl ? "Bezoeken" : "Visits"} value={r.visits} />
            <Metric label={nl ? "Gekoppelde bezoeken" : "Paired visits"} value={r.paired} />
          </dl>
        </article>)}
      </div>
    </section>}
  </>;
}