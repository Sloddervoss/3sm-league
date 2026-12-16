import { readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseTelemetryV3Envelope } from "../../supabase/functions/_shared/simhub";
import { snapshotDto } from "../../supabase/functions/_shared/simhubAggregates";
import { resolveTelemetryContext } from "../../supabase/functions/simhub-ingest-v3/context";
import { buildStrategySnapshot } from "../features/endurance/pitwall/strategy/snapshot";
import { advise } from "../features/endurance/pitwall/strategy/advise";
import type { V3Normalized } from "../features/endurance/pitwall/pitwallHelpers";

const envelope = () => ({
  protocolVersion: 3,
  sequence: 1,
  capturedAt: "2026-10-25T12:00:00Z",
  transportSessionId: "test-session",
  identity: {
    currentDriverId: null,
    currentDriverName: "Driver QA",
    carId: null,
    carName: null,
    trackName: "Spa-Francorchamps",
    trackConfig: "Grand Prix",
  },
  session: {
    isInCar: true,
    sessionTimeSeconds: 10,
    sessionTimeRemainingSeconds: 100,
    sessionLapsRemaining: null,
    flags: ["green"],
    sessionState: "racing",
  },
  timing: { currentLapElapsedSeconds: 10, lastLapTimeSeconds: null, bestLapTimeSeconds: null, completedLaps: 0 },
  position: { position: null, classPosition: null, gapToLeaderSeconds: null },
  track: { lapDistancePct: 0, trackSurface: "on_track", onPitRoad: false },
  fuel: { fuelLitres: 50, fuelPct: null },
  raceState: { incidents: 0 },
  pitService: { pitServiceFlagsRaw: null, requiredRepairSeconds: null, optionalRepairSeconds: null },
});
describe("pit visits stay optional but the four measurements are mandatory", () => {
  const row = { entryPct: 0.96, exitPct: 0.04, laneSeconds: 34, standingSeconds: 0 };
  it("preserves measured race visits up to the SQL snapshot boundary", () => {
    const source = process.env.PIT_VISIT_CSHARP;
    const output = process.env.PIT_VISIT_PARSED;
    if (output && !source) throw new Error("SQL fixture export requires C# input");
    const raw = source ? JSON.parse(readFileSync(source, "utf8").replace(/^\uFEFF/, "")) : [{ ...row, stretchSeconds: 10 }];
    const visits = Array.isArray(raw) ? raw : raw.pitVisits;
    expect(Array.isArray(visits) && visits.length > 0).toBe(true);
    const base = envelope();
    const frame = source ? raw : { ...base,
      identity: { ...base.identity, trackId: 249, trackConfig: null, currentDriverId: "123", carId: "42" },
      session: { ...base.session, observedSessionId: "sim-sub12345-s2", sessionType: "Race" }, pitVisits: visits,
    };
    const dto = snapshotDto(parseTelemetryV3Envelope(frame));
    expect(dto.identity).toMatchObject({ trackId: frame.identity.trackId, currentDriverId: frame.identity.currentDriverId, carId: frame.identity.carId });
    expect(dto.session).toMatchObject({ observedSessionId: "sim-sub12345-s2", sessionType: "Race", isInCar: true });
    expect(dto.pitVisits).toMatchObject(visits);
    expect(visits.some((v: {stretchSeconds?: number}) => Number(v.stretchSeconds) > 0)).toBe(true);
    if (output) writeFileSync(output, JSON.stringify(dto.pitVisits), { flag: "wx", mode: 0o600 });
  });
  it("keeps zero standing time and a wraparound", () => {
    expect(parseTelemetryV3Envelope({ ...envelope(), pitVisits: [row] }).pitVisits?.[0]).toMatchObject(row);
  });
  it.each(Object.keys(row))("drops only the block if %s is null", key => {
    const parsed = parseTelemetryV3Envelope({ ...envelope(), pitVisits: [{ ...row, [key]: null }] });
    expect(parsed.pitVisits).toBeNull();
    expect(parsed.sequence).toBe(1);
  });
});

const deviceRow = {
    id: "device-1",
    owner_user_id: "user-1",
    race_id: null,
    team_id: null,
    endurance_event_id: null,
    endurance_team_id: null,
    device_status: null,
    device_role: null,
    revoked_at: null,
    connector_id: null,
    device_name: null,
  };
