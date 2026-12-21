import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { DecisionBand } from "@/features/endurance/pitwall/DecisionBand";
import { PitwallDashboard } from "@/features/endurance/pitwall/PitwallDashboard";
import { RaceTelemetryStrip } from "@/features/endurance/pitwall/RaceTelemetryStrip";
import { advise, buildStrategySnapshot } from "@/features/endurance/pitwall/strategy";
import { epoch, frame } from "./pitwallReplay";

afterEach(cleanup);

function dashboard(time: number, litres: number, state = "racing", live = true) {
  const sample = frame(8, time, time, litres).v3_normalized;
  const v3 = { ...sample, session: { ...sample.session, sessionType: "Race", sessionState: state } };
  const advice = advise(buildStrategySnapshot({ strategy: null, v3, nowMs: epoch + time,
    averageLapSeconds: 90, fuelPerLapSamples: [3, 3, 3, 3, 3] }));
  return <div data-pitwall-mode="endurance">
    <PitwallDashboard kpi={<RaceTelemetryStrip v3={v3} live={live} />}
      decision={<DecisionBand advice={advice} live={live} capturedAt={v3.capturedAt} />}
      track={null} timing={null} panels={[]} />
  </div>;
}

it("withdraws the call through a gap, restores only fresh advice and retires it at the flag", () => {
  const { container, rerender } = render(dashboard(0, 12));
  const band = () => container.querySelector<HTMLElement>("[data-pitwall-decision-band]");
  const kpi = container.querySelector("[data-pitwall-kpi]");
  const initial = band()!;
  expect(screen.getByRole("status")).toHaveTextContent(/PIT OVER/);
  expect(initial.querySelector("[data-pitwall-call-fuel]")).toBeNull();
  initial.scrollIntoView = vi.fn();
  expect(initial).not.toHaveFocus();
  fireEvent.click(screen.getByRole("button", { name: "Pitadvies ↓" }));
  expect(initial).toHaveFocus();
  expect(initial.scrollIntoView).toHaveBeenCalledWith({ block: "start" });

  rerender(dashboard(0, 12, "racing", false));
  expect(band()).toBeNull();
  expect(container).not.toHaveTextContent(/GEEN ADVIES|PIT OVER/);
  expect(container.querySelector("[data-pitwall-kpi]")).toBe(kpi);
  rerender(dashboard(15000, 80));
  expect(screen.getByRole("status")).toHaveTextContent(/^BLIJF BUITEN$/);
  expect(band()!.querySelector("[data-pitwall-call-fuel]")).toBeNull();
  for (const state of ["checkered", "cool_down"]) {
    rerender(dashboard(16000, 80, state));
    expect(band()).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
    expect(container.querySelector("[data-pitwall-kpi]")).toBe(kpi);
    expect(container).not.toHaveTextContent(/BLIJF BUITEN|GEEN ADVIES/);
  }
});
