import {render} from "@testing-library/react";
import {expect, it} from "vitest";
import {PitStrategyBlock} from "./PitStrategyBlock";
import {StrategyForecast} from "./StrategyForecast";
import {FuelPanel} from "./FuelPanel";
import {PitwallPremiumView} from "./test-premium/PitwallPremiumView";
import {advise,buildStrategySnapshot} from "./strategy";
import type {PitwallStrategyRow} from "./pitwallHelpers";

const row = {strategy_status:"ready", current_fuel_litres:55.4, fuel_laps_remaining:1.2,
  fuel_per_lap_litres:3.12, race_fuel_per_lap_litres:3.08, fuel_to_add_litres:72,
  fuel_to_finish_litres:124.8, fuel_sufficient_to_finish:true, valid_fuel_sample_count:47} as PitwallStrategyRow;
it("keeps legacy stop commands out of expanded analysis",()=>{
  const {container} = render(<><PitStrategyBlock strategy={row} driverName={null}/>
    <StrategyForecast strategy={row} position={null} pace={null} plannedStints={[]} nextDriverName={null}/></>);
  expect(container.textContent).not.toMatch(/PIT DEZE RONDE|\+72|Banden wisselen|1[.,]2|55[.,]4/);
});
it("uses the decided window and lap on every route",()=>{
  const snap=buildStrategySnapshot({strategy:row,v3:{capturedAt:new Date().toISOString(),fuel:{fuelLitres:31}},plannedLaps:40});
  const advice=advise(snap);
  const stale={...row,last_completed_laps:99};
  const {container}=render(<FuelPanel strategy={stale} advice={{...advice,window:{earliestLap:18,latestLap:27} as typeof advice.window}} currentLitres={31}/>);
  expect(container.textContent).toContain("nu R");
  expect(container.textContent).not.toContain("R99");
});
it("uses only current advice, not a stale or contradictory row",()=>{
  const advice=advise(buildStrategySnapshot({strategy:row,v3:{capturedAt:new Date().toISOString(),fuel:{fuelLitres:31}},plannedLaps:40}));
  const {container}=render(<FuelPanel strategy={row} advice={advice} currentLitres={31}/>);
  expect(container.textContent).toContain("31.0L");
  expect(container.textContent).not.toMatch(/124[.,]8|55[.,]4|1[.,]2 ronden|3[.,]120|Tanken|Alleen tankinhoud/);
  expect(container.textContent).toContain("3.080");
});