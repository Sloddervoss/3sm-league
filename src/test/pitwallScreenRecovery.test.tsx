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
    <DecisionBand advice={advice} live={live} capturedAt={v3.capturedAt} />
    <PitwallDashboard kpi={<RaceTelemetryStrip v3={v3} live={live} />}
      track={null} timing={null} panels={[]} />
  </div>;
}

it("withdraws the call through a gap, restores only fresh advice and retires it at the flag", () => {
  const { container, rerender } = render(dashboard(0, 12));
  const band = container.querySelector<HTMLElement>("[data-pitwall-decision-band]")!;
  const status = screen.getByRole("status");
  const fuel = () => band.querySelector("[data-pitwall-call-fuel]");
  expect(status).toHaveTextContent(/PIT OVER/);
  expect(fuel()).toBeInTheDocument();
  rerender(dashboard(0, 12, "racing", false));
  expect(status).toHaveTextContent("GEEN ADVIES");
  expect(fuel()).toBeNull();
  band.scrollIntoView = vi.fn();
  expect(band).not.toHaveFocus();
  fireEvent.click(screen.getByRole("button", { name: "Pitadvies ↑" }));
  expect(band).toHaveFocus();
  expect(band.scrollIntoView).toHaveBeenCalledWith({ block: "start" });

  rerender(dashboard(15000, 80));
  expect(status).toHaveTextContent("BLIJF BUITEN");
  expect(fuel()).toBeInTheDocument();
  for (const state of ["checkered", "cool_down"]) {
    rerender(dashboard(16000, 80, state));
    expect(screen.getByRole("status")).toBe(status);
    expect(status).toHaveTextContent("GEEN ADVIES");
    expect(fuel()).toBeNull();
    expect(band).toHaveTextContent(state === "checkered" ? "Eigen finish nog niet bevestigd" : "de race is voorbij");
  }
});
