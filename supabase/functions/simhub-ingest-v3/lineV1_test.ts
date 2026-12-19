// Run with NORMAL_OBSERVATION_FIXTURES from --only-normal-observation.
// This C# baseline predates lineV1; only the additional facts are test vectors.
import { deepStrictEqual as equal, ok } from "node:assert/strict";
import { parseLapObservation } from "../_shared/observationV1.ts";
import { parseLapSummariesReport } from "../_shared/simhubExtensions.ts";

const dir = Deno.env.get("NORMAL_OBSERVATION_FIXTURES");
if (!dir) throw new Error("Generate NORMAL_OBSERVATION_FIXTURES with --only-normal-observation first");
const row = JSON.parse(Deno.readTextFileSync(`${dir}/pipeline.row.json`));
const deviceId = row.observation.capture.deviceId;
const ownerUserId = "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const base = { ...row.observation, fuelQuality: { ...row.observation.fuelQuality, resetOrTow: false } };
const time = { sessionType: "Race", startMs: 0, endMs: 1500, startGapMs: 1, endGapMs: 250, regime: "free" };
const full = { ...time, startMl: 200, endMl: 0, coastMs: 0 };
const observation = { ...base, lineV1: full };

Deno.test("lineV1: exact v2 output; time, tank and coast independent", () => {
  for (const lineV1 of [time, full, { ...time, regime: "traffic", coastMs: 1500 },
    { ...time, startMs: 90000, endMs: 180000, startGapMs: 50, endGapMs: 50, startMl: 50000, endMl: 47000, coastMs: 1200 },
    { ...time, regime: "caution", sessionType: "Practice", startMl: 250000, endMl: 235000, endMs: 1000 },
    { ...time, regime: "unknown", sessionType: "Offline Testing", startMs: 2145683647, endMs: 2147483647 }]) {
    const raw = { ...base, lineV1 };
    equal(parseLapObservation(raw), { ok: true, observation: raw });
  }
});

Deno.test("lineV1: strict fields and bounds, never downgraded or accepted on legacy", () => {
  const options = { observationCapture: "on" as const, authenticatedDeviceId: deviceId };
  const legacy = { ...row, summaryUid: ownerUserId };
  delete legacy.observation;
  const bad: unknown[] = [null, [], 0, false, {}, { ...full, extra: 0 },
    { ...time, sessionType: "race" }, { ...time, regime: "Free" },
    { ...time, startMs: -1 }, { ...time, endMs: 999 }, { ...time, endMs: 1800001 },
    { ...time, startMs: 2147482000, endMs: 2147483648 },
    { ...full, startMl: 250001, endMl: 249001 }, { ...full, endMl: -1 },
    { ...full, startMl: 199 }, { ...full, startMl: 15001 }, { ...full, endMl: 500 },
    { ...full, coastMs: -1 }, { ...full, coastMs: 1501 }, { ...full, startMs: 500, coastMs: 1001 }];
  for (const key of Object.keys(full)) {
    const partial: Record<string, unknown> = { ...full };
    delete partial[key];
    if (key !== "coastMs") bad.push(partial);
    for (const value of [null, "1", true, 1.5, NaN, Infinity]) bad.push({ ...full, [key]: value });
  }
  for (const key of ["startGapMs", "endGapMs"]) for (const value of [0, 251]) bad.push({ ...full, [key]: value });
  for (const lineV1 of bad) {
    const invalid = { ...base, lineV1 };
    ok(!parseLapObservation(invalid).ok, JSON.stringify(lineV1));
    const report = parseLapSummariesReport([{ ...row, observation: invalid }, legacy], options);
    equal(report.acceptedIndexes, [1]);
    equal(report.rows.map(r => r.summaryUid), [legacy.summaryUid]);
  }
  const v1 = JSON.parse(Deno.readTextFileSync(`${dir}/v1.observation.json`));
  ok(!parseLapObservation({ ...v1, lineV1: full }).ok);
  equal(parseLapSummariesReport([{ ...legacy, lineV1: full }], options).rows, []);
  equal(parseLapSummariesReport([{ ...row, observation }], { ...options, authenticatedDeviceId: ownerUserId }).rows, []);
});

