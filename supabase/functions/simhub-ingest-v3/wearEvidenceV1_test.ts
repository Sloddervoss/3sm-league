import { deepStrictEqual as equal, ok } from "node:assert/strict";

// Run the actual Deno entrypoint and Supabase client. Intercept only its HTTP
// boundary so the assertions see the serialized PostgREST arguments.
Deno.test("wearEvidenceV1: scope, clocks, privacy and budgets through ingest-v3", async () => {
  const fixture = JSON.parse(await Deno.readTextFile(new URL(
    "../../../tools/simhub-plugin/3SM.EnduranceConnector.DiagnosticsTests/Fixtures/v3-frame-baseline.json", import.meta.url)));
  const device = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const owner = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const epoch = "0123456789abcdef0123456789abcdef";
  const now = Date.now();
  const stamp = (offset = 0) => new Date(now + offset).toISOString();
  const proof = { epoch, zoneMs: Array.from({ length: 12 }, (_, i) => now - i * 10000),
    counterMs: [now + 25, now, null, now - 90000] };
  const wearPercent = { frontLeft: [0, 95, 98], frontRight: [91, 92, 93], rearLeft: [94, 95, 96], rearRight: [97, 98, 100] };
  const tyres = { observedAt: stamp(-90000), wearPercent, sets: { frontLeft: 0, frontRight: 1, rearRight: 2 }, compoundId: 1,
    pitEntry: { wearPercent, capturedAt: stamp(-2000) } };
  const frame = { ...fixture, capturedAt: stamp(), session: { ...fixture.session, sessionType: "Race", observedSessionId: "lab" } };
  const allow = { captureAllowed: true, policyVersion: 2 };
  const env = ["SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "SIMHUB_OBSERVATION_V1_ENABLED", "SIMHUB_WEAR_EVIDENCE_V1_ENABLED",
    "SIMHUB_LINE_V1_ENABLED", "SIMHUB_PIT_VISITS_V1_ENABLED", "TYRE_SHADOW_SESSIONS_V2"];
  const previous = env.map(k => Deno.env.get(k));
  const originalFetch = globalThis.fetch, originalServe = Deno.serve;
  let handler: (request: Request) => Promise<Response>;
  let available = true, isolate = 0, result = "accepted", ownerId: string | null = owner;
  let policy: unknown = allow, received: unknown = stamp();
  const originalNow = Date.now;
  let delayAfterWrite = 0;
  const writes: Record<string, unknown>[] = [];
  const history: { p_rows: { raw: Record<string, unknown>; wearFl: number }[]; p_token_hash: string }[] = [];
  const unexpected: string[] = [];
  try {
    env.forEach((key, j) => Deno.env.set(key, ["http://wear.invalid", "synthetic-service-key", "true", "false", "false", "false", "true"][j]));
    Deno.serve = ((fn: typeof handler) => { handler = fn; return {}; }) as typeof Deno.serve;
    globalThis.fetch = (input, init) => {
      const name = new URL(String(input)).pathname.split("/").at(-1)!;
      const reply = (data: unknown) => Promise.resolve(Response.json(data));
      if (name === "simhub_observation_v1_available") return reply(available);
      if (name === "simhub_ingest_devices") return reply({ id: device, owner_user_id: ownerId, minimum: null,
        revoked_at: null, connector_id: "lab", endurance_event_id: null, endurance_team_id: null });
      if (name === "simhub_persist_v3") {
        writes.push(JSON.parse(String(init?.body)));
        return reply([{ result, received_at: received, observation_policy: policy }]);
      }
      if (name === "simhub_observation_policy_v1") return reply(allow); // legacy fallback must not grant
      if (name === "simhub_record_tyre_observations") {
        history.push(JSON.parse(String(init?.body)));
        if (delayAfterWrite) Date.now = () => now + delayAfterWrite;
        return reply(null);
      }
      unexpected.push(name);
      throw Error("unexpected call");
    };
    const start = async (flag: string | null, enabled = true) => {
      Deno.env.set(env[2], String(enabled));
      if (flag === null) Deno.env.delete(env[3]); else Deno.env.set(env[3], flag);
      await import(new URL(`./index.ts?wear=${++isolate}`, import.meta.url).href);
    };
    const send = async (value: unknown, ready: boolean, stored: boolean, override = {}, status = 202, budget = 0, noHistory = false) => {
      writes.length = history.length = 0;
      let body = JSON.stringify({ ...frame, tyres: { ...tyres, wearEvidenceV1: value }, ...override });
      if (budget) body += " ".repeat(budget - new TextEncoder().encode(body).length);
      const res = await handler(new Request("http://wear.invalid/functions/v1/simhub-ingest-v3", {
        method: "POST", headers: { Authorization: "Bearer synthetic-device-token-000000000000000000", "Content-Type": "application/json" }, body,
      }));
      const json = await res.json();
      equal(res.status, status);
      equal(unexpected, []);
      equal(writes.length, status === 413 ? 0 : 1);
      ok(!/wearEvidenceV1|zoneMs|counterMs|"epoch"/.test(JSON.stringify(writes)));
      equal(json.wearEvidenceV1, ready ? true : undefined);
      delete json.wearEvidenceV1;
      ok(!/wearEvidenceV1|zoneMs|counterMs|"epoch"/.test(JSON.stringify(json)));
      if (status !== 202 || noHistory) return equal(history, []);
      equal(history.length, 1);
      equal(history[0].p_token_hash, writes[0].p_token_hash);
      equal(history[0].p_rows.length, 1);
      const row = history[0].p_rows[0];
      equal(row.raw.wearEvidenceV1, stored ? value : undefined);
      delete row.raw.wearEvidenceV1;
      ok(!/wearEvidenceV1|zoneMs|counterMs|"epoch"/.test(JSON.stringify(history)));
      ok(row.raw.shadowRaceV1 || row.raw.shadowSessionV2 || !ownerId);
      equal(row.wearFl, 0);
      equal(row.raw.wearPercent, { fl: { l: 0, m: 95, r: 98 }, fr: { l: 91, m: 92, r: 93 },
        rl: { l: 94, m: 95, r: 96 }, rr: { l: 97, m: 98, r: 100 } });
    };
    await start("true");
    await send(undefined, true, false); // old client
    await send(undefined, true, false, { tyres: undefined }, 202, 0, true); // bootstrap without tyre block
    await send(undefined, true, false, { tyres: { wearEvidenceV1: proof } }, 202, 0, true);
    await send(undefined, true, false, { tyres: { ...tyres, pitEntry: { ...tyres.pitEntry, wearEvidenceV1: proof } } }, 202, 0, true);
    await send(undefined, true, false, { tyres: { ...tyres, wearPercent: { ...wearPercent, fl: [0, 95, 98] }, wearEvidenceV1: proof } });
    await send(proof, true, true);
    await send(proof, true, true, { session: { ...frame.session, sessionType: "Practice" } });
    await send(proof, true, true, {}, 202, 24576);
    await send(proof, false, false, {}, 413, 24577);
    await send({ ...proof, zoneMs: [null, ...proof.zoneMs.slice(1)] }, true, true);
    for (const bad of [false, null, [], {}, { ...proof, extra: 1 }, { ...proof, epoch: epoch.toUpperCase() },
      { ...proof, epoch: epoch.slice(1) }, { ...proof, epoch: device.replaceAll("-", "") },
      { ...proof, counterMs: [now, now, now, now] }]) await send(bad, true, false);
    for (const key of ["zoneMs", "counterMs"] as const) {
      const rest = proof[key].slice(1);
      for (const clocks of [undefined, null, {}, rest, [...proof[key], null], ...[0, -1, 0.1, true, "1", now + 26, 2 ** 53].map(x => [x, ...rest])]) {
        await send({ ...proof, [key]: clocks }, true, false);
      }
    }
    for (policy of [undefined, null, [allow], { ...allow, captureAllowed: false }, { ...allow, captureAllowed: "true" }, { ...allow, policyVersion: 3 }]) {
      await send(proof, false, false);
    }
    policy = { ...allow, policyVersion: 1 };
    await send(proof, true, true);
    ownerId = null; await send(proof, false, false); ownerId = owner;
    for (received of [null, "invalid", stamp(-61000), stamp(61000)]) await send(proof, false, false);
    received = stamp();
    delayAfterWrite = 60000;
    await send(proof, false, true); // expired while waiting for history
    Date.now = originalNow; delayAfterWrite = 0;
    await send(proof, false, false, { capturedAt: stamp(-61000) });
    result = "replayed"; await send(proof, false, false, {}, 409); result = "accepted";
    for (const flag of [null, "false", "TRUE", " true"]) { await start(flag); await send(proof, false, false); }
    await start("true", false); await send(proof, false, false);
    available = false; await start("true"); await send(proof, false, false);
  } finally {
    Date.now = originalNow;
    globalThis.fetch = originalFetch; Deno.serve = originalServe;
    env.forEach((k, n) => previous[n] === undefined ? Deno.env.delete(k) : Deno.env.set(k, previous[n]!));
  }
});
