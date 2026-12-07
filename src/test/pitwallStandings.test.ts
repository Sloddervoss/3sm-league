import { describe, expect, it } from "vitest";
import { deriveStandings, renderGap, renderPosition } from "../features/endurance/pitwall/standings";
import type { V3Normalized, V3Opponent } from "../features/endurance/pitwall/pitwallHelpers";

const opp = (o: Partial<V3Opponent> & { id: string }): V3Opponent => ({
  connected: true, isPlayer: false, ...o,
});

const mkV3 = (opponents: V3Opponent[], position?: number, classPosition?: number): V3Normalized => ({
  position: position != null ? { position, classPosition } : undefined,
  opponents,
});

describe("0.4.2 standings derivation", () => {
  it("returns noData + empty when no opponents array", () => {
    const d = deriveStandings({});
    expect(d.noData).toBe(true);
    expect(d.rows).toEqual([]);
    expect(d.ahead).toBeNull();
    expect(d.behind).toBeNull();
  });

  it("sorts rows by overall position asc, player first when tied", () => {
    const d = deriveStandings(mkV3([
      opp({ id: "b", position: 2 }),
      opp({ id: "player", position: 2, isPlayer: true }),
      opp({ id: "a", position: 1 }),
    ], 2));
    expect(d.rows.map((r) => r.id)).toEqual(["a", "player", "b"]);
    expect(d.rows[1].isPlayer).toBe(true);
  });

  it("selects directly ahead (nearest lower position) and behind (nearest higher position)", () => {
    const d = deriveStandings(mkV3([
      opp({ id: "p1", position: 1 }),
      opp({ id: "p5", position: 5 }),
      opp({ id: "player", position: 3, isPlayer: true }),
      opp({ id: "p2", position: 2 }),
      opp({ id: "p7", position: 7 }),
    ], 3));
    expect(d.ahead?.id).toBe("p2");
    expect(d.behind?.id).toBe("p5");
  });

  it("excludes disconnected and player rows from ahead/behind", () => {
    const d = deriveStandings(mkV3([
      opp({ id: "p1", position: 2 }),
      opp({ id: "disc", position: 2, connected: false }),
      opp({ id: "player", position: 3, isPlayer: true }),
      opp({ id: "p5", position: 5 }),
    ], 3));
    expect(d.ahead?.id).toBe("p1");
    expect(d.behind?.id).toBe("p5");
  });

  it("returns null ahead/behind when positions missing or none relevant", () => {
    const d = deriveStandings(mkV3([opp({ id: "x", connected: true })], 3));
    expect(d.ahead).toBeNull();
    expect(d.behind).toBeNull();
  });

  it("bounds rows to cap + player (no >40 from 0.4.1 ingest)", () => {
    const many = Array.from({ length: 45 }, (_, i) => opp({ id: `c${i}`, position: i + 1 }));
    const d = deriveStandings(mkV3(many, 1));
    expect(d.rows.length).toBeLessThanOrEqual(41);
  });

  it("renderGap / renderPosition handle null", () => {
    expect(renderGap(null)).toBe("—");
    expect(renderPosition(null)).toBe("—");
    expect(renderGap(opp({ id: "a", gapToPlayerSeconds: 2.1 }))).toBe("+2.1s");
    expect(renderGap(opp({ id: "a", gapToPlayerSeconds: 2.1, connected: false }))).toBe("—");
    expect(renderGap(opp({ id: "a", gapToPlayerSeconds: -786.8 }), false, false)).toBe("—");
    expect(renderPosition(6)).toBe("6");
  });

  it("own overall position prefers v3.position over player snapshot", () => {
    const d = deriveStandings(mkV3([opp({ id: "player", position: 10, isPlayer: true })], 6, 2));
    expect(d.overallPosition).toBe(6);
    expect(d.classPosition).toBe(2);
  });

  it("applies closing-rate trends to ahead/behind from the trends map", () => {
    const d = deriveStandings(mkV3([
      opp({ id: "p2", position: 2 }),
      opp({ id: "player", position: 3, isPlayer: true }),
      opp({ id: "p5", position: 5 }),
    ], 3), 40, { p2: 0.2, p5: -0.1 });
    expect(d.ahead?.id).toBe("p2");
    expect(d.aheadTrend).toBe(0.2);
    expect(d.behind?.id).toBe("p5");
    expect(d.behindTrend).toBe(-0.1);
  });

  it("trends default to null when no trends map provided", () => {
    const d = deriveStandings(mkV3([
      opp({ id: "p2", position: 2 }),
      opp({ id: "player", position: 3, isPlayer: true }),
      opp({ id: "p5", position: 5 }),
    ], 3));
    expect(d.aheadTrend).toBeNull();
    expect(d.behindTrend).toBeNull();
  });

  it("groepeert per klasse en sorteert binnen de klasse op klassepositie", () => {
    const d = deriveStandings(mkV3([
      opp({ id: "gt3-2", position: 3, carClass: "GT3", classPosition: 2 }),
      opp({ id: "lmp-1", position: 1, carClass: "LMP2", classPosition: 1 }),
      opp({ id: "gt3-1", position: 4, carClass: "GT3", classPosition: 1 }),
      opp({ id: "lmp-2", position: 2, carClass: "LMP2", classPosition: 2 }),
    ]));
    expect(d.rows.map((r) => r.id)).toEqual(["gt3-1", "gt3-2", "lmp-1", "lmp-2"]);
  });

  it("valt binnen een klasse terug op de algemene positie zonder klassepositie", () => {
    const d = deriveStandings(mkV3([
      opp({ id: "gt3-b", position: 6, carClass: "GT3" }),
      opp({ id: "gt3-a", position: 5, carClass: "GT3" }),
    ]));
    expect(d.rows.map((r) => r.id)).toEqual(["gt3-a", "gt3-b"]);
  });

  it("zet rijen zonder klasse achteraan", () => {
    const d = deriveStandings(mkV3([
      opp({ id: "geen-klasse", position: 1 }),
      opp({ id: "gt3", position: 2, carClass: "GT3", classPosition: 1 }),
    ]));
    expect(d.rows.map((r) => r.id)).toEqual(["gt3", "geen-klasse"]);
  });
});

describe("een ronde na een reset is geen rondetijd", () => {
  it("laat een laatste ronde die sneller is dan de beste weg", () => {
    const d = deriveStandings(mkV3([
      opp({ id: "jaimy", position: 2, lastLapSeconds: 115.583, bestLapSeconds: 120.279 }),
    ]));
    expect(d.rows[0].lastLapSeconds).toBeNull();
    expect((d.rows[0] as { lastLapInvalid?: boolean }).lastLapInvalid).toBe(true);
  });

  it("houdt een normale laatste ronde gewoon staan", () => {
    const d = deriveStandings(mkV3([
      opp({ id: "jaimy", position: 2, lastLapSeconds: 121.402, bestLapSeconds: 120.279 }),
    ]));
    expect(d.rows[0].lastLapSeconds).toBe(121.402);
    expect((d.rows[0] as { lastLapInvalid?: boolean }).lastLapInvalid).toBe(false);
  });

  it("toont de tijd als er nog geen beste ronde is", () => {
    const d = deriveStandings(mkV3([
      opp({ id: "jaimy", position: 2, lastLapSeconds: 121.402, bestLapSeconds: null }),
    ]));
    expect(d.rows[0].lastLapSeconds).toBe(121.402);
  });
});
