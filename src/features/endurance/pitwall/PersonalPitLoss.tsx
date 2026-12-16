import { useContext } from "react";
import { LanguageContext } from "@/i18n/languageContextCore";
import { PitPoolingToggle } from "./PitPoolingToggle";
import { useLearnedPitLoss } from "./useLearnedPitLoss";
import type { PitLossScope } from "./strategy/learnedPitLoss";

const duration = (seconds?: number | null) => seconds == null ? "—" : `${seconds.toFixed(1)} s`;

export function PersonalPitLoss({ scope, pooling = false }: { scope: PitLossScope | null; pooling?: boolean }) {
  return scope ? <Measurements key={JSON.stringify(scope)} scope={scope} pooling={pooling} /> : null;
}

function Measurements({ scope, pooling }: { scope: PitLossScope; pooling: boolean }) {
  const en = useContext(LanguageContext)?.language === "en";
  const data = useLearnedPitLoss(scope);
  const samples = data?.samples;
  return (
    <>
      <dl data-personal-pit-loss="true" className="flex flex-wrap gap-x-4 gap-y-1 px-2 py-1 text-[11px] text-slate-300 tabular-nums">
        <div className="flex gap-1">
          <dt>{en ? "Your last pit lane time (gross)" : "Je laatste pitstraattijd (bruto)"}</dt>
          <dd className="min-w-[7ch] font-bold text-white">{duration(data?.lastLaneSeconds)}</dd>
        </div>
        <div className="flex gap-1">
          <dt>{en ? "Of which stationary" : "Waarvan stilstand"}</dt>
          <dd className="min-w-[7ch] font-bold text-white">{duration(data?.lastStandingSeconds)}</dd>
        </div>
        <div className="flex gap-1">
          <dt>{en ? "Learned net pit loss" : "Geleerd netto pitverlies"}</dt>
          <dd className="min-w-[7ch] font-bold text-emerald-300" data-learned-pit-loss={data?.lossSeconds}>{duration(data?.lossSeconds)}</dd>
          <dd className="min-w-[9ch]">{samples == null ? "—" : `${samples} ${samples === 1 ? "stop" : "stops"}`}</dd>
        </div>
      </dl>
      {pooling && data?.source === "personal" && <PitPoolingToggle />}
    </>
  );
}