Deno.test("real ingest: scoped top-level lineV1 only; in-flight rows stay private and independent of negotiation", async () => {
  const originalFetch = globalThis.fetch, originalServe = Deno.serve;
  const env = ["SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "SIMHUB_OBSERVATION_V1_ENABLED",
    "SIMHUB_OBSERVATION_V2_DEPLOYED", "SIMHUB_LINE_V1_ENABLED", "SIMHUB_PIT_VISITS_V1_ENABLED"];
  const previous = env.map(k => Deno.env.get(k));
  const fixture = JSON.parse(await Deno.readTextFile(new URL(
    "../../../tools/simhub-plugin/3SM.EnduranceConnector.DiagnosticsTests/Fixtures/v3-frame-baseline.json", import.meta.url)));
  const allow = { captureAllowed: true, policyVersion: 2 };
  let policy: unknown = allow, probe: unknown = true;
  let handler: (request: Request) => Promise<Response>;
  let probes: unknown[] = [];
  let writes: { p_laps?: (typeof row)[]; p_v3_normalized: Record<string, unknown> }[] = [];
  let available = true;
  try {
    Deno.env.set(env[0], "http://line.invalid");
    Deno.env.set(env[1], "synthetic-service-key");
    Deno.env.set(env[5], "false");
    Deno.serve = ((fn: typeof handler) => { handler = fn; return {}; }) as typeof Deno.serve;
    globalThis.fetch = async (input, init) => {
      const name = new URL(String(input)).pathname.split("/").at(-1);
      if (name === "simhub_observation_v1_available") return Response.json(available);
      if (name === "simhub_ingest_devices") return Response.json({ id: deviceId, minimum: null,
        owner_user_id: ownerUserId, revoked_at: null, connector_id: "lab", endurance_event_id: null, endurance_team_id: null });
      if (name === "simhub_persist_v3") {
        writes.push(JSON.parse(String(init?.body)));
        return Response.json([{ result: "accepted", received_at: "lab", observation_policy: policy }]);
      }
      if (name === "simhub_line_v1_ready") {
        probes.push(JSON.parse(String(init?.body)));
        if (probe === "error") return Response.json({ code: "PGRST202" }, { status: 404 });
        if (probe === "timeout") await new Promise(resolve => setTimeout(resolve, 350));
        return Response.json(probe === "timeout" ? true : probe);
      }
      if (name === "simhub_record_tyre_observations") return Response.json(null);
      throw new Error("unexpected RPC");
    };
    let isolate = 0;
    const start = async (flag: string | null, v2 = true, enabled = true) => {
      Deno.env.set(env[2], String(enabled));
      Deno.env.set(env[3], String(v2));
      if (flag === null) Deno.env.delete(env[4]); else Deno.env.set(env[4], flag);
      await import(new URL(`./index.ts?line=${++isolate}`, import.meta.url).href);
    };
    const source = { connectorVersion: "0.7.6.12" };
    const capabilities = { revision: 1, lapSummaries: 1 };
    const send = async (ready: boolean, queried: boolean, mode = "on", bootstrap = false,
      client: { source?: unknown; capabilities?: unknown } = { source, capabilities }) => {
      probes = []; writes = [];
      const response = await handler(new Request("http://line.invalid/functions/v1/simhub-ingest-v3", {
        method: "POST", headers: { Authorization: "Bearer synthetic-device-token-000000000000000000", "Content-Type": "application/json" },
        body: JSON.stringify({ ...fixture, source: client.source, capabilities: client.capabilities,
          capturedAt: new Date().toISOString(), sequence: 1, lineV1: true,
          lapSummaries: bootstrap ? undefined : [{ ...row, observation }, { ...row, summaryUid: ownerUserId, observation: { ...base, lineV1: null } }] }),
      }));
      const json = await response.json();
      equal(response.status, 202);
      equal(writes.length, 1);
      const { p_laps, p_v3_normalized } = writes[0];
      // Only a numeric capability may share the private lap array's name.
      ok(!/lineV1|fuelQuality|coastMs/.test(JSON.stringify(p_v3_normalized)));
      const publicFrame = structuredClone(p_v3_normalized);
      const supported = (publicFrame.capabilities as { supported?: Record<string, unknown> } | null)?.supported;
      if (typeof supported?.lapSummaries === "number") delete supported.lapSummaries;
      ok(!JSON.stringify(publicFrame).includes("lapSummaries"));
      equal(p_laps?.map(l => l.observation), !bootstrap && mode === "on" ? [observation] : undefined);
      if (p_laps) {
        equal(p_laps[0].fuelStartLitres, row.fuelStartLitres);
        equal(p_laps[0].fuelEndLitres, row.fuelEndLitres);
        equal(p_laps[0].complete, row.complete);
      }
      equal(json.measurements.laps.rejected.map((r: {index: number}) => r.index), bootstrap ? [] : mode === "on" ? [1] : [0, 1]);
      equal(json.observation.mode, mode);
      ok(!("lineV1" in json.observation));
      equal(Object.hasOwn(json, "lineV1"), ready);
      if (ready) {
        equal(json.lineV1, true);
        equal(json.observation, { enabled: true, available: true, mode, policy, identity: { deviceId, ownerUserId }, observationSchemas: [1, 2] });
      }
      equal(probes, queried ? [{}] : []);
      return json.observation;
    };
    for (const flag of [null, "false", "TRUE", " true"]) { await start(flag); await send(false, false); }
    await start("true", false); await send(false, false);
    await start("true", true, false); await send(false, false, "off");
    available = false; await start("true"); await send(false, false, "unavailable");
    available = true; await start("true"); await send(true, true, "on", true); await send(true, true);
    // Same isolate and authenticated device: no sticky upgrade after a downgrade.
    for (const client of [
      ...["0.7.6.11", "0.7.6.13", "0.8.0.0", " 0.7.6.12", "0.7.6.12-beta", null, undefined].map(
        connectorVersion => ({ source: { connectorVersion, simHubVersion: "0.7.6.12" }, capabilities })),
      { capabilities }, { source }, { source, capabilities: { revision: 1, lapSummary: 1 } },
      { source, capabilities: { ...capabilities, revision: 2 } },
      ...[0, 2, "1", true].map(lapSummaries => ({ source, capabilities: { revision: 1, lapSummaries } })),
    ]) {
      equal(await send(false, false, "on", false, client),
        { enabled: true, available: true, mode: "on", policy, identity: { deviceId, ownerUserId } });
    }
    await send(true, true, "on", true, { source, capabilities: { revision: 1, supported: { lapSummaries: 1 } } });
    for (policy of [null, { ...allow, captureAllowed: false }, { ...allow, policyVersion: 3 }]) await send(false, false);
    policy = { ...allow, policyVersion: 1 };
    for (probe of [false, null, "true", [true], { available: true }, "error", "timeout"]) await send(false, true);
    await new Promise(resolve => setTimeout(resolve, 150));
    probe = true; await send(true, true);
  } finally {
    globalThis.fetch = originalFetch; Deno.serve = originalServe;
    env.forEach((k, n) => previous[n] === undefined ? Deno.env.delete(k) : Deno.env.set(k, previous[n]!));
  }
});
