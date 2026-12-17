import { useEffect, useId, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronDown } from "lucide-react";
import { useLanguage } from "@/i18n/useLanguage";
import { loadApiReliability, periods, sources, type ApiSnapshot } from "./apiReliabilitySnapshot";

const MAX_AGE = 120_000;
const POLL = 30_000;
const card = "min-w-0 rounded-xl border border-white/10 bg-black/20 p-3";
const grid = "grid gap-2 md:grid-cols-3";
const heading = "font-semibold text-white";
const warning = "text-amber-200";

export function ApiReliability() {
  const nl = useLanguage().language === "nl";
  const title = nl ? "API-betrouwbaarheid" : "API reliability";
  const [open, setOpen] = useState(false);
  return <section aria-label={title} className="min-w-0 rounded-2xl border border-white/10 bg-white/[0.03]">
    <h2><button type="button" aria-expanded={open} onClick={() => setOpen(!open)}
      className="flex w-full items-center justify-between gap-2 rounded-2xl p-4 text-left font-heading text-xl font-black text-white hover:bg-white/5">
      {title}<ChevronDown aria-hidden className={open ? "rotate-180" : ""} />
    </button></h2>
    {open && <ApiReport nl={nl} />}
  </section>;
}

function ApiReport({ nl }: { nl: boolean }) {
  const mount = useId();
  const query = useQuery({ queryKey: ["control-room", "api-reliability", mount], queryFn: loadApiReliability,
    gcTime: 0, retry: false, refetchInterval: POLL, refetchOnWindowFocus: true });
  return <div className="space-y-4 px-4 pb-4 tabular-nums">
    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
      {nl ? "Automatisch vernieuwen elke 30 seconden" : "Automatic refresh every 30 seconds"}
      <button type="button" className="rounded-lg border border-white/20 px-3 py-2 text-white hover:bg-white/10 disabled:opacity-60"
        onClick={() => query.refetch()} disabled={query.isFetching}>{nl ? "API vernieuwen" : "Refresh API"}</button>
    </div>
    {query.isError || query.isPaused ? <p role="alert" className={warning}>{nl
      ? "API-rapport niet beschikbaar. Controleer je verbinding en toegang."
      : "API report unavailable. Check your connection and access."}</p>
      : query.isPending ? <p role="status">{nl ? "API-metingen laden…" : "Loading API checks…"}</p>
      : !query.data ? <p role="status">{nl ? "Nog geen API-metingen ontvangen." : "No API readings received yet."}</p>
      : <Readings data={query.data} nl={nl} />}
  </div>;
}

