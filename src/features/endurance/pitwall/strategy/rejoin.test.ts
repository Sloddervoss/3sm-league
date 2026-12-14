import { expect, it } from "vitest";
import { projectRejoin } from "./rejoin";

const stop = { section: "Spa:in-out", gross: 40, service: 10, margin: 1, confirmed: true };
const rival = { id: "2", group: "GT", lapsBehind: 0, residual: 20, margin: 1,
  connected: true, cycle: { exitLoss: 0, totalLoss: 30 } };
const input = { enabled: true, green: true, frame: "race:lap:8", startLap: 8, own: { id: "1", group: "GT" },
  lapSeconds: 90, fieldSize: 4, stop, stretch: { section: stop.section, seconds: 15, green: true },
  rivals: [rival, { ...rival, id: "3", group: "P", lapsBehind: -1, residual: -20 }, { ...rival, id: "4", lapsBehind: 1 }] };
const exact = (position: number) => ({ best: position, worst: position });

it("charges service once and distinguishes exit from settled order", () => {
  expect(projectRejoin(input)).toMatchObject({ gross: 40, service: 10, net: 25,
    exit: { overall: exact(3), inClass: exact(2) }, settled: { overall: exact(2), inClass: exact(1) } });
});
it("propagates overlapping uncertainty including an exact tie", () => {
  for (const residual of [23, 25, 27]) {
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
  for (const change of [{ id: "1" }, { id: "3" }, { cycle: null }, { cycle: { exitLoss: 30, totalLoss: 0 } },
    { connected: false }, { residual: 90 }, { group: "" }, { lapsBehind: -1 }, { lapsBehind: 1.5 }, { margin: -1 }]) {
    expect(projectRejoin({ ...input, rivals: [{ ...rival, ...change }, ...input.rivals.slice(1)] })).toBeNull();
  }
});
it("only compares matched early and late stops over one common interval", () => {
  const early = { frame: input.frame, end: 12, rivalId: "2", section: stop.section, ownSeconds: 380,
    rivalSeconds: 390, ownPitLap: 9, rivalPitLap: 10, margin: 1, green: true };
  const late = { ...early, ownPitLap: 11, ownSeconds: 385 };
  const compare = (other: typeof late) => projectRejoin({ ...input, cuts: { early, late: other } })?.cut;
  expect(compare(late)).toEqual({ earlyAdvantage: 5, margin: 2 });
  for (const change of [{ frame: "other" }, { end: 13 }, { rivalId: "3" }, { green: false },
    { ownPitLap: 10 }, { rivalPitLap: 9 }, { section: "other" }, { ownSeconds: NaN }]) {
    expect(compare({ ...late, ...change })).toBeNull();
  }
  expect(projectRejoin(input)?.cut).toBeNull();
});
it("keeps a decimal tie inside the uncertainty interval", () => {
  const result = projectRejoin({ ...input, fieldSize: 2, stop: { ...stop, margin: 0.1 },
    rivals: [{ ...rival, residual: 25.3, margin: 0.2 }] });
  expect(result?.exit.overall).toEqual({ best: 1, worst: 2 });
});
