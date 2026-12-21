import { cleanup, render, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { usePitwallStrategy } from "./usePitwallStrategy";
import { parseTyreEstimate } from "./strategy/tyreGrade";
import { DecisionBand } from "./DecisionBand";
import type { V3Normalized } from "./pitwallHelpers";

afterEach(() => { cleanup(); vi.unstubAllEnvs(); });

const nowMs = Date.parse("2026-01-01T10:00:00Z");
const v3 = {
  capturedAt: new Date(nowMs).toISOString(), transportSessionId: "one",
  identity: { currentDriverId: "12345", carId: "1321", trackId: 42 },
  fuel: { fuelLitres: 50, fuelPerLapLitres: 3, fuelCapacityLitres: 100 },
  timing: { completedLaps: 5 }, session: { sessionTimeRemainingSeconds: 3600 },
} as unknown as V3Normalized;

it("withdraws the call, not the live driver or measured fuel, in a recovery build", () => {
  vi.stubEnv("VITE_PITWALL_ADVICE", "off");
  const { result, rerender } = renderHook((time: number) => usePitwallStrategy({ v3, strategy: null, nowMs: time }), { initialProps: nowMs });
  expect(result.current).toMatchObject({ decision: "NO_ADVICE", reasonCode: "advice_disabled", fuelToAddLitres: null,
    lapsUntilPit: null, stopProjection: null, tyres: null, fuel: { tankLitres: 50 } });
  const { container } = render(<DecisionBand live currentDriver="Alex" advice={result.current} />);
  expect(container).toHaveTextContent("Advies tijdelijk uitgeschakeld");
  expect(container.querySelector("[data-pitwall-decision-band]")).toBeNull();
  expect(container).not.toHaveTextContent(/PIT OVER|BLIJF BUITEN|bijtanken/i);
  rerender(nowMs + 9000);
  expect(result.current.reasonCode).toBe("stale_telemetry");
});

it("keeps the ordinary live path enabled by default", () => {
  vi.stubEnv("VITE_PITWALL_ADVICE", undefined);
  const { result } = renderHook(() => usePitwallStrategy({ v3, strategy: null, nowMs }));
  expect(result.current.decision).toBe("PIT_IN_LAPS");
});

it("keeps repair and tank readings through service but releases the next call only at exit", () => {
  const {result,rerender} = renderHook(({pit,tank}) => usePitwallStrategy({strategy:null,nowMs,
    v3:{...v3,track:{onPitRoad:pit},fuel:{...v3.fuel,fuelLitres:tank},pitService:{requiredRepairSeconds:42}}}),
    {initialProps:{pit:false,tank:4}});
  expect(result.current.decision).toBe("PIT_THIS_LAP");
  for (const tank of [4,100,16]) {
    rerender({pit:true,tank});
    expect(result.current).toMatchObject({decision:"NO_ADVICE",reasonCode:"pit_lane",fuel:{tankLitres:tank},
      inBox:{repair:"mandatory",repairSeconds:42}, window:null,stopProjection:null,fuelToAddLitres:null});
  }
  rerender({pit:false,tank:16});
  expect(result.current).toMatchObject({decision:"PIT_IN_LAPS",inBox:null,lapsUntilPit:3});
});

it("does not turn last-available percentages into a tyre command or move the fuel stop", () => {
  const {result,rerender} = renderHook((lap:number) => {
    const wheel = {wearPercent:12-lap};
    const vehicle = {tyreDataMode:"last_available",frontLeft:wheel,frontRight:wheel,rearLeft:wheel,rearRight:wheel};
    return usePitwallStrategy({strategy:null,nowMs,v3:{...v3,timing:{completedLaps:lap},
      vehicle:vehicle as unknown as V3Normalized["vehicle"]}});
  },{initialProps:1});
  for(let n=2;n<=10;n++) rerender(n);
  expect(result.current).toMatchObject({decision:"PIT_IN_LAPS",lapsUntilPit:15,binding:"fuel",tyres:{action:"NO_ADVICE"}});
});

it("does not claim zero laps on a physical set without tyre evidence", () => {
  const {result} = renderHook(() => usePitwallStrategy({strategy:null,nowMs,v3}));
  const {container} = render(<DecisionBand live advice={result.current} />);
  expect(container).not.toHaveTextContent("0 rondes op deze set");
  expect(container).not.toHaveTextContent("te weinig metingen op deze set");
  expect(container).toHaveTextContent("PIT OVER 15 RONDES · Brandstof · Schatting");
});

it("keeps V1 server wear descriptive: a grade and one corner cannot advance the stop", () => {
  const tyreEstimate = parseTyreEstimate({grade:"A", sigma_laps:1, estimate:{weakest:"fl",
    per_corner:{fl:{value:42, rate_per_lap:-1, laps_to_threshold:2}}}});
  expect(tyreEstimate).toMatchObject({source:"server",grade:"A",restPct:42,lapsToThreshold:2});
  const {result} = renderHook(() => usePitwallStrategy({strategy:null,nowMs,v3,tyreEstimate}));
  expect(result.current).toMatchObject({decision:"PIT_IN_LAPS",lapsUntilPit:15,binding:"fuel",
    tyreFuel:{tyres:{laps:null,range:null}},tyres:{action:"NO_ADVICE"}});
  const {container} = render(<DecisionBand live advice={result.current} />);
  expect(container).not.toHaveTextContent(/geen advies · experimenteel bereik/i);
  expect(container).toHaveTextContent("PIT OVER 15 RONDES · Brandstof · Schatting");
  expect(container).not.toHaveTextContent(/1–3 rondes|PIT OVER 2 RONDES/);
});

it("distinguishes a session flag from the end of our own race and keeps the tank visible", () => {
  const {result,rerender} = renderHook((sessionState:string) => usePitwallStrategy({strategy:null,nowMs,
    plannedLaps:23,v3:{...v3,session:{sessionState,sessionTimeRemainingSeconds:0},timing:{completedLaps:21}}}),
    {initialProps:"checkered"});
  expect(result.current).toMatchObject({decision:"NO_ADVICE",reasonCode:"finish_pending",fuel:{tankLitres:50},
    fuelToAddLitres:null, lapsToFinish:null, stopProjection:null, tyres:null, finish:{finished:false}});
  rerender("cool_down");
  expect(result.current).toMatchObject({decision:"NO_ADVICE",reasonCode:"race_finished",finish:{finished:true}});
});

it("recognises the own finish even when the last fuel sample is missing", () => {
  const {result} = renderHook(() => usePitwallStrategy({strategy:null,nowMs,
    v3:{...v3,fuel:{},session:{sessionState:"cool_down"},track:{onPitRoad:true}}}));
  expect(result.current).toMatchObject({decision:"NO_ADVICE",reasonCode:"race_finished",fuelToAddLitres:null});
});
