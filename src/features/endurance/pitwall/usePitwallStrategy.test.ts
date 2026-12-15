import { deviceLapTimes, deviceReference } from "./devicePitwallAdapters";
import { describe, expect, it } from "vitest";
import type { V3Normalized } from "./pitwallHelpers";
import { recordLiveTyreSample } from "./usePitwallStrategy";

/**
 * De bandenreeks is voertuighistorie. Een korte leemte in de identiteit of een
 * bestuurderswissel mag hem niet wissen; een bewezen nieuwe sessie/auto wel.
 */
const frame = (lap: number, over: { driver?: string; session?: string | null; car?: string | null } = {}) => ({
  transportSessionId: over.session === undefined ? "s1" : over.session,
  timing: { completedLaps: lap },
  identity: { carId: over.car === undefined ? "c1" : over.car, trackId: 596, currentDriverId: over.driver ?? "d1" },
  vehicle: {
    frontLeft: { wearPercent: 10 },
    frontRight: { wearPercent: 11 },
    rearLeft: { wearPercent: 12 },
    rearRight: { wearPercent: 13 },
  },
} as unknown as V3Normalized);

const key = "scope|s1|c1|id:596|gp";

describe("bandenreeks-retentie", () => {
  it("houdt metingen bij een ontbrekend identiteitsveld in hetzelfde frame", () => {
    const state = { key: "", samples: [] as ReturnType<typeof recordLiveTyreSample> };
    expect(recordLiveTyreSample(state, frame(1), key)).toHaveLength(1);
    expect(recordLiveTyreSample(state, frame(2, { session: null, car: null }), key)).toHaveLength(2);
  });

  it("houdt voertuighistorie bij een bestuurderswissel", () => {
    const state = { key: "", samples: [] as ReturnType<typeof recordLiveTyreSample> };
    recordLiveTyreSample(state, frame(1, { driver: "d1" }), key);
    recordLiveTyreSample(state, frame(2, { driver: "d2" }), key);
    expect(state.samples.map((s) => s.lap)).toEqual([1, 2]);
    recordLiveTyreSample(state, frame(3, { driver: "d1" }), key);
    expect(state.samples.map((s) => s.lap)).toEqual([1, 2, 3]);
  });

  it("begint opnieuw bij een bewezen nieuwe sessie of auto", () => {
    const state = { key: "", samples: [] as ReturnType<typeof recordLiveTyreSample> };
    recordLiveTyreSample(state, frame(1), key);
    recordLiveTyreSample(state, frame(2), key);
    expect(recordLiveTyreSample(state, frame(3, { session: "s2" }), "scope|s2|c1|id:596|gp")).toHaveLength(1);
    recordLiveTyreSample(state, frame(4), key);
    expect(recordLiveTyreSample(state, frame(5, { car: "c2" }), "scope|s1|c2|id:596|gp")).toHaveLength(1);
  });

  it("legt zonder vier wielen geen half sample vast", () => {
    const state = { key: "", samples: [] as ReturnType<typeof recordLiveTyreSample> };
    recordLiveTyreSample(state, frame(1), key);
    const half = { ...frame(2), vehicle: { ...frame(2).vehicle, rearRight: null } } as unknown as V3Normalized;
    recordLiveTyreSample(state, half, key);
    expect(state.samples.map((s) => s.lap)).toEqual([1]);
  });
});
describe("device strategy timing boundaries",()=>{
 const frame={transportSessionId:"s",timing:{completedLaps:4}};
 const lap=(lap:number,seconds:number)=>({lap,seconds,driver:"driver"});
 const data={device:{id:"d"},v3_normalized:frame,lap_samples:[lap(1,89),lap(2,90),lap(3,91),lap(4,363),lap(5,100)]};
 it("rejects a slow majority, but retains a supported fast group",()=>{
   const times=(values:number[])=>deviceLapTimes({...data,lap_samples:values.map((s,i)=>lap(i+1,s))},"d",frame);
   expect(times([363,364])).toEqual([]);
   expect(times([89,363,364])).toEqual([]);
   expect(times([364,363,89])).toEqual([]);
   expect(times([89,91,363,364])).toEqual([]);
   expect(deviceLapTimes({...data,lap_samples:[lap(1,89),lap(2,91),lap(3,363),lap(4,364)]},"d",{...frame,timing:{completedLaps:4,bestLapTimeSeconds:89}})).toEqual([89,91]);
   expect(deviceLapTimes({...data,lap_samples:[lap(3,363),lap(4,364)]},"d",{...frame,timing:{completedLaps:4,bestLapTimeSeconds:89}})).toEqual([]);
 });
 it("requires matching transport and device",()=>{
   expect(deviceLapTimes(data,"other",frame)).toEqual([]);
   expect(deviceLapTimes(data,"d",{...frame,transportSessionId:"other"})).toEqual([]);
   expect(deviceLapTimes({...data,v3_normalized:undefined},"d",frame)).toEqual([]);
 });
 it("distinguishes missing history from rejected same-session evidence", () => {
   expect(deviceReference(null,"d",frame).excludeLastLap).toBe(false);
   expect(deviceReference({...data,lap_samples:[]},"d",frame).excludeLastLap).toBe(false);
   expect(deviceReference(data,"other",frame).excludeLastLap).toBe(false);
   expect(deviceReference({...data,lap_samples:[lap(3,363),lap(4,364)]},"d",frame).excludeLastLap).toBe(true);
 });
 it("rejects lone, conflicting and future passages",()=>{
   expect(deviceLapTimes(data,"d",frame)).toEqual([89,90,91]);
   expect(deviceLapTimes({...data,lap_samples:[lap(4,363),lap(4,363)]},"d",frame)).toEqual([]);
   expect(deviceLapTimes({...data,lap_samples:[lap(2,90),lap(2,363),lap(3,91)]},"d",frame)).toEqual([]);
 });
});