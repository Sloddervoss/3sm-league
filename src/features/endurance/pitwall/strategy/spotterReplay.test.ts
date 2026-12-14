import { expect, it } from "vitest";
import { advise } from "./advise";
import { replaySpotter, type SpotterFrame } from "./spotterReplay";

// Synthetic controls only: no recorded driver or race data.
const scope = "event/team/session/plan-v1";
const actual = { scope, driver: "A", at: 1199, verified: true };
const confirmation = { scope, driver: "B", stint: "two", at: 1180, explicit: true, ready: true };
const limit = { from: 0, until: 3600, stintLimit: 2000, minimum: 900, maximum: 2600 };
const plan = { enabled: true, scope, now: 1200, end: 3600, actual,
  window: { scope, stint: "two", earliest: 1800, latest: 1860 },
  drivers: [{ ...limit, id: "A" }, { ...limit, id: "B" }],
  stints: [{ id: "one", driver: "A", from: 0, until: 1800 }, { id: "two", driver: "B", from: 1800, until: 3600 }] };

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

const identity = { driver: "A", car: "GT", layout: "Spa-GP", conditions: "dry" };
const key = "snapshot-9";
const source = { scope, key, identity: { ...identity }, verified: true, knownAtMs: 810000 };
const safety = { fuel: true, traffic: true, tyres: true, handoff: true };
function fixture(): SpotterFrame {
  return { scope, key, identity: { ...identity }, nowMs: 811000, verified: true,
    snapshot: { raceClockSeconds: 1200, lapsCompleted: 9, leaderLapsCompleted: 9, plannedLaps: 19,
      plannedDurationMinutes: null, currentLapSeconds: 90, fuelLitres: 30, tankCapacityLitres: 40,
      sessionFuelLimitLitres: 30, reserveLaps: 0.5, fuelPerLapSamples: [3, 3, 3], fuelPerLapPrior: null,
      sampleAgeSeconds: 1, secondsPerLitre: null, tyreSeconds: null, pitLaneSeconds: null },
    fuel: { ...source, value: { scope: { ...identity }, measuredPerLap: 2.85, measuredPenaltySecondsPerLap: 1 } },
    traffic: { ...source, value: { frame: key, startLap: 9, own: { id: "1", group: "GT" }, green: true,
      fieldSize: 2, lapSeconds: 90, stop: { section: "Spa:in-out", gross: 40, service: 10, margin: 1, confirmed: true },
      stretch: { section: "Spa:in-out", seconds: 15, green: true },
      rivals: [{ id: "2", group: "GT", connected: true, lapsBehind: 0, residual: 20, margin: 1,
        cycle: { lossAtOurExit: 0, totalLoss: 30 } }] } },
    tyres: { ...source, value: race() }, handoff: { ...source, value: { ...plan, confirmation } } };
}
const modules = ["fuel", "traffic", "tyres", "handoff"] as const;
it("runs all four internally without changing the engine or inputs", () => {
  const data = fixture();
  const before = JSON.stringify(data);
  const result = replaySpotter(data, safety);
  expect(result.core).toEqual(advise(data.snapshot));
  expect(result).toMatchObject({ eligibleForPromotion: false, fuel: { value: { laps: 10, saving: { fewerStops: true, gainSeconds: null } } },
    traffic: { value: { net: 25, exit: { overall: { best: 2 } } } }, tyres: { value: { limiting: { atStop: 18 } } },
    handoff: { value: { readiness: "ready", preparationSeconds: 600 } } });
  expect(JSON.stringify(data)).toBe(before);
});
it.each(modules)("isolates opt-out, missing, mismatched and future evidence: %s", name => {
  const data = fixture();
  const all = replaySpotter(data, safety);
  expect(replaySpotter(data)[name].status).toBe("disabled");
  for (const result of [replaySpotter(data, { ...safety, [name]: false }),
    ...[undefined, { ...data[name], scope: "other" }, { ...data[name], key: "old" },
      { ...data[name], verified: false }, { ...data[name], knownAtMs: data.nowMs + 1 }]
      .map(value => replaySpotter({ ...data, [name]: value }, safety))]) {
    expect(result[name].value).toBeNull();
    expect(result.core).toEqual(all.core);
    for (const other of modules) if (name !== other) expect(result[other]).toEqual(all[other]);
  }
});
it("refuses stale frames and does not inherit data across driver changes", () => {
  const data = fixture();
  data.snapshot.sampleAgeSeconds = 6;
  const stale = replaySpotter(data, safety);
  for (const name of modules) expect(stale[name].status).toBe("refused");
  data.snapshot.sampleAgeSeconds = 1;
  data.identity.driver = "C";
  const moved = replaySpotter(data, safety);
  expect(moved.fuel.value).toBeNull();
  expect(moved.handoff.value).toBeNull();
});
it("cannot use a gross stop as net gain or leak malformed comparison data into the core", () => {
  const data = fixture();
  const cost = { ...source, value: { fullFill: true, green: true, gross: 40, stretch: 15, section: "Spa:in-out", referenceSection: "Spa:in-out" } };
  expect(replaySpotter({ ...data, cost }, safety).fuel.value?.saving?.gainSeconds).toBe(15);
  for (const change of [{ fullFill: false }, { referenceSection: "other" }, { gross: 1e9 }]) {
    expect(replaySpotter({ ...data, cost: { ...cost, value: { ...cost.value, ...change } } }, safety).fuel.value?.saving?.gainSeconds).toBeNull();
  }
  Object.defineProperty(data, "traffic", { get() { throw new Error("bad row"); } });
  const result = replaySpotter(data, safety);
  expect(result.traffic.status).toBe("error");
  expect(result.handoff.value?.readiness).toBe("ready");
  expect(result.core).toEqual(advise(data.snapshot));
});
it("does not mistake the snapshot zero fallback for an observed race clock", () => {
  const data = fixture();
  const handoff = data.handoff!.value;
  data.snapshot.raceClockSeconds = 0;
  handoff.now = 0;
  handoff.actual = { ...actual, at: 0 };
  handoff.confirmation = { ...confirmation, at: 0 };
  expect(replaySpotter(data, safety).handoff.value).toBeNull();
  data.snapshot.raceClockSeconds = 1200.8;
  data.handoff = fixture().handoff;
  expect(replaySpotter(data, safety).handoff.value?.readiness).toBe("ready");
});
