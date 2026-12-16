import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { LanguageContext } from "@/i18n/languageContextCore";
import { buildStrategySnapshot } from "./strategy/snapshot";
import { RaceTelemetryStrip } from "./RaceTelemetryStrip";
import { deriveStandings, renderGap } from "./standings";
import { devicePosition, deviceStrategyRow } from "./devicePitwallAdapters";
import { telemetryState } from "./telemetryState";
import { FuelPanel } from "./FuelPanel";
import { advise } from "./strategy/advise";
import { fuelScenarios } from "./strategy/fuelScenarios";
import { fuelVariants } from "./strategy/fuelVariants";

const player = { id: "own", isPlayer: true, connected: true, position: 3, classPosition: 2 };
const opponents = [player, { id: "ahead", position: 2, gapToPlayerSeconds: -1 }];

it("uses the same player position in timing, the strip and the device adapter", () => {
  const frame = { opponents, session: { sessionTimeRemainingSeconds: 0 } };
  const { rerender } = render(<RaceTelemetryStrip live v3={frame} />);
  expect(screen.getByText("0:00")).toBeTruthy();
  expect(screen.getByText("P3")).toBeTruthy();
  expect(screen.getByText("K2")).toBeTruthy();
  const position = { overallPosition: 3, classPosition: 2 };
  expect(devicePosition(frame)).toMatchObject(position);
  const standings = deriveStandings(frame);
  expect(standings).toMatchObject(position);
  expect(renderGap(standings.ahead)).toBe("-1.0s");
  rerender(<RaceTelemetryStrip live={false} v3={frame} />);
  expect(screen.queryByText("P3")).toBeNull();
});

it("keeps direct position authoritative and does not mix conflicting ranks", () => {
  const frame = { opponents, position: { position: 1 } };
  const table = deriveStandings(frame);
  expect(table.overallPosition).toBe(1);
  expect(table.classPosition).toBeNull();
  expect(table.ahead).toBeNull();
  expect(table.rows.find(row => row.isPlayer)?.position).toBe(1);
});

it("does not assign P1 twice or reverse a gap when the player moves to P1", () => {
  const table = deriveStandings({ position: { position: 1 }, opponents: [...opponents, { id: "first", position: 1 }] });
  expect(table.rows.filter(r => r.position === 1).map(r => r.id)).toEqual([player.id]);
  expect(table.behind).toBeNull();
  expect(table.rows.find(r => r.id === "ahead")?.gapToPlayerSeconds).toBeNull();
});

it("withholds both neighbours when a direct rank contradicts the player row", () => {
  const table = deriveStandings({ position: { position: 4 }, opponents: [...opponents, { id: "back", position: 5 }] });
  expect(table).toMatchObject({ ahead: null, behind: null });
});

it("guards a class-only conflict without clearing another class leader", () => {
  const table = deriveStandings({ position: { position: 3, classPosition: 1 }, opponents: [
    { ...player, carClass: "GT" }, { ...opponents[1], carClass: "GT", classPosition: 1 },
    { id: "other", carClass: "Proto", position: 1, classPosition: 1 },
  ] });
  expect(table.rows.filter(r => r.classPosition === 1).map(r => r.id)).toEqual([player.id, "other"]);
  expect(table.ahead).toBeNull();
});

const first = { ...player, position: 1, classPosition: 1 };
it.each([
  { opponents: [{ ...first, connected: false }] },
  { opponents: [first, { ...player, id: "duplicate" }] },
  { opponents: [first], position: { position: 3 } },
  { opponents, position: { position: 1 } },
  { opponents: [first, { id: "rival", position: 1, lap: 12 }] },
])("uses only an upper bound without a reliable leader: %#", frame => {
  const capturedAt = "2026-12-01T10:00:00Z";
  const input = buildStrategySnapshot({ strategy: null, plannedLaps: 30, nowMs: Date.parse(capturedAt),
    v3: { ...frame, capturedAt, timing: { completedLaps: 10 }, track: { lapDistancePct: 0.2 } } });
  expect(advise(input).finish?.reasonCode).toBe("no_leader");
  expect(input).toMatchObject({ leaderLapsCompleted: null, leaderLapDistancePct: null });
});

it.each([[{ ...player, connected: false }], [player, { ...player, id: "other" }]])(
  "does not derive relative gaps from disconnected or ambiguous players", (...players) => {
    const table = deriveStandings({ opponents: [...players, opponents[1]] });
    expect(table.overallPosition).toBeNull();
    expect(table.ahead).toBeNull();
  });

