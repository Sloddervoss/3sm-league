import { renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import {
  SOURCE_HOLD_MS,
  resolveSource,
  sourceInputFromV3,
  sourceKeyFor,
  useSourceIdentity,
  type SourceInput,
  type SourceSnapshot,
} from "./sourceIdentity";

/**
 * De bronidentiteit bepaalt welke historie bewaard blijft. Deze tests leggen
 * de grens vast: een ontbrekend veld is onbekend en geen wissel, een andere
 * bekende waarde is dat wel. Rugnummer en weergavenaam zijn nooit identiteit.
 */
const volledig = (over: Partial<SourceInput> = {}): SourceInput => ({
  session: "s1",
  car: "c1",
  trackId: 596,
  trackConfig: "gp",
  trackName: "Circuit",
  driver: "d1",
  ...over,
});

const stap = (
  previous: SourceSnapshot | null,
  over: Partial<SourceInput> = {},
  now = 1_000,
  scope = "evt|team|actor",
) => resolveSource(previous, scope, volledig(over), now);

describe("bronidentiteit", () => {
  it("houdt een volledig frame als eerste bewezen stand", () => {
    const first = stap(null);
    expect(first.first).toBe(true);
    expect(first.changed).toBe(true);
    expect(first.verified).toBe(true);
    expect(first.parts).toEqual({ session: "s1", car: "c1", track: "id:596|gp" });
  });

  it("houdt de sleutel bij een kort ontbrekend veld en bewaart de historie", () => {
    const first = stap(null);
    const partial = stap(first, { session: null, car: null, trackId: null, trackConfig: null, trackName: null, driver: null }, 2_000);
    expect(partial.key).toBe(first.key);
    expect(partial.changed).toBe(false);
    expect(partial.held).toEqual(["session", "car", "track"]);
    expect(partial.verified).toBe(true);
  });

  it("wist de sleutel niet als een veld langer dan de hold ontbreekt", () => {
    const first = stap(null);
    const leeg = stap(
      first,
      { session: null, car: null, trackId: null, trackConfig: null, trackName: null },
      1_000 + SOURCE_HOLD_MS + 1,
    );
    expect(leeg.key).toBe(first.key);
    expect(leeg.held).toEqual([]);
    expect(leeg.verified).toBe(false);
    const hersteld = stap(leeg, {}, 1_000 + SOURCE_HOLD_MS + 2_000);
    expect(hersteld.key).toBe(first.key);
    expect(hersteld.verified).toBe(true);
  });

  it("laat een frame met alleen een tracknaam de id-sleutel niet wisselen", () => {
    const first = stap(null);
    const zonderId = stap(first, { trackId: null, trackName: "Circuit" }, 2_000);
    expect(zonderId.key).toBe(first.key);
    expect(zonderId.held).toContain("track");
    expect(zonderId.verified).toBe(true);
  });

  it("houdt de gekozen circuitrepresentatie vast als later een id verschijnt", () => {
    const naamEerst = resolveSource(null, "scope", {
      session: "s1", car: "c1", trackName: "Circuit", trackConfig: "gp",
    }, 1_000);
    const metId = resolveSource(naamEerst, "scope", {
      session: "s1", car: "c1", trackId: 596, trackName: "Circuit", trackConfig: "gp",
    }, 2_000);
    expect(metId.key).toBe(naamEerst.key);
    expect(metId.parts.track).toBe("name:Circuit|gp");
  });

  it("wisselt alleen op een andere bekende sessie, auto of circuit", () => {
    const first = stap(null);
    const session = stap(first, { session: "s2" }, 2_000);
    expect(session.key).not.toBe(first.key);
    expect(session.changed).toBe(true);
    expect(session.parts.car).toBe("c1");

    const car = stap(first, { car: "c2" }, 2_000);
    expect(car.key).not.toBe(first.key);
    expect(car.changed).toBe(true);

    const track = stap(first, { trackId: 597 }, 2_000);
    expect(track.key).not.toBe(first.key);
    expect(track.changed).toBe(true);
  });

  it("laat A → B → A → B voor de rijder de voertuigsleutel staan", () => {
    let state = stap(null);
    const key = state.key;
    for (const driver of ["d2", "d1", "d2"]) {
      state = stap(state, { driver }, 2_000);
      expect(state.key).toBe(key);
      expect(state.driverKey).toBe(driver);
      expect(state.changed).toBe(false);
    }
  });

  it("laat A → B → A → B voor de auto steeds opnieuw wisselen", () => {
    let state = stap(null);
    const keys = new Set([state.key]);
    for (const car of ["c2", "c1", "c2"]) {
      state = stap(state, { car }, 2_000);
      expect(state.parts.car).toBe(car);
      expect(state.changed).toBe(true);
      keys.add(state.key);
    }
    expect(keys.size).toBe(2);
    expect(state.parts.car).toBe("c2");
  });

  it("gebruikt hetzelfde autonummer niet als auto-identiteit", () => {
    const first = resolveSource(null, "scope", { ...volledig(), carNumber: "17" } as SourceInput, 1_000);
    const sameCar = resolveSource(first, "scope", { ...volledig(), carNumber: "17" } as SourceInput, 2_000);
    expect(sameCar.key).toBe(first.key);
    const otherCar = resolveSource(first, "scope", { ...volledig({ car: "c2" }), carNumber: "17" } as SourceInput, 2_000);
    expect(otherCar.key).not.toBe(first.key);
    expect(otherCar.changed).toBe(true);
  });

  it("reset bij een andere scope: uitloggen of een ander apparaat", () => {
    const first = stap(null);
    const otherUser = resolveSource(first, "evt|team|actor-2", volledig(), 2_000);
    expect(otherUser.first).toBe(true);
    expect(otherUser.key).not.toBe(first.key);
    const back = resolveSource(otherUser, "evt|team|actor", volledig(), 3_000);
    expect(back.key).toBe(first.key);
  });

  it("geeft na een refresh met hetzelfde frame dezelfde sleutel", () => {
    const before = resolveSource(null, "device|user|dev-1", volledig(), 1_000);
    const afterRefresh = resolveSource(null, "device|user|dev-1", volledig(), 5_000);
    expect(afterRefresh.key).toBe(before.key);
    expect(afterRefresh.first).toBe(true);
  });

  it("laat de ingest-sessie voorgaan en valt anders terug op de transport-sessie", () => {
    expect(sourceInputFromV3({ transportSessionId: "transport" }, { session: "ingest" }).session).toBe("ingest");
    expect(sourceInputFromV3({ transportSessionId: "transport" }, { session: null }).session).toBe("transport");
    expect(sourceInputFromV3({ transportSessionId: "transport" }, {}).session).toBe("transport");
  });

  it("leest de fysieke auto uit v3 en niet uit een rugnummer of naam", () => {
    const input = sourceInputFromV3({
      transportSessionId: "s1",
      identity: { carId: "car-id", carName: "Porsche 911", trackId: 1, trackConfig: "a", currentDriverId: "d1" },
    }, { car: "fallback-car" });
    expect(input.car).toBe("car-id");
    expect(input.driver).toBe("d1");
  });

  it("valt bij een ontbrekende v3-auto terug op hetzelfde frame se serverveld", () => {
    const input = sourceInputFromV3({ transportSessionId: "s1", identity: { trackName: "Circuit" } }, { car: "server-car", session: "s1" });
    expect(input.car).toBe("server-car");
  });

  it("bouwt een deterministische sleutel uit scope en delen", () => {
    const parts = { session: "s1", car: "c1", track: "id:1" };
    expect(sourceKeyFor("scope", parts)).toBe(sourceKeyFor("scope", { ...parts }));
    expect(sourceKeyFor("scope", parts)).not.toBe(sourceKeyFor("other", parts));
  });
});

describe("useSourceIdentity", () => {
  const render = (scope: string, frame: SourceInput, now: number) =>
    renderHook(({ scope, frame, now }: { scope: string; frame: SourceInput; now: number }) =>
      useSourceIdentity(scope, frame, now), { initialProps: { scope, frame, now } });

  it("houdt de sleutel over een leeg frame en wisselt pas bij een bewezen andere sessie", () => {
    const { result, rerender } = render("scope", volledig(), 1_000);
    const key = result.current.key;
    rerender({ scope: "scope", frame: {}, now: 2_000 });
    expect(result.current.key).toBe(key);
    expect(result.current.verified).toBe(true);
    rerender({ scope: "scope", frame: volledig({ session: "s2" }), now: 3_000 });
    expect(result.current.key).not.toBe(key);
    expect(result.current.changed).toBe(true);
  });
});