function Readings({ data, nl }: { data: ApiSnapshot; nl: boolean }) {
  const [, tick] = useState(0);
  const at = Date.parse(data.at);
  const age = Date.now() - at;
  const fresh = age >= 0 && age <= MAX_AGE;
  useEffect(() => {
    if (!fresh) return;
    const timer = window.setTimeout(() => tick(n => n + 1), at + MAX_AGE + 1 - Date.now());
    return () => window.clearTimeout(timer);
  }, [at, fresh]);

  const names = { lan: "LAN", public: nl ? "Publiek" : "Public", external: nl ? "Extern" : "External",
    tunnel: "Tunnel", replica: "Replica" };
  const unknown = nl ? "Onbekend" : "Unknown";
  const locale = nl ? "nl-NL" : "en-GB";
  const number = new Intl.NumberFormat(locale);
  const percent = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 4 });
  const ms = (n: number | null) => n === null ? "—" : `${number.format(n)} ms`;
  const time = (iso: string) => <time dateTime={iso}>{new Date(iso).toLocaleString(locale, { timeZone: "UTC" })} UTC</time>;
  const causes = new Map(Object.entries({ dns: "DNS", tls: "TLS", http: "HTTP", timeout: nl ? "Time-out" : "Timeout",
    connect: nl ? "Verbinding" : "Connection", body: nl ? "Ongeldige inhoud" : "Invalid body", unknown }));

  return <>
    <div role="status">
      <p>{nl ? "Laatste meting" : "Last reading"}: {time(data.at)}</p>
      {!fresh && <p className={warning}>{age < 0
        ? (nl ? "Tijdstip in de toekomst. Controleer de klok." : "Future timestamp. Check the clock.")
        : (nl ? "Verouderd (> 120 s). Actuele status onbekend; hieronder alleen historie."
          : "Stale (> 120 s). Current status unknown; historical data only.")}</p>}
    </div>
    {fresh && <>
      <div className={grid}>{sources.map(source => {
        const check = data[source];
        return <article key={source} className={card}>
          <h3 className={heading}>{names[source]}</h3>
          <strong className={!check ? "text-gray-300" : check.ok ? "text-emerald-300" : "text-rose-300"}>
            {!check ? unknown : check.ok ? (nl ? "Bereikbaar" : "Reachable") : (nl ? "Mislukt" : "Failed")}
          </strong>
          {check && <>
            <p>{ms(check.ms)}{check.status !== null && ` · HTTP ${check.status}`}</p>
            <p className="text-xs">DNS {ms(check.dnsMs)} · TLS {ms(check.tlsMs)}</p>
            {check.error && <p className={warning}>{causes.get(check.error)}</p>}
          </>}
        </article>;
      })}</div>
      <div className="flex flex-wrap gap-x-6 gap-y-2">
        {(["tunnel", "replica"] as const).map(key => <p key={key}>{names[key]} · {nl ? "verbindingen" : "connections"}: {" "}
          <strong className={data[key] === 0 ? warning : heading}>{data[key] ?? unknown}</strong></p>)}
      </div>
    </>}
    <div className="space-y-2">
      <h3 className={heading}>{nl ? "Beschikbaarheid en meetdekking" : "Availability and coverage"}</h3>
      <p className="text-xs">{nl
        ? "Alleen gemeten controles tellen mee. Ontbrekende metingen zijn geen uitval. LAN en publiek: elke 30 s. Extern: eigen interval."
        : "Only observed checks count. Missing readings are not downtime. LAN and public: every 30 s. External: independent interval."}</p>
      <div className={grid}>{sources.map(source => <div key={source} className={card}>
        <h4 className={heading}>{names[source]}</h4>
        {periods.map(days => {
          const row = data.windows.find(w => w.source === source && w.days === days);
          return <div key={days} className="mt-2 border-t border-white/10 pt-2">
            <div className="flex flex-wrap justify-between gap-1">
              {days === 1 ? (nl ? "24 uur" : "24 hours") : `${days} ${nl ? "dagen" : "days"}`}
              <strong>{row?.samples ? percent.format(row.ok / row.samples) : unknown}</strong>
            </div>
            {row && <p className="text-xs">{nl ? "Metingen" : "Checks"}: {number.format(row.samples)}
              {source !== "external" && ` / ${number.format(days * 86400000 / POLL)}`}</p>}
            {!!row?.samples && <p className="text-xs">{number.format(row.ok)} OK · P95 <span>{ms(row.p95Ms)}</span></p>}
          </div>;
        })}
      </div>)}</div>
    </div>
    <div className="grid gap-3 lg:grid-cols-2">
      <div className={card}>
        <h3 className={heading}>{nl ? "Incidenten" : "Incidents"}</h3>
        {!data.incidents.length && <p>{nl ? "Geen incidenten gemeld." : "No incidents reported."}</p>}
        <ul className="max-h-72 divide-y divide-white/10 overflow-y-auto">
          {data.incidents.map(({ source, start, end, cause }, index) => <li key={`${source}:${start}:${index}`} className="py-2">
            <strong className={end ? heading : warning}>{end ? (nl ? "Hersteld" : "Resolved") : fresh ? "Open" : (nl ? "Laatst open" : "Last seen open")}</strong>
            {` · ${names[source]} · ${causes.get(cause) ?? cause}`}
            <p className="text-xs">{time(start)}{end && <> → {time(end)}</>}</p>
          </li>)}
        </ul>
      </div>
      <div className={card}>
        <h3 className={heading}>{nl ? "SimHub · HTTP-codes" : "SimHub · HTTP codes"}</h3>
        <p className="text-xs">{data.simhubSince ? <>{nl ? "Vanaf" : "Since"} {time(data.simhubSince)}</> : unknown} · max. 24 h</p>
        {!data.simhub.length && data.simhubSince && <p>{nl ? "Geen codes gemeld." : "No codes reported."}</p>}
        <ul className="max-h-72 divide-y divide-white/10 overflow-y-auto">
          {data.simhub.map(({ endpoint, status, count }) => <li key={`${endpoint}:${status}`} className="flex flex-wrap gap-2 py-2">
            <span className="mr-auto">{endpoint}</span><span className={status >= 400 ? warning : heading}>HTTP {status}</span>
            <strong>{number.format(count)}×</strong>
          </li>)}
        </ul>
      </div>
    </div>
  </>;
}