it.each([[4650,true,false], [180,true,false], [-31500,false,false], [-1160,true,true], [400,true,false]] as const)(
  "preserves the clock gates at capture minus receipt %i ms", (offset, canDisplay, canAdvise) => {
    const now = Date.parse("2026-12-01T10:00:00Z");
    const frame = { scope: "test", failed: false, received: new Date(now).toISOString(),
      captured: new Date(now + offset).toISOString() };
    expect(telemetryState(frame, now)).toMatchObject({ canDisplay, canAdvise });
    expect(telemetryState(frame, now + 10000).canDisplay).toBe(false);
  });

const snapshot = {
  raceClockSeconds: 600, lapsCompleted: 10, currentLapSeconds: 90, fuelLitres: 12.1,
  tankCapacityLitres: 33, plannedLaps: 30, plannedDurationMinutes: null,
  fuelPerLapSamples: [2.2, 2.2, 2.2, 2.2], fuelPerLapPrior: null,
  sampleAgeSeconds: 1, pitLaneSeconds: 25, secondsPerLitre: 1, tyreSeconds: 30,
};

it("does not invent a second stop on exact decimal fuel and tank boundaries", () => {
  const result = advise(snapshot);
  expect(result.window?.stopsRequired).toBe(1);
  expect(result.lapsOnFuel).toBe(5);
  expect(result.finish?.stopsRequired).toBe(1);
  expect(advise({ ...snapshot, fuelLitres: 12.099999 }).window?.stopsRequired).toBe(2);
  expect(advise({ ...snapshot, tankCapacityLitres: 32.999999 }).window?.stopsRequired).toBe(2);
});

it("does not show a zero-litre deficit on an exact reserve boundary", () => {
  const input = { fuelLitres: 12.1, perLap: 2.2, lapsRemaining: 5, reserveLaps: 0.5 };
  expect(fuelScenarios(input)).toMatchObject({ verdict: "op_schema", targetPerLap: 2.2 });
  expect(fuelScenarios({ ...input, fuelLitres: 12.099999 }).targetPerLap).toBe(2.199);
  expect(fuelScenarios({ ...input, fuelLitres: 12.099999 }).verdict).toBe("tekort");
  expect(fuelScenarios({ ...input, lapsRemaining: 4 }).extraLaps).toBe(1);
});

it("preserves a real microlitre deficit", () => {
  const scenario = fuelScenarios({ fuelLitres: 12.099999, perLap: 2.2, lapsRemaining: 5, reserveLaps: 0.5 });
  expect(scenario.surplusLitres).toBe(-0.000001);
  expect(scenario.reason).toContain("<0.1 L tekort");
});

it.each([["nl", "<0.1 L tekort"], ["en", "<0.1 L short"]] as const)("shows a sub-tenth deficit in %s", (language, text) => {
  const fuelLitres = 12.099999;
  const { container } = render(<LanguageContext.Provider value={{ language, setLanguage: () => {}, toggleLanguage: () => {}, t: x => x }}>
    <FuelPanel strategy={deviceStrategyRow({ fuel: { fuelLitres } })}
      advice={advise({ ...snapshot, fuelLitres, plannedLaps: 15, reserveLaps: 0.5 })} />
  </LanguageContext.Provider>);
  expect(container.querySelector("[data-pitwall-fuel-scenarios]")).toHaveTextContent(text);
});

it("does not round a more precise learned rate down to a boundary", () => {
  const result = advise({ ...snapshot, learnedFuelUpper: 2.20000001 });
  expect(result.lapsOnFuel).toBe(4);
  expect(result.window?.stopsRequired).toBe(2);
});

it("does not round an exact tenth up to a second tenth or lose a whole lap", () => {
  const input = { samples: [], estPerLap: 2.2, fuelLitres: 21.9, lapsToFinish: 10 };
  expect(fuelVariants(input)[0].toAddLitres).toBe(0.1);
  expect(fuelVariants({ ...input, fuelLitres: 6.6 })[0].lapsLeft).toBe(3);
  expect(fuelVariants({ ...input, fuelLitres: 21.899999 })[0].toAddLitres).toBe(0.2);
});

it("keeps all measured decimals through fuel comparisons before rendering", () => {
  const samples = [2.4, 2.4, 2.4, 2.4, 2.42].map((used, i) => ({ lap: i + 1, used }));
  const input = { samples, estPerLap: 2.404, fuelLitres: 24, lapsToFinish: 10 };
  const avg = fuelVariants(input).find(v => v.key === "avg5");
  expect(avg).toMatchObject({ perLap: 2.404, lapsLeft: 9, toAddLitres: 0.1 });
  const { container } = render(<FuelPanel strategy={deviceStrategyRow({ fuel: { fuelLitres: 24 } })}
    advice={advise({ ...snapshot, fuelLitres: 24 })} fuelSamples={samples} />);
  expect(container.querySelector("[data-pitwall-fuel-variants]")).toHaveTextContent("2.404");
});
