import { describe, expect, it } from "vitest";
import { issue, race } from "../../../../../scripts/replay-fuel-races";
import { type LineLap, processLineWindow } from "./lineShadow";

function rows(n: number, tank = true): LineLap[] {
  let ml = 80000;
  return race(n, 9).map((q) => {
    const startMl = ml;
    ml -= Math.round(q.usedLitres * 1000);
    return {
      ...q, revision: issue(q).id, startGapMs: 50, endGapMs: 50,
      startedUs: (q.startedAt + 250) * 1000, endedUs: (q.endedAt + 250) * 1000,
      ...(tank ? { startMl, endMl: ml } : {}),
    };
  });
}
function process(laps: LineLap[], index = laps.length - 1) {
  const source = laps[index];
  return processLineWindow({
    laps: laps.slice(0, index + 1),
    source: source.revision,
    asOf: source.knownAt + 1,
    since: 0,
    token: "fixture",
  });
}
function closed(n: number) {
  const laps = rows(n);
  for (const [i, q] of laps.entries()) {
    q.frozen = process(laps, i).frozen;
    q.confirmedAt = q.knownAt + 5;
  }
  for (const q of laps) q.closedAt = laps[laps.length - 1].knownAt + 50;
  return laps;
}

describe("private line worker", () => {
  it.each(["Race", "Practice", "Offline Testing"] as const)(
    "keeps %s pace robust and independent of tank and coast",
    (sessionType) => {
      const laps = rows(1, false).slice(0, 3).map((q) => ({ ...q, sessionType, coastMs: 1200 }));
      laps[2].endMs += 45000;
      const result = process(laps);
      expect(result.pace).toEqual({
        seconds: 90,
        revisions: laps.map((q) => q.revision),
        targetLap: 5,
        regime: "free",
      });
      expect(result.frozen).toBeUndefined();
    },
  );
  it("rejects mixed scope and cannot bridge a gap, regime change, refuel or swap", () => {
    for (
      const patch of [{ owner: "other" }, { device: "other" }, { context: "other" }, { policyVersion: 2 }, {
        sessionType: "Practice" as const,
      }]
    ) {
      const laps = rows(1);
      Object.assign(laps[0], patch);
      expect(() => process(laps, 2)).toThrow("invalid_line_scope");
    }
    for (
      const patch of [{ segment: "other" }, { regime: "traffic" }, { regime: "caution" }, { regime: "unknown" }, {
        endMs: 0,
      }, { endMl: 100000 }]
    ) {
      const laps = rows(2);
      Object.assign(laps[1], patch);
      const result = process(laps, 2);
      expect(result.frozen?.features).toBeUndefined();
      if (!("endMl" in patch)) expect(result.pace).toBeNull();
    }
  });
  it.each(["utc", "microsecond", "bracket", "deadline"])("enforces %s proof for training, pairing and pace", (fault) => {
    const history = Array.from({ length: 20 }, (_, i) => closed(i + 1)).flat();
    const current = rows(21).slice(0, 5);
    current[2].frozen = process([...history, ...current.slice(0, 3)]).frozen;
    expect(current[2].frozen?.status).toBe("issued");
    const broken = structuredClone(history);
    current[2].confirmedAt = current[4].startedAt - 2;
    expect(process([...history, ...current]).attempt?.status).toBe("paired");
    for (const laps of [broken, current]) {
      const [, , source, mid, target] = laps;
      source.confirmedAt = target.startedAt - 2;
      if (fault === "utc") {
        mid.endedAt -= 900;
        mid.endedUs -= 900000;
      } else if (fault === "microsecond") target.startedUs++;
      else if (fault === "bracket") target.startGapMs = 1;
      else source.confirmedAt++;
    }
    const result = process([...history, ...current]);
    if (fault !== "deadline") expect(result.pace).toBeNull();
    expect(result.attempt).toMatchObject({ status: "refused", reason: "not-pairable" });
    expect(process([...broken, ...current.slice(0, 3)]).frozen).toMatchObject({ status: "refused", reason: "no-fit" });
  });
  it("requires 20 closed earlier races, a timely committed feature and all intermediate revisions", () => {
    const previous = Array.from({ length: 20 }, (_, i) => closed(i + 1)).flat();
    const current = rows(21).slice(0, 3);
    for (
      const patch of [
        { closedAt: undefined },
        { closedAt: current[0].startedAt },
        { confirmedAt: previous[4].startedAt },
        { confirmedAt: undefined },
        { regime: "traffic" },
        { segment: "swap" },
        { startMl: undefined },
      ]
    ) {
      const laps = previous.slice();
      laps[2] = { ...laps[2], ...patch } as LineLap;
      expect(process([...laps, ...current]).frozen).toMatchObject({
        status: "refused",
        reason: "no-fit",
        features: { forecast: { targetLap: 5 } },
      });
    }
    const frozen = process([...previous, ...current]).frozen;
    expect(frozen?.status).toBe("issued");
    const target = rows(21).slice(3, 5);
    const delayed = processLineWindow({ laps: [...previous, ...current, ...target], source: current[2].revision,
      asOf: target[1].knownAt, since: 0, token: "fixture" });
    expect(delayed.frozen).toMatchObject({ status: "refused", reason: "inputs-unavailable" });
    const saved = JSON.parse(JSON.stringify(frozen));
    current[2].frozen = saved;
    current[2].confirmedAt = current[2].knownAt + 10;
    target[1].regime = "caution";
    const later = [...previous, ...current, ...target];
    expect(process(later)).toMatchObject({
      attempt: { status: "paired", id: current[2].revision, regime: "free" },
      summary: { paired: 1, scoredRaces: 1 },
    });
    expect(process(later.slice(1)).attempt).toMatchObject({ status: "refused", reason: "invalidated" });
    current[2].confirmedAt = target[1].startedAt;
    expect(process(later).attempt).toMatchObject({ status: "refused", reason: "not-pairable" });
  });
});