const fakeClient = {
    from: (_table: string) => ({
      select: (_cols: string) => ({
        eq: (_col: string, _value: unknown) => ({
          maybeSingle: async () => ({ data: deviceRow as unknown, error: null as unknown }),
        }),
      }),
    }),
    rpc: async (_fn: string, _params: Record<string, unknown>) => ({ data: null as unknown, error: null as unknown }),
  };
const resolve = (payload: unknown) =>
    resolveTelemetryContext("t".repeat(48), payload, fakeClient, async () => "token-hash");

const read = (wire: unknown) => {
  const v3 = snapshotDto(parseTelemetryV3Envelope(wire)) as V3Normalized;
  const snapshot = buildStrategySnapshot({ v3, strategy: null, nowMs: Date.parse(v3.capturedAt!) });
  return { v3, snapshot, result: advise(snapshot) };
};
const plugin = () => readFileSync("tools/simhub-plugin/3SM.EnduranceConnector/EnduranceConnectorPlugin.cs", "utf8");
const exportPath = process.env.PITWALL_CSHARP_FRAMES;
const frames = exportPath ? JSON.parse(readFileSync(exportPath, "utf8")) : null;

describe("Pitwall V3 — session to ordinary reader", () => {
  it.each([["ended", "cool_down"], ["garage", "not_in_world"], ["gridding", "warmup"],
    ["formation", "parade_laps"], ["countdown", "parade_laps"], ["fullcourseyellow", "unknown"],
    ["checkered", "checkered"], ["racing", "racing"], ["cool_down", "cool_down"]])("maps %s", (state, expected) => {
    const event = envelope();
    event.session.sessionState = state;
    const { v3, result } = read(event);
    expect(v3.session?.sessionState).toBe(expected);
    if (expected === "cool_down") expect(result.reasonCode).toBe("race_finished");
    if (expected === "checkered") expect(result.reasonCode).toBe("finish_pending");
    if (["not_in_world", "parade_laps", "warmup"].includes(expected)) expect(result.reasonCode).toBe("pre_race");
  });
  it.each([null, "finished", "end", "coolDown", "constructor", 6, true])("rejects undeclared state %s", state => {
    const e = envelope();
    expect(() => read({ ...e, session: { ...e.session, sessionState: state } })).toThrow(/sessionState/);
  });
  it("a bare flag with a racing state cannot confirm a finish or issue another stop", () => {
    const e = envelope();
    e.session.flags = ["checkered"];
    expect(read(e).result).toMatchObject({reasonCode: "finish_pending", fuelToAddLitres: null});
  });
  it("wires CaptureV3 directly to the tested reader", () => {
    expect(plugin()).toMatch(/^\s*SessionState = rawChannels\.ReadSessionPhase\(\),/m);
  });
  it.skipIf(!frames)("ingests full C# frames, including checkered then cool down", async () => {
    expect(frames.states).toHaveLength(7);
    const reasons = [];
    for (const event of frames.states) {
      const ctx = await resolve(event);
      expect(ctx.result).toBe("accepted_device_context");
      expect(ctx.normalized?.session.sessionState).toBe(event.session.sessionState);
      reasons.push(read(event).result.reasonCode);
    }
    expect(reasons.slice(-2)).toEqual(["finish_pending", "race_finished"]);
  });
});

// These are recorded fields in a fixture envelope, not a live SimHub race.
const replay = process.env.PITWALL_REPLAY_DIR;
it.skipIf(!replay)("checks recorded transitions against the C# phase reader and V3 advice", async () => {
  const codes = readFileSync(`${replay}/phase.txt`, "utf8").trim().split(/\s+/).map(Number);
  const events = JSON.parse(readFileSync(`${replay}/phase.json`, "utf8"));
  expect(events).toHaveLength(codes.length);
  expect(codes).toContain(5);
  expect(codes).toContain(6);
  for (const [i, event] of events.entries()) {
    const ctx = await resolve(event);
    expect(ctx.result).toBe("accepted_device_context");
    expect(ctx.normalized?.session.sessionState).toBe(
      ["unknown", "not_in_world", "warmup", "parade_laps", "racing", "checkered", "cool_down"][codes[i]]);
    if (codes[i] === 5) expect(read(event).result.reasonCode).toBe("finish_pending");
    if (codes[i] === 6) expect(read(event).result.reasonCode).toBe("race_finished");
  }
});

