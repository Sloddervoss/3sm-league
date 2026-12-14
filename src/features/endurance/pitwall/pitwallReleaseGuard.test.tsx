import { cleanup, render, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { usePitwallStrategy } from "./usePitwallStrategy";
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
  expect(container).toHaveTextContent("Nu: Alex");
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

it("recognises the own finish even when the last fuel sample is missing", () => {
  const {result} = renderHook(() => usePitwallStrategy({strategy:null,nowMs,
    v3:{...v3,fuel:{},session:{sessionState:"checkered"},track:{onPitRoad:true}}}));
  expect(result.current).toMatchObject({decision:"NO_ADVICE",reasonCode:"race_finished",fuelToAddLitres:null});
});
