import { expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { compareHandoff } from "./rotationHandoff";
import { RotationHandoffReport } from "./RotationHandoffReport";

const scope = "event/team/session/plan-v1";
const actual = { scope, driver: "A", at: 1199, verified: true };
const confirmation = { scope, driver: "B", stint: "two", at: 1180, explicit: true, ready: true };
const limit = { from: 0, until: 3600, stintLimit: 2000, minimum: 900, maximum: 2600 };
const plan = { enabled: true, scope, now: 1200, end: 3600, actual,
  window: { scope, stint: "two", earliest: 1800, latest: 1860 },
  drivers: [{ ...limit, id: "A" }, { ...limit, id: "B" }],
  stints: [{ id: "one", driver: "A", from: 0, until: 1800 }, { id: "two", driver: "B", from: 1800, until: 3600 }] };

it("reports actual, planned, preparation and explicit readiness without changing the plan", () => {
  const input = { ...plan, confirmation, stints: [...plan.stints].reverse() };
  const before = JSON.stringify(input);
  const result = compareHandoff(input);
  expect(result).toMatchObject({ actual: "A", next: "B", preparationSeconds: 600, readiness: "ready",
    unassignedSeconds: 0, issues: [] });
  const text = renderToStaticMarkup(<RotationHandoffReport result={result} />);
  for (const part of ["A", "B", "30:00", "31:00", "10:00", "Gereed"]) expect(text).toContain(part);
  expect(JSON.stringify(input)).toBe(before);
});
it("never equates online or another handoff with ready", () => {
  const online = { ...plan, online: true };
  expect(compareHandoff(online)?.readiness).toBe("unknown");
  for (const change of [{ scope: "other" }, { driver: "A" }, { stint: "one" }, { explicit: false },
    { at: 1139 }, { at: 1201 }, { at: NaN }]) {
    expect(compareHandoff({ ...plan, confirmation: { ...confirmation, ...change } })?.readiness).toBe("unknown");
  }
  expect(compareHandoff({ ...plan, confirmation: { ...confirmation, ready: false } })?.readiness).toBe("notReady");
});
it("never substitutes the scheduled driver or stale telemetry for the actual one", () => {
  for (const change of [{ scope: "other" }, { verified: false }, { at: 1189 }, { at: 1201 }]) {
    expect(compareHandoff({ ...plan, actual: { ...actual, ...change }, confirmation }))
      .toMatchObject({ actual: null, next: "B", readiness: "unknown" });
  }
  expect(compareHandoff({ ...plan, actual: { ...actual, driver: "C" }, confirmation }))
    .toMatchObject({ actual: "C", readiness: "unknown" });
});
it("checks both ends of the window, availability, stint limits and total driving rules", () => {
  for (const [change, issue] of [[{ from: 1801 }, "availability"], [{ until: 3599 }, "availability"],
    [{ stintLimit: 1799 }, "stint"], [{ minimum: 1741 }, "driving"], [{ maximum: 1799 }, "driving"],
    [{ maximum: null }, "rulesUnknown"]] as const) {
    const result = compareHandoff({ ...plan, confirmation, drivers: [plan.drivers[0], { ...plan.drivers[1], ...change }] });
    expect(result?.issues).toContain(issue);
    expect(result?.readiness).toBe("unknown");
  }
  expect(compareHandoff({ ...plan, drivers: [{ ...plan.drivers[0], stintLimit: 1859 }, plan.drivers[1]] })?.issues).toContain("stint");
});
it("reports gaps and unknown assignments; never accepts ambiguous overlaps", () => {
  const [a, b] = plan.stints;
  for (const [row, gap] of [[{ ...b, from: 1860 }, 60], [{ ...b, driver: "X" }, 1800]] as const) {
    expect(compareHandoff({ ...plan, confirmation, stints: [a, row] })).toMatchObject({ unassignedSeconds: gap, readiness: "unknown" });
  }
  expect(compareHandoff({ ...plan, stints: [a, { ...b, from: 1799 }] })).toBeNull();
  expect(compareHandoff(null)).toBeNull();
  expect(compareHandoff({ ...plan, enabled: false })).toBeNull();
  expect(compareHandoff({ ...plan, confirmation, window: null })).toMatchObject({ preparationSeconds: null, readiness: "unknown" });
});
it("keeps consecutive same-driver stints distinct for stint limits but finds the actual swap", () => {
  const [a, b] = plan.stints;
  const input = { ...plan, confirmation, stints: [{ ...a, until: 1500 }, { ...a, id: "repeat", from: 1500 }, b],
    drivers: [{ ...plan.drivers[0], stintLimit: 1600 }, plan.drivers[1]] };
  expect(compareHandoff(input)).toMatchObject({ next: "B", preparationSeconds: 600, readiness: "ready" });
  expect(compareHandoff({ ...input, window: { ...plan.window, earliest: 1499 } })?.readiness).toBe("unknown");
});
it("does not assign a previous stint sample to a new slot", () => {
  const [a, b] = plan.stints;
  const input = { ...plan, confirmation, stints: [{ ...a, until: 1200 }, { ...a, id: "repeat", from: 1200 }, b] };
  expect(compareHandoff(input)?.readiness).toBe("unknown");
});
