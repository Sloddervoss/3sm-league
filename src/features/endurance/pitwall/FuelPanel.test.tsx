import { render } from "@testing-library/react";
import { expect, it } from "vitest";
import { LanguageContext } from "@/i18n/languageContextCore";
import { FuelPanel } from "./FuelPanel";
import { deviceStrategyRow } from "./devicePitwallAdapters";
import { advise, withoutLiveTelemetry } from "./strategy";

const strategy = deviceStrategyRow({ fuel: { fuelLitres: 55.4 } });
const snapshot = {
  raceClockSeconds: 600, lapsCompleted: 10, currentLapSeconds: 90, fuelLitres: 12.1,
  tankCapacityLitres: 33, plannedLaps: 30, plannedDurationMinutes: null,
  fuelPerLapSamples: [2.2, 2.2, 2.2, 2.2], fuelPerLapPrior: null,
  sampleAgeSeconds: 1, pitLaneSeconds: 25, secondsPerLitre: 1, tyreSeconds: 30,
};

it("retains measured zero without an advice placeholder or consumption explanation", () => {
  const advice = advise({ ...snapshot, fuelLitres: 0, fuelPerLapSamples: [] });
  expect(advice.reasonCode).toBe("no_consumption");
  const { container } = render(<FuelPanel strategy={strategy} advice={advice} />);
  expect(container).toHaveTextContent("0.0L");
  expect(container.textContent).not.toMatch(/Geen advies|nog geen betrouwbaar|55\.4L|Pitwindow|L\/ronde/);
  expect(container.querySelector("[data-pitwall-fuel-basis]")).toBeNull();
});

it("withdraws stale values and never substitutes the row for a missing reading", () => {
  const advice = advise(snapshot);
  const { container, rerender } = render(<FuelPanel strategy={strategy} advice={advice} />);
  expect(container).toHaveTextContent("12.1L");
  expect(container).toHaveTextContent("2.200 L/ronde");
  expect(container).toHaveTextContent("L tekort");
  expect(container).not.toHaveTextContent(/Adviesbasis|55\.4L|Tanken/);
  for (const off of [withoutLiveTelemetry(advice), advise({ ...snapshot, fuelLitres: null })]) {
    rerender(<FuelPanel strategy={strategy} advice={off} currentLitres={55.4} />);
    expect(container.textContent).not.toMatch(/12\.1L|55\.4L|Geen advies|Geen live telemetrie|L tekort|Pitwindow/);
  }
});

it.each(["nl", "en"] as const)("keeps service and finish signals distinct in %s", language => {
  const panel = (advice: ReturnType<typeof advise>) => (
    <LanguageContext.Provider value={{ language, setLanguage: () => {}, toggleLanguage: () => {}, t: x => x }}>
      <FuelPanel strategy={strategy} advice={advice} />
    </LanguageContext.Provider>
  );
  const { container, rerender } = render(panel(advise({ ...snapshot, onPitRoad: true })));
  expect(container).toHaveTextContent("12.1L");
  expect(container).toHaveTextContent(language === "en" ? "Pit lane fuel level" : "Tankstand tijdens de stop");
  expect(container.textContent).not.toMatch(/advies|advice|Pitwindow|L tekort/i);
  rerender(panel(advise({ ...snapshot, sessionState: "checkered", fuelLitres: null })));
  expect(container).toHaveTextContent(language === "en" ? "Own finish not yet confirmed" : "Eigen finish nog niet bevestigd");
  expect(container).not.toHaveTextContent("55.4L");
  rerender(panel(advise({ ...snapshot, lapsCompleted: 30 })));
  expect(container).toHaveTextContent(language === "en" ? "Finished" : "Finish bereikt");
  expect(container.textContent).not.toMatch(/advies|advice|Pitwindow|L tekort/i);
});
