import { describe, expect, it } from "vitest";
import { boxDistance, allowedFuel, qualifyPassage } from "./pitPassage";

const visit = { entryPct: 0.95, exitPct: 0.10, driverPitTrkPct: 0.05, stallPct: 0.0501,
  visitEndSeconds: 100, sessionTimeSeconds: 110, lapDistancePct: 0.4 };
const tank = { driverCarFuelMaxLtr: 100, classMaxFuelPct: 0.5, driverCarMaxFuelPct: 0.5,
  fuelLevelPct: 0.3, fuelLitres: 30 };

describe("planned pit entry and measured box", () => {
  it("keeps the assigned passage, including boxes beyond the line", () => {
    const path = qualifyPassage(visit);
    expect(boxDistance(path, 8)).toBeCloseTo(7.65);
    expect(boxDistance(path, 5)).toBeCloseTo(4.65);
    expect(boxDistance(path, 0)).toBeCloseTo(0.65);
    expect(boxDistance(path, null)).toBeNull();
    expect(boxDistance(path, 1.5)).toBeNull();
    expect(boxDistance(qualifyPassage({...visit, lapDistancePct: 0.01}), 8)).toBeCloseTo(8.04);
  });
  it("does not reinterpret a passed entry as this lap", () => {
    const path = qualifyPassage({...visit, lapDistancePct: 0.96});
    expect(boxDistance(path, 0)).toBeNull();
    expect(boxDistance(path, 1)).toBeNull();
    expect(boxDistance(path, 2)).toBeCloseTo(1.09);
  });
  it.each([{entryPct:null}, {exitPct:0.03}, {stallPct:0.07}, {visitEndSeconds:111},
    {entryPct:0.15}, {lapDistancePct:1}, {driverPitTrkPct:0.95}, {stallPct: NaN}])("rejects %j", change => {
    expect(qualifyPassage({...visit,...change})).toBeNull();
  });
  it("distinguishes physical tank and session limit", () => {
    expect(allowedFuel(tank, 100)).toBe(50);
    expect(allowedFuel(tank, 50)).toBeNull();
    expect(allowedFuel({...tank, fuelLevelPct:0.6}, 100)).toBeNull();
    expect(allowedFuel({...tank, classMaxFuelPct:1}, 100)).toBeNull();
    expect(allowedFuel({...tank, fuelLitres:0, fuelLevelPct:0}, 100)).toBeNull();
  });
});
