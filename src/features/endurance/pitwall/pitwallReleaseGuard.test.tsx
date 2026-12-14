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
