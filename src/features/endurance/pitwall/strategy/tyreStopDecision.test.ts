import { expect, it } from "vitest";
import { compareTyreStop } from "./tyreStopDecision";

const scope = "session/car/driver/track/segment";
const mounted = { fl: "A", fr: "B", rl: "C", rr: "D" };
function frame(lap: number) {
  const wheel = (corner: keyof typeof mounted, rest: number) => ({ corner, physicalId: mounted[corner],
    confirmed: true, refreshed: true, refreshedAtMs: 1000 + lap * 90000, refreshId: `${corner}:${lap}`, rest });
  return { lap, scope, frameId: `frame:${lap}`, measuredAtMs: 1000 + lap * 90000,
    continuous: true, service: "none" as "none" | "fuelOnly" | "replacement",
    wheels: { fl: wheel("fl", 48 - 2 * lap), fr: wheel("fr", 45 - lap),
      rl: wheel("rl", 39 - 0.5 * lap), rr: wheel("rr", 43 - lap) } };
}
function race() {
  return { enabled: true, scope, mounted, currentLap: 9, nowMs: 811000, lapsToStop: 6, threshold: 20,
    frames: [0, 3, 6, 9].map(frame) };
}

it("uses the limiting wheel at the stop and keeps a fuel-only interval", () => {
  const input = race();
  input.frames[2].service = "fuelOnly";
  expect(compareTyreStop(input)).toMatchObject({ limiting: { corner: "fl", current: 30, rate: 2, atStop: 18 },
    belowThreshold: true, economics: null });
  expect(compareTyreStop({ ...input, lapsToStop: 5 })?.belowThreshold).toBe(false);
  expect(compareTyreStop({ ...input, lapsToStop: 4 })?.limiting.atStop).toBe(22);
});
it("selects the projected minimum, not the current minimum", () => {
  const input = race();
  for (const f of input.frames) f.wheels.rr.rest = 60 - 3 * f.lap;
  expect(compareTyreStop(input)?.limiting).toEqual({ corner: "rr", current: 33, rate: 3, atStop: 15 });
});
it.each(["fl", "fr", "rl", "rr"] as const)("requires physical and refresh evidence for %s", corner => {
  for (const change of [{ refreshedAtMs: 1000 }, { refreshed: false }, { confirmed: false }, { physicalId: "new" },
    { refreshId: `${corner}:0` }, { rest: 99 }, { rest: NaN }, { rest: -1 }, { corner: "wrong" }]) {
    const input = race();
    Object.assign(input.frames[2].wheels[corner], change);
    expect(compareTyreStop(input)).toBeNull();
  }
});
it("rejects stale, repeated, incomplete and interrupted series", () => {
  expect(compareTyreStop(null)).toBeNull();
  for (const change of [{ enabled: false }, { nowMs: 999999 }, { nowMs: 810999 }, { currentLap: 10 },
    { frames: [0, 3, 9].map(frame) }, { lapsToStop: NaN }, { threshold: -1 }]) {
    expect(compareTyreStop({ ...race(), ...change })).toBeNull();
  }
  for (const change of [{ frameId: "frame:0" }, { measuredAtMs: 1000 }, { lap: 3 },
    { scope: "another" }, { continuous: false }, { service: "replacement" }, { wheels: {} }]) {
    const input = race();
    Object.assign(input.frames[2], change);
    expect(compareTyreStop(input)).toBeNull();
  }
});
it("keeps independent matched track and service evidence separate from wear", () => {
  const pair = { scope, nextLaps: 10, stopLap: 15, fuelLitres: 20, green: true, comparable: true, confirmed: true,
    tyresChanged: false, runId: "keep", trackSeconds: 910, serviceSeconds: 12 };
  const change = { ...pair, tyresChanged: true, runId: "change", trackSeconds: 900, serviceSeconds: 16 };
  const compare = (other: typeof change) => compareTyreStop({ ...race(), pair: { keep: pair, change: other } });
  expect(compare(change)?.economics).toEqual({ trackDelta: 10, extraService: 4, netSeconds: 6 });
  for (const bad of [{ tyresChanged: false }, { green: false }, { comparable: false }, { scope: "other" }, { nextLaps: 9 },
    { stopLap: 16 }, { runId: "keep" }, { serviceSeconds: NaN }, { trackSeconds: 1 }, { trackSeconds: 99999 }, { trackSeconds: 0 }, { fuelLitres: 21 }]) {
    expect(compare({ ...change, ...bad })).toMatchObject({ belowThreshold: true, economics: null });
  }
});
const keepRun = { scope, nextLaps: 10, stopLap: 15, fuelLitres: 20, green: true, comparable: true,
  confirmed: true, tyresChanged: false, runId: "keep", trackSeconds: 900, serviceSeconds: 32 };
const swapRun = { ...keepRun, tyresChanged: true, runId: "swap", trackSeconds: 920, serviceSeconds: 36 };

it.each([0, 2, 32])("does not credit unproven service savings at %s seconds", serviceSeconds => {
  const pair = { keep: keepRun, change: { ...swapRun, serviceSeconds } };
  expect(compareTyreStop({ ...race(), pair })).toMatchObject({ limiting: { atStop: 18 }, economics: null });
});
it("accepts equal positive durations only with confirmed parallel service in this scope", () => {
  const parallelRule = { scope, confirmed: true };
  const pair = { keep: keepRun, change: { ...swapRun, serviceSeconds: 32 }, parallelRule };
  expect(compareTyreStop({ ...race(), pair })?.economics).toEqual({ trackDelta: -20, extraService: 0, netSeconds: -20 });
  for (const change of [{ parallelRule: { scope: "other", confirmed: true } },
    { parallelRule: { scope, confirmed: false } }, { change: { ...swapRun, serviceSeconds: 2 } },
    { keep: { ...keepRun, serviceSeconds: 0 }, change: { ...swapRun, serviceSeconds: 0 } },
    { keep: { ...keepRun, confirmed: false } }, { change: { ...swapRun, confirmed: false } }]) {
    expect(compareTyreStop({ ...race(), pair: { ...pair, ...change } })?.economics).toBeNull();
  }
});
