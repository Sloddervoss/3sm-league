import { useContext, useSyncExternalStore } from "react";
import { onlineManager } from "@tanstack/react-query";
import { LanguageContext } from "@/i18n/languageContextCore";
import { useLearnedPitLoss } from "./useLearnedPitLoss";
import type { PitLossScope } from "./strategy/learnedPitLoss";

function subscribe(notify: () => void) {
  const unsubscribe = onlineManager.subscribe(notify);
  // Query assumes online at startup; the first recovery may not change its state.
  window.addEventListener("online", notify);
  return () => {
    window.removeEventListener("online", notify);
    unsubscribe();
  };
}
const isOnline = () => onlineManager.isOnline() && navigator.onLine !== false;

export function PersonalPitLoss({ scope }: { scope: PitLossScope | null }) {
  // Unmount the observer on disconnect: even an in-flight reply belongs to the old connection.
  const online = useSyncExternalStore(subscribe, isOnline, () => false);
  return online && scope ? <Measurements key={JSON.stringify(scope)} scope={scope} /> : null;
}

function Measurements({ scope }: { scope: PitLossScope }) {
  const en = useContext(LanguageContext)?.language === "en";
  const data = useLearnedPitLoss(scope);
  if (!data || (data.lastLaneSeconds === null && data.lossSeconds === null)) return null;

  const duration = (seconds: number) => `${en ? seconds.toFixed(1) : seconds.toFixed(1).replace(".", ",")} s`;
  return (
    <dl data-personal-pit-loss="true" className="flex flex-wrap gap-x-4 gap-y-1 px-2 py-1 text-xs text-slate-300 tabular-nums">
      {data.lastLaneSeconds !== null && (
        <div className="flex gap-1">
          <dt>{en ? "Pit lane" : "Pitstraat"}</dt>
          <dd className="whitespace-nowrap font-bold text-white">{duration(data.lastLaneSeconds)}</dd>
        </div>
      )}
      {data.lastStandingSeconds !== null && (
        <div className="flex gap-1">
          <dt>{en ? "Stationary" : "Stilstand"}</dt>
          <dd className="whitespace-nowrap font-bold text-white">{duration(data.lastStandingSeconds)}</dd>
        </div>
      )}
      {data.lossSeconds !== null && (
        <div className="flex gap-1">
          <dt>{en ? "Net pit loss" : "Netto pitverlies"}</dt>
          <dd className="whitespace-nowrap font-bold text-emerald-300" data-learned-pit-loss={data.lossSeconds}>
            ≈ <span>{duration(data.lossSeconds)}</span>
          </dd>
        </div>
      )}
    </dl>
  );
}
