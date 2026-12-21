import { describe, expect, it } from "vitest";
import { mapLearnedPitLoss, pitLossScope } from "./learnedPitLoss";

const frame = { transportSessionId: "transport", session: { sessionType: "Race", isInCar: true, observedSessionId: "sim-sub123-s1" },
  identity: { currentDriverId: "123", carId: "gt3", trackId: 42, trackName: "Spa" } };

describe("pitLossScope", () => {
  it("gebruikt de layout-ID en vereist een eigen raceframe", () => {
    expect(pitLossScope("me", "me", frame, "key")).toMatchObject({ driver: "123", car: "gt3", trackId: 42 });
    for (const owner of [undefined, null, "other"]) expect(pitLossScope("me", owner, frame, "key")).toBeNull();
    for (const sessionType of ["Practice", "Offline Testing", undefined]) {
      expect(pitLossScope("me", "me", { ...frame, session: { ...frame.session, sessionType } }, "key")).toBeNull();
    }
    expect(pitLossScope("me", "me", { ...frame, transportSessionId: "" }, "key")).toBeNull();
  });
  it.each([undefined, false])("weigert isInCar=%s", isInCar => {
    expect(pitLossScope("me", "me", { ...frame, session: { ...frame.session, isInCar } }, "key")).toBeNull();
  });
  it.each([undefined, null, "", "race-1", "sim-sub0-s1", "sim-event01-s1", "sim-uid12345678901234567890-s2",
    "sim-sub1-s12345", "sim-sub1-s1 ", " sim-sub1-s1", "sim-sub1-s1\n"])("weigert sessie %j", observedSessionId => {
    expect(pitLossScope("me", "me", { ...frame, session: { ...frame.session, observedSessionId } }, "key")).toBeNull();
  });
  it.each(["sim-uid1234567890123456789-s9999", "sim-event1-s0", "sim-sub123-s2"])("wisselt scope voor %s", observedSessionId => {
    const next = pitLossScope("me", "me", { ...frame, session: { ...frame.session, observedSessionId } }, "key");
    expect(next).not.toBeNull();
    expect(next).not.toEqual(pitLossScope("me", "me", frame, "key"));
  });
  it.each([{ currentDriverId: " " }, { carId: "" }, { trackId: null }, { trackId: 0 }, { trackId: 1.2 }, { trackId: Infinity }])(
    "weigert onvolledige identiteit %j", change => {
      expect(pitLossScope("me", "me", { ...frame, identity: { ...frame.identity, ...change } }, "key")).toBeNull();
    });
});

describe("mapLearnedPitLoss", () => {
  it("houdt de laatste meting apart van de persoonlijke mediaan", () => {
    expect(mapLearnedPitLoss({ source: "personal", samples: 4, laneSeconds: 47, standingSeconds: 14,
      stretchSeconds: 12.5, lossSeconds: 34.5, lastLaneSeconds: 40, lastStandingSeconds: 0, lastLossSeconds: 27 }))
      .toEqual({ source: "personal", samples: 4, lossSeconds: 34.5, lastLaneSeconds: 40, lastStandingSeconds: 0 });
  });
  it("gebruikt geen circuitprior, losse stop of bruto mediaan als vervanging", () => {
    const result = mapLearnedPitLoss({ source: "insufficient", samples: 2, laneSeconds: 46, lossSeconds: 35,
      lastLossSeconds: 33, circuit: { source: "circuit", samples: 6, lossSeconds: 36.55 } });
    expect(result).toMatchObject({ lossSeconds: null, lastLaneSeconds: null, lastStandingSeconds: null });
    expect(mapLearnedPitLoss({ source: "none", samples: 0 })?.lossSeconds).toBeNull();
  });
  it("bewaakt de grenzen van de v2-metingen", () => {
    for (const lossSeconds of [0, 300]) expect(mapLearnedPitLoss({ source: "personal", samples: 3, lossSeconds })).toBeNull();
    for (const lastLaneSeconds of [2, 301]) expect(mapLearnedPitLoss({ source: "insufficient", samples: 0, lastLaneSeconds }))
      .toMatchObject({ lastLaneSeconds: null, lastStandingSeconds: null });
    for (const lastStandingSeconds of [200, 181, -1, NaN]) expect(mapLearnedPitLoss({
      source: "insufficient", samples: 1, lastLaneSeconds: 200, lastStandingSeconds,
    })).toMatchObject({ lastLaneSeconds: 200, lastStandingSeconds: null });
  });
  it("weigert ongeldige aantallen, tijden en onbevoegde antwoorden", () => {
    for (const samples of [2, 3.5, 51, null, "3"]) expect(mapLearnedPitLoss({ source: "personal", samples, lossSeconds: 33 })).toBeNull();
    for (const lossSeconds of [-1, null, Infinity, NaN, "33"]) expect(mapLearnedPitLoss({ source: "personal", samples: 4, lossSeconds })).toBeNull();
    for (const source of ["guessed", "unauthenticated", "missing_context", "circuit"]) {
      expect(mapLearnedPitLoss({ source, samples: 4, lastLaneSeconds: 42 })).toBeNull();
    }
    for (const raw of [null, "personal", []]) expect(mapLearnedPitLoss(raw)).toBeNull();
  });
});
