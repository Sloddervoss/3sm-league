import type { PitwallStrategyRow, PitwallPositionData, PitwallPaceData, PitwallPlannedStint } from "./pitwallHelpers";
interface Props {
  strategy: PitwallStrategyRow | null;
  position: PitwallPositionData | null;
  pace: PitwallPaceData | null;
  plannedStints: PitwallPlannedStint[];
  nextDriverName: string | null;
}

export const StrategyForecast = ({ strategy, position, plannedStints, nextDriverName }: Props) => {
  if (!strategy) {
    return <PanelShell title="FORECAST"><p className="text-xs text-gray-500">Geen data</p></PanelShell>;
  }

  const isLowData = strategy.strategy_status === "low_sample";
  const isInsufficient = strategy.strategy_status === "insufficient_data";
  const nextStint = plannedStints.find((s) => s.status === "draft");

  return (
    <PanelShell title="FORECAST">
      {/* HUIDIG — compact inline */}
      <div className="mb-2">
        <div className="text-[10px] font-bold uppercase tracking-wider text-gray-600 mb-1">HUIDIG</div>
        <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-xs">
          <span className="text-gray-500">Pos <span className="font-bold text-white">
            {position?.overallPosition != null ? `P${position.overallPosition}${position.classPosition != null ? `/K${position.classPosition}` : ""}` : "—"}
          </span></span>
        </div>
      </div>
      {nextDriverName && <p className="text-xs text-gray-400">Geplande wissel: {nextDriverName}</p>}
      {/* DAARNA */}
      {nextStint && !isLowData && !isInsufficient && (
        <div className="mb-2">
          <div className="text-[10px] font-bold uppercase tracking-wider text-gray-600 mb-1">PLANNING</div>
          <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-xs">
            <span className="text-gray-500">Coureur <span className="font-bold text-gray-300">{nextStint.driver_id}</span></span>
            <span className="text-gray-500">Stint <span className="font-bold text-white">{nextStint.expected_laps}r</span></span>
            {nextStint.tyre_change && <span className="text-gray-500">Banden <span className="font-bold text-orange-400">wissel gepland</span></span>}
          </div>
        </div>
      )}

    </PanelShell>
  );
};

const PanelShell = ({ title, children }: { title: string; children: React.ReactNode }) => (
  <div className="rounded-xl border border-[#1D2431] bg-[#0B0D11] p-3.5">
    <div className="text-[10px] font-black uppercase tracking-widest text-gray-400 mb-2">{title}</div>
    {children}
  </div>
);