const race = () => {
  const base = envelope();
  return {
    ...base,
    identity: { ...base.identity, trackId: 42, carId: "gt3", currentDriverId: "qa" },
    session: { ...base.session, sessionType: "Race", observedSessionId: "sim-sub20-s1", pitLaneOpen: true,
      sessionTimeRemainingSeconds: null, sessionLapsRemaining: 60 },
    timing: { ...base.timing, completedLaps: 10, lastLapTimeSeconds: 90 },
    track: { ...base.track, lapDistancePct: 0.4 },
    fuel: { ...base.fuel, fuelLitres: 30, fuelCapacityLitres: 100, fuelPerLapLitres: 3 },
    stopEvidence: {
      revision: 1, transportSessionId: base.transportSessionId, sequence: 1, observedSessionId: "sim-sub20-s1",
      trackId: 42, carId: "gt3", currentDriverId: "qa", sessionTimeSeconds: 10, completedLaps: 10,
      lapDistancePct: 0.4, fuelLitres: 30, fuelLevelPct: 0.3, driverCarFuelMaxLtr: 100,
      driverCarMaxFuelPct: 0.5, classMaxFuelPct: 0.5, driverPitTrkPct: 0.05,
      entryPct: 0.95, stallPct: 0.0501, exitPct: 0.1, visitEndSeconds: 9,
    },
  };
};

