import { runFuelCycle } from "./loop.ts";

const id = "00000000-0000-4000-8000-000000000001", t = 1800000000000;
const envelope = { id, owner: id, device: id, policyVersion: 1, knownAt: t + 101000,
  collectionStartedAt: t - 1000, allowed: true, superseded: false, sessionType: "Race" };
const facts = { ...envelope, driver: "d", car: "c", track: 1, layout: "x", sessionKey: "a:b", lap: 3,
  startedAt: t, endedAt: t + 100000, samples: 1000, maxGapSeconds: 0.1, validDurationSeconds: 99.9,
  lapDurationSeconds: 100, fuelStartLitres: 30, fuelEndLitres: 27 };
const observation = { version: 2, capture: { deviceId: id },
  context: { carId: "c", trackId: 1, trackConfig: "x", sessionNumber: 1, sessionUniqueId: 2 },
  interval: { samples: 1000, maxGapSeconds: 0.1, unknownSeconds: 0, edgeBeforeSeconds: 0, edgeAfterSeconds: 0.1 },
  fuelQuality: { driverId: "d", pitRoad: false, refuel: false, driverChanged: false, resetOrTow: false } };
const payload = { lap_number: 3, complete: true, aggregation_version: 1, segment_id: "seg",
  delivered_session_id: "a", observed_session_id: "b", started_at: new Date(t).toISOString(),
  ended_at: new Date(t + 100000).toISOString(), fuel_start_litres: 30, fuel_end_litres: 27 };
const legacy = { ...envelope, route: "legacy11", payload };
const client = { ...envelope, route: "v2", payload: { ...payload, observation } };

async function check(source: unknown, expected: string[], server = facts) {
  const calls: string[] = [];
  const replies: Record<string, unknown> = {
    claim_jobs: [{ kind: "source_validate" }], line_source: null, fuel_worker_source: source, fuel_worker_server_source: server,
    fuel_worker_record: true, fuel_worker_record_server: true,
    fuel_worker_window: { observations: [], forecasts: [], examples: [] }, finish_job: { ok: true },
  };
  const result = await runFuelCycle({ call<T>(key: string) {
    calls.push(key); return Promise.resolve(replies[key] as T);
  } });
  const recorded = expected.some(k => k.startsWith("fuel_worker_record"));
  const wanted = ["claim_jobs", "line_source", "fuel_worker_source", ...expected,
    ...(recorded ? ["fuel_worker_window", "fuel_worker_window"] : []), "finish_job"];
  if (result.retries || result.observations !== Number(recorded) || String(wanted) !== String(calls)) {
    throw new Error(`unexpected calls: ${calls}`);
  }
}
Deno.test("denied evidence never asks the legacy reader or opens a fit window", async () => {
  for (const o of [null, {}, { ...observation, version: 1 }, { ...observation, lineV1: null },
    { ...observation, lineV1: { sessionType: "Race" } }, { ...observation, fuelQuality: {} },
    { ...observation, pitRoad: { value: true } }, { ...observation, refuel: { positiveSteps: 1 } },
    { ...observation, driverNameContinuity: { value: "changed" } },
    { ...observation, fuelQuality: { ...observation.fuelQuality, resetOrTow: true } }]) {
    for (const route of ["v2", "legacy11"]) await check({ ...client, route, payload: { ...payload, observation: o } }, []);
  }
  for (const patch of [{ route: undefined }, { sessionType: "Practice" }, { superseded: true }, { allowed: false }]) {
    for (const source of [legacy, client]) await check({ ...source, ...patch }, []);
  }
  await check({ ...client, payload }, []);
});
Deno.test("only an explicitly admitted .11 may use same-revision server facts", async () => {
  await check({ ...legacy, payload: { ...payload, pit_lap: true } }, []);
  for (const patch of [{ id: id.replace(/1$/, "2") }, { policyVersion: 2 }, { knownAt: t + 102000 },
    { lap: 4 }, { sessionKey: "a:c" }, { fuelEndLitres: 26 }]) {
    await check(legacy, ["fuel_worker_server_source"], { ...facts, ...patch });
  }
  await check(legacy, ["fuel_worker_server_source", "fuel_worker_record_server"]);
  await check(client, ["fuel_worker_record"]);
});
Deno.test("line refusals terminate before old qualification", async () => {
  const seen: string[] = [];
  await runFuelCycle({ call<T>(key: string) {
    seen.push(key);
    return Promise.resolve((key === "claim_jobs" ? [{kind:"source_validate"}] : key === "line_source" ? {blocked:true} : {ok:true}) as T);
  }});
  if (seen.join() !== "claim_jobs,line_source,finish_job") throw new Error(seen.join());
});

Deno.test("withdrawal at line finish never requests a second outcome", async () => {
  for (const wait of [false, true]) {
    const outcomes: unknown[][] = [];
    const result = await runFuelCycle({ call<T>(key: string, args: unknown[]) {
      if (key === "finish_job") outcomes.push(args.slice(2));
      return Promise.resolve((key === "claim_jobs" ? [{kind:"source_validate"}] : key === "line_source"
        ? {blocked:true, retry:wait ? "stale_frame" : undefined} : {ok:false, error:"policy_revoked"}) as T);
    }});
    if (result.retries || JSON.stringify(outcomes) !== JSON.stringify([wait ? ["retry", "stale_frame"] : ["done", null]])) {
      throw new Error("unexpected retry on withdrawal");
    }
  }
});

Deno.test("a mixed claim materializes all captures before reading the line window", async () => {
  const calls: string[] = [];
  const jobs = ["source_validate", "materialize_capture_batch", "materialize_capture_batch"]
    .map((kind, job_id) => ({ kind, job_id }));
  const result = await runFuelCycle({ call<T>(key: string) {
    calls.push(key);
    return Promise.resolve((key === "claim_jobs" ? jobs : key === "line_source" ? { blocked: true } : { ok: true }) as T);
  } });
  if (result.retries || calls.join() !== "claim_jobs,materialize_capture_batch,materialize_capture_batch,line_source,finish_job") {
    throw new Error(`unexpected calls: ${calls}`);
  }
});
