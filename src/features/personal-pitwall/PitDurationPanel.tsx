import { useContext, useEffect, useState } from "react";
import { onlineManager } from "@tanstack/react-query";
import { LanguageContext } from "@/i18n/languageContextCore";
import { formatPitDuration, type PersonalPitFeed, type PersonalPitVisit } from "./pitVisits";

interface Props {
  deviceId: string | null;
  enabled: boolean;
  /** Owner- of beheerderlezer; de RPC bewaakt de toegang. */
  load: (deviceId: string) => Promise<PersonalPitFeed>;
  pollMs?: number;
  contextKey?: string | null;
}

/** Wissel de lezer vóór de eerste render van een ander apparaat of een andere sessie. */
export function PitDurationPanel({ deviceId, enabled, load, pollMs = 5_000, contextKey }: Props) {
  if (!enabled || !deviceId) return null;
  return <SessionStop key={JSON.stringify([deviceId, contextKey])} deviceId={deviceId} load={load} pollMs={pollMs} />;
}

function SessionStop({ deviceId, load, pollMs }: { deviceId: string; load: Props["load"]; pollMs: number }) {
  const en = useContext(LanguageContext)?.language === "en";
  const [visit, setVisit] = useState<PersonalPitVisit | null>(null);

  useEffect(() => {
    let issued = 0;
    let settled = 0;
    let interval: number | undefined;
    let expiry: number | undefined;

    const run = async () => {
      const id = ++issued;
      const started = Date.now();
      let next: PersonalPitVisit | null = null;
      try {
        const feed = await load(deviceId);
        if (feed.available) next = feed.visits[0] ?? null;
      } catch {
        // Ook een weigering is een uitkomst: trek de vorige meting in.
      }
      if (id <= settled) return;
      settled = id;
      window.clearTimeout(expiry);
      const elapsed = Date.now() - started;
      if (!next || !Number.isFinite(next.pitLaneSeconds) || next.pitLaneSeconds < 5 || next.pitLaneSeconds > 900 ||
          elapsed < 0 || elapsed >= 2 * pollMs) {
        setVisit(null);
        return;
      }
      setVisit(next);
      expiry = window.setTimeout(() => setVisit(null), 2 * pollMs - elapsed);
    };
    const stop = () => {
      settled = issued;
      window.clearInterval(interval);
      window.clearTimeout(expiry);
      interval = undefined;
    };
    const sync = () => {
      if (!onlineManager.isOnline() || navigator.onLine === false) {
        stop();
        setVisit(null);
      } else if (interval === undefined) {
        void run();
        interval = window.setInterval(run, pollMs);
      }
    };
    const unsubscribe = onlineManager.subscribe(sync);
    window.addEventListener("online", sync);
    sync();
    return () => {
      stop();
      unsubscribe();
      window.removeEventListener("online", sync);
    };
  }, [deviceId, load, pollMs]);

  if (!visit) return null;
  return (
    <dl data-pit-visit={visit.visitKey} data-pit-source={visit.source} data-pit-benchmark="gross"
      className="flex flex-wrap items-baseline gap-x-2 px-2 py-1 text-xs text-slate-300">
      <dt>{en ? "Last stop this session · pit lane (gross)" : "Laatste stop deze sessie · pitstraat (bruto)"}</dt>
      <dd className="whitespace-nowrap font-mono font-bold text-white" data-pit-duration={visit.pitLaneSeconds}>
        {formatPitDuration(visit.pitLaneSeconds)}
      </dd>
    </dl>
  );
}