describe("Pitwall stop evidence, from V3 to the announced stop", () => {
  it("uses the physical denominator once, never presents a quantity without an increment", () => {
    const {snapshot, result} = read(race());
    expect(snapshot.sessionFuelLimitLitres).toBe(50);
    expect(snapshot.tankCapacityLitres).toBe(100);
    expect(result).toMatchObject({ decision: "PIT_IN_LAPS", lapsUntilPit: 8, fuelToAddLitres: null });
    expect(result.stopProjection).toMatchObject({ reasonCode: "unknown_fill_step", lapsToBox: 7.65,
      roomNowLitres: 20, roomAtArrivalLitres: 42.95, boxReachable: true, targetAfterServiceLitres: null });
    expect(result.stopProjection?.arrivalLitres).toBeCloseTo(7.05);
    expect(result.stopProjection?.race?.finishFeasible).not.toBe(true);
  });
  it("updates the passage with the plan, handles a box before the line and rejects a missed entry", () => {
    const e = race();
    e.fuel.fuelPerLapLitres = 4;
    expect(read(e).result.stopProjection?.lapsToBox).toBeCloseTo(5.65);
    e.fuel.fuelLitres = e.stopEvidence.fuelLitres = 4;
    e.stopEvidence.fuelLevelPct = 0.04;
    expect(read(e).result).toMatchObject({ decision: "PIT_THIS_LAP", stopProjection: {lapsToBox: 0.65} });
    Object.assign(e.stopEvidence, { entryPct: 0.88, driverPitTrkPct: 0.96, stallPct: 0.96, exitPct: 0.99 });
    expect(read(e).result.stopProjection?.lapsToBox).toBeCloseTo(0.56);
    e.track.lapDistancePct = e.stopEvidence.lapDistancePct = 0.91;
    expect(read(e).result.stopProjection?.reasonCode).toBe("unknown_distance");
    e.track.onPitRoad = true;
    expect(read(e).result).toMatchObject({reasonCode:"pit_lane",stopProjection:null});
    e.track.onPitRoad = false;
    e.fuel.fuelLitres = e.stopEvidence.fuelLitres = 40;
    e.stopEvidence.fuelLevelPct = 0.4;
    e.track.lapDistancePct = e.stopEvidence.lapDistancePct = 0.25;
    expect(read(e).result.stopProjection?.lapsToBox).toBeCloseTo(7.71);
  });
  it("never rolls a late box back one lap to make it fit", () => {
    const e = race();
    e.track.lapDistancePct = e.stopEvidence.lapDistancePct = 0.01;
    expect(read(e).result.stopProjection?.reasonCode).toBe("contradictory_distance");
  });
  it("separates no margin and physical shortfall from an unknown step", () => {
    const e = race();
    for (const [fuel, code] of [[1.95,"no_arrival_margin"], [0.9,"box_unreachable"]] as const) {
      e.fuel.fuelLitres = e.stopEvidence.fuelLitres = fuel;
      e.stopEvidence.fuelLevelPct = fuel / 100;
      expect(read(e).result.stopProjection).toMatchObject({reasonCode:code, boxReachable:false, fuelToAddLitres:null});
    }
  });
  it.each([{driverCarMaxFuelPct:0.8},{classMaxFuelPct:null},{fuelLevelPct:0.6},
    {driverCarFuelMaxLtr:50},{driverCarMaxFuelPct:0.25,classMaxFuelPct:0.25}])("no fallback to physical volume %j", change => {
    const e = race(); Object.assign(e.stopEvidence, change);
    expect(read(e).result.stopProjection?.reasonCode).toBe("unknown_limit");
  });
  it.each([{entryPct:null}, {visitEndSeconds:11}, {exitPct:0.01}, {stallPct:0.09}, {driverPitTrkPct:null}])(
    "preserves the independent limit without a valid passage %j", change => {
      const e=race(); Object.assign(e.stopEvidence, change);
      const {result,snapshot}=read(e);
      expect(snapshot.sessionFuelLimitLitres).toBe(50);
      expect(result.stopProjection?.reasonCode).toBe("unknown_distance");
    });
  it.each([{revision:2},{transportSessionId:"other"},{sequence:2},{observedSessionId:"sim-sub20-s0"},
    {carId:"other"},{currentDriverId:"other"},{trackId:99},{completedLaps:11},{lapDistancePct:0.3},
    {sessionTimeSeconds:11},{fuelLitres:29},{fuelFillStepLitres:1},{ownerUserId:"forged"},{lapsToPitBox:8}])(
    "drops foreign or injected evidence, not the frame %j", change => {
      const e=race(); Object.assign(e.stopEvidence, change);
      const {v3,result} = read(e);
      expect(v3.stopEvidence).toBeNull();
      expect(result).toMatchObject({lapsUntilPit:8,fuelToAddLitres:null,stopProjection:{reasonCode:"unknown_distance"}});
    });
  it("does not revive a stale block on a later read or in a different context", () => {
    const {v3}=read(race());
    const now=Date.parse(v3.capturedAt!);
    for (const x of [{...v3,sequence:2},{...v3,identity:{...v3.identity,carId:"other"}},
      {...v3, session:{...v3.session, sessionType:"Practice"}}, {...v3, session:{...v3.session,pitLaneOpen:false}},
      {...v3,track:{...v3.track,onPitRoad:null}},{...v3, session:{...v3.session,isInCar:false}}]) {
      expect(advise(buildStrategySnapshot({v3:x as V3Normalized,strategy:null,nowMs:now})).stopProjection?.arrivalLitres).toBeNull();
    }
    for (const dt of [-1,3000,5001]) {
      expect(buildStrategySnapshot({v3,strategy:null,nowMs:now+dt}).sessionFuelLimitLitres).toBeNull();
    }
  });
  it("ignores arbitrary optional data and needs no extension to read old frames", () => {
    for(const block of [undefined,null,{},2,[],"text",{...race().stopEvidence,entryPct:NaN}]) {
      const {result,v3}=read({...race(),stopEvidence:block});
      expect(v3.stopEvidence).toBeNull();
      expect(result.fuelToAddLitres).toBeNull();
      expect(result.lapsUntilPit).toBe(8);
    }
  });
  it.skipIf(!replay)("keeps recorded restricted capacities precise across V3", () => {
    const samples = JSON.parse(readFileSync(`${replay}/measured.json`, "utf8"));
    expect(samples.length).toBeGreaterThan(0);
    for (const { driverCarFuelMaxLtr, fuelLitres, driverCarMaxFuelPct, classMaxFuelPct, fuelLevelPct } of samples) {
      const event = race();
      Object.assign(event.fuel, { fuelLitres, fuelCapacityLitres: driverCarFuelMaxLtr });
      Object.assign(event.stopEvidence, { driverCarFuelMaxLtr, fuelLitres, driverCarMaxFuelPct, classMaxFuelPct, fuelLevelPct });
      const { snapshot, result } = read(event);
      expect(snapshot.sessionFuelLimitLitres).toBeCloseTo(driverCarFuelMaxLtr * classMaxFuelPct, 8);
      expect(result.fuelToAddLitres).toBeNull();
      event.fuel.fuelCapacityLitres = driverCarFuelMaxLtr * classMaxFuelPct;
      expect(read(event).snapshot.sessionFuelLimitLitres).toBeNull();
    }
  });
  it("wires both actual senders after pace and measurements", () => {
    expect(plugin()).toMatch(/frame\.StopEvidence = _pitwallWire\.Observe\(frame, rawChannels, evidence\);/);
    expect(plugin().match(/PitwallWire\.AppendWithinBudget\(/g)).toHaveLength(2);
  });
  it.skipIf(!frames)("consumes the exact producer JSON, capability and real context normalization", async () => {
    for (const [i,event] of frames.stops.entries()) {
      const ctx = await resolve(event);
      expect(ctx.result).toBe("accepted_device_context");
      expect(ctx.normalized?.capabilities?.supported.stopEvidence).toBe(1);
      const v3 = snapshotDto(ctx.normalized!) as V3Normalized;
      const snap = buildStrategySnapshot({v3,strategy:null,nowMs:Date.parse(v3.capturedAt!)});
      const result = advise(snap);
      expect(snap.sessionFuelLimitLitres).toBe(50);
      expect(result.stopProjection?.reasonCode).toBe(i===0?"unknown_distance":"unknown_fill_step");
      if (i===1) expect(result.stopProjection?.arrivalLitres).toBeCloseTo(7.05);
      expect(result.fuelToAddLitres).toBeNull();
    }
    expect(frames.stops).toHaveLength(2);
  });
});

// Isolated schema-only clone. No production credentials, network or live RPC.
const engine = process.env.PGLITE_MODULE;
it.skipIf(!frames || !engine)("persists and projects the C# passage, then drops it on an old sender", async () => {
  const { PGlite } = await import(/* @vite-ignore */ engine!);
  const { createRoles, loadProductionClone } = await import("../../supabase/tests/support/production-clone.mjs");
  const db = await PGlite.create();
  try {
    await createRoles(db);
    await loadProductionClone(db, "supabase/tests/fixtures/simhub-production-schema-20261121.sql.gz");
    const token = "a".repeat(64);
    await db.exec(`SET request.jwt.claim.role='service_role';
      INSERT INTO auth.users (id, email) VALUES ('11111111-1111-4111-8111-111111111111','qa@example.test');
      INSERT INTO public.simhub_devices(id,owner_user_id,token_hash,connector_id,device_name,device_status)
      VALUES(gen_random_uuid(),'11111111-1111-4111-8111-111111111111','${token}','conn-1','QA','inactive');`);
    const input = frames.stops[1];
    const legacy = { ...input, sequence: input.sequence + 1 };
    delete legacy.stopEvidence;
    for (const [i, event] of [input, legacy].entries()) {
      const capturedAt = new Date(Date.now() + i * 1000).toISOString();
      const ctx = await resolve({ ...event, capturedAt });
      expect(ctx.result).toBe("accepted_device_context");
      const dto = snapshotDto(ctx.normalized!);
      await db.exec("UPDATE public.simhub_devices SET last_seen_at=now()-interval '2 seconds'");
      const response = await db.query(`SELECT result FROM public.simhub_persist_v3(
        $1,$2,$3,$4,$5::jsonb,$6,null,null)`,
        [token,event.transportSessionId,event.sequence,capturedAt,JSON.stringify(dto),"0.7.6.4"]);
      expect(response.rows[0].result).toBe("accepted");
      const latest = await db.query("SELECT public.simhub_pace_project_v1(v3_normalized) AS data FROM public.simhub_telemetry_latest");
      expect(latest.rows).toHaveLength(1);
      const v3 = latest.rows[0].data;
      expect(v3.sequence).toBe(event.sequence);
      expect(v3.stopEvidence ?? null).toEqual(event.stopEvidence ?? null);
      const result = advise(buildStrategySnapshot({ v3, strategy: null, nowMs: Date.parse(capturedAt) }));
      if (!i) expect(result.stopProjection?.arrivalLitres).toBeCloseTo(7.05);
      else expect(result.stopProjection?.arrivalLitres).toBeNull();
      expect(result.fuelToAddLitres).toBeNull();
    }
  } finally { await db.close(); }
}, 60000);
