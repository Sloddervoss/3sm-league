import { expect, it } from "vitest";
import { projectRejoin } from "./rejoin";

const stop = { section: "Spa:in-out", gross: 40, service: 10, margin: 1, confirmed: true };
const rival = { id: "2", group: "GT", lapsBehind: 0, residual: 20, margin: 1,
  connected: true, cycle: { lossAtOurExit: 0, totalLoss: 30 } };
const input = { enabled: true, green: true, frame: "race:lap:8", startLap: 8, own: { id: "1", group: "GT" },
  lapSeconds: 90, fieldSize: 4, stop, stretch: { section: stop.section, seconds: 15, green: true },
  rivals: [rival, { ...rival, id: "3", group: "P", lapsBehind: -1, residual: -20 }, { ...rival, id: "4", lapsBehind: 1 }] };
const exact = (position: number) => ({ best: position, worst: position });

it("charges service once and distinguishes exit from settled order", () => {
  expect(projectRejoin(input)).toMatchObject({ gross: 40, service: 10, net: 25,
    exit: { overall: exact(3), inClass: exact(2) }, settled: { overall: exact(2), inClass: exact(1) } });
});
it("propagates overlapping uncertainty including an exact tie", () => {
  for (const residual of [23, 25, 27, 27.000001, 22.999999]) {
    expect(projectRejoin({ ...input, fieldSize: 2, rivals: [{ ...rival, residual }] })?.exit.inClass)
      .toEqual({ best: 1, worst: 2 });
  }
  expect(projectRejoin({ ...input, fieldSize: 2, rivals: [{ ...rival, residual: 28 }] })?.exit.overall).toEqual(exact(1));
});
it("withholds both positions without full evidence", () => {
  expect(projectRejoin(null)).toBeNull();
  for (const change of [{ enabled: false }, { green: false }, { fieldSize: 5 }, { lapSeconds: NaN },
    { stretch: { ...input.stretch, section: "other" } }, { stretch: { ...input.stretch, green: false } },
    { stop: { ...stop, confirmed: false } }, { stop: { ...stop, service: 41 } }, { stop: { ...stop, margin: NaN } }]) {
    expect(projectRejoin({ ...input, ...change })).toBeNull();
  }
  for (const change of [{ id: "1" }, { id: "3" }, { cycle: null }, { cycle: { lossAtOurExit: 30, totalLoss: 0 } },
    { connected: false }, { residual: 90 }, { group: "" }, { lapsBehind: 1.5 }, { margin: -1 }]) {
    expect(projectRejoin({ ...input, rivals: [{ ...rival, ...change }, ...input.rivals.slice(1)] })).toBeNull();
  }
});
it("only compares matched early and late stops over one common interval", () => {
  const early = { frame: input.frame, end: 12, rivalId: "2", section: stop.section, ownSeconds: 380,
    rivalSeconds: 390, ownPitLap: 9, rivalPitLap: 10, margin: 1, green: true };
  const late = { ...early, ownPitLap: 11, ownSeconds: 385 };
  const compare = (other: typeof late) => projectRejoin({ ...input, cuts: { early, late: other } })?.cut;
  expect(compare(late)).toEqual({ earlyAdvantage: 5, margin: 6 });
  for (const change of [{ frame: "other" }, { end: 13 }, { rivalId: "3" }, { green: false },
    { ownPitLap: 10 }, { rivalPitLap: 9 }, { section: "other" }, { ownSeconds: NaN }]) {
    expect(compare({ ...late, ...change })).toBeNull();
  }
  expect(projectRejoin({ ...input, stop: { ...stop, margin: 100 },
    rivals: [{ ...rival, margin: 100 }, ...input.rivals.slice(1)], cuts: { early, late } })?.cut?.margin).toBe(402);
  expect(projectRejoin(input)?.cut).toBeNull();
});
it("keeps a decimal tie inside the uncertainty interval", () => {
  const result = projectRejoin({ ...input, fieldSize: 2, stop: { ...stop, margin: 0.1 },
    rivals: [{ ...rival, residual: 25.3, margin: 0.2 }] });
  expect(result?.exit.overall).toEqual({ best: 1, worst: 2 });
});
it("rejects impossible elapsed times even with matching endpoints", () => {
  const early = { frame: input.frame, end: 40, rivalId: "2", section: stop.section, ownSeconds: 41,
    rivalSeconds: 42, ownPitLap: 9, rivalPitLap: 10, margin: 1, green: true };
  for (const [ownSeconds, rivalSeconds] of [[41, 42], [2905, 42], [41, 2910], [6000, 2910]]) {
    const pair = { ...early, ownSeconds, rivalSeconds };
    expect(projectRejoin({ ...input, cuts: { early: pair, late: { ...pair, ownPitLap: 39 } } })?.cut).toBeNull();
  }
});
it("uses case-insensitive class keys", () => {
  expect(projectRejoin({ ...input, fieldSize: 2, rivals: [{ ...rival, group: "gt" }] })?.exit.inClass).toEqual(exact(2));
});
it("permits a lapped rival physically ahead, using the combined gap", () => {
  const rank = (residual: number) => projectRejoin({ ...input, fieldSize: 2,
    rivals: [{ ...rival, lapsBehind: 1, residual }] })?.exit.overall;
  expect(rank(-20)).toEqual(exact(1));
  expect(rank(-70)).toEqual(exact(2));
});
it("applies only the rival loss accrued at our own exit", () => {
  const order = (lossAtOurExit: number | null) => projectRejoin({ ...input, fieldSize: 2,
    rivals: [{ ...rival, cycle: { lossAtOurExit, totalLoss: 30 } }] });
  expect(order(0)).toMatchObject({ exit: { overall: exact(2) }, settled: { overall: exact(1) } });
  expect(order(30)?.exit.overall).toEqual(exact(1));
  expect(order(null)).toBeNull();
});
