import { parsePitVisit } from "./parse.ts";
import { sha256Hex } from "../_shared/simhub.ts";
import sample from "./visit.fixture.json" with { type: "json" };

function check(ok: unknown, label: string) {
  if (!ok) throw Error(label);
}
const body = JSON.stringify(sample);
const now = Date.parse(sample.exit.capturedAt);
Deno.test("closed visit requires exact evidence and original microseconds", () => {
  const parse = (v: unknown) => parsePitVisit(JSON.stringify(v), now);
  check(JSON.stringify(parse(sample)) === body, "round trip");
  for (const key of Object.keys(sample)) {
    check(!parse({ ...sample, [key]: undefined }), key);
  }
  for (const side of ["entry", "exit"] as const) {
    for (const key of Object.keys(sample[side])) {
      check(
        !parse({ ...sample, [side]: { ...sample[side], [key]: undefined } }),
        key,
      );
    }
  }
  for (
    const delta of [
      { owner: "x" },
      { revision: "1" },
      { visitUid: sample.visitUid.toUpperCase() },
      { observedSessionId: "sim-sub2147483648-s0" },
      { observedSessionId: "sim-event1-s1001" },
      { segmentId: "bad" },
      { transportSessionId: "bad" },
      { currentDriverId: " a" },
      { carId: "a\u0085b" },
      { trackConfig: "" },
      { trackId: 1.5 },
      { playerCarIdx: 128 },
      { policyVersion: 3 },
      { policyUpdatedAt: "2026-02-29T10:00:00.000000Z" },
      {
        policyUpdatedAt: sample.entry.capturedAt.replace("000000Z", "000001Z"),
      },
      { sessionState: "green" },
      { isStartSequence: 0 },
      { isInCar: false },
      { jumped: true },
      { skipped: false },
      { entry: { ...sample.entry, extra: false } },
      { entry: { ...sample.entry, onPitRoad: false } },
      { exit: { ...sample.exit, capturedAt: sample.entry.capturedAt } },
      { exit: { ...sample.exit, sessionTimeSeconds: 641.000502 } },
      { exit: { ...sample.exit, lapDistancePct: 0.123456 } },
      {
        entry: { ...sample.entry, lapDistancePct: 1 },
        exit: { ...sample.exit, lapDistancePct: 0 },
      },
      { laneSeconds: 50.0001 },
      { standingSeconds: 50 },
      { stretchSeconds: 0 },
    ]
  ) check(!parse({ ...sample, ...delta }), Object.keys(delta)[0]);
  check(
    parse({
      ...sample,
      trackConfig: null,
      stretchSeconds: null,
      carId: "🚙".repeat(120),
      exit: { ...sample.exit, sessionTimeSeconds: 641.000501 },
    }),
    "inclusive boundary",
  );
  check(!parsePitVisit(body, now - 60001), "future");
  check(
    !parsePitVisit(
      body.replace('"revision":1', '"revision":1.00000000000000001'),
      now,
    ),
    "rounded integer",
  );
  for (
    const raw of [
      body.replace("{", '{"revi\\u0073ion":1,'),
      body.replace('"entry":{', '"entry":{"capturedAt":null,'),
    ]
  ) {
    let rejected = false;
    try {
      parsePitVisit(raw, now);
    } catch {
      rejected = true;
    }
    check(rejected, "duplicate");
  }
});

const token = "x".repeat(36);
const headers = {
  authorization: `Bearer ${token}`,
  "content-type": "application/json; charset=utf-8",
};
const device = {
  id: crypto.randomUUID(),
  owner_user_id: crypto.randomUUID(),
  revoked_at: null,
  expires_at: null,
  minimum: "0.7.6.11",
};
const grant = {
  deviceId: device.id,
  ownerUserId: device.owner_user_id,
  policyVersion: sample.policyVersion,
  policyUpdatedAt: sample.policyUpdatedAt,
};
const ack = {
  stored: true,
  visitUid: sample.visitUid,
  revision: 1,
  result: "inserted",
};
const flag = "SIMHUB_PIT_VISITS_V1_ENABLED";
const factsFlag = "SIMHUB_PIT_FACTS_V1_ENABLED";
const env: Record<string, string> = {
  [factsFlag]: "false",
  SUPABASE_URL: "http://offline.invalid",
  SUPABASE_SERVICE_ROLE_KEY: "offline-only",
  SIMHUB_OBSERVATION_V1_ENABLED: "true",
  SIMHUB_OBSERVATION_V2_DEPLOYED: "false",
  [flag]: "true",
};

type Handler = (req: Request) => Promise<Response>;
Deno.test("both real handlers: .11, grant, disabled, holds, bounded input, exact ACK", async () => {
  const oldFetch = fetch, oldServe = Deno.serve;
  const previous = Object.keys(env).map((k) => [k, Deno.env.get(k)] as const);
  const hash = await sha256Hex(token);
  let row: unknown = device,
    result: unknown = ack,
    proof: unknown = grant,
    stores = 0,
    grants = 0,
    policy = true,
    version = 1,
    available = true;
  let registered: Handler;
  const load = async (path: string) => {
    await import(path + "?test=" + crypto.randomUUID());
    return registered;
  };
  try {
    for (const [k, v] of Object.entries(env)) Deno.env.set(k, v);
    Deno.serve = ((h: Handler) => {
      registered = h;
      return {};
    }) as typeof Deno.serve;
    globalThis.fetch = async (input, init) => {
      const url = new URL(String(input)), name = url.pathname.split("/").at(-1);
      if (name === "simhub_ingest_devices") {
        check(
          url.searchParams.get("token_hash") === "eq." + hash,
          "device hash",
        );
        return Response.json(row);
      }
      if (name === "simhub_observation_v1_available") {
        return Response.json(available);
      }
      const args = JSON.parse(String(init?.body));
      check(args.p_token_hash === hash, "hash");
      if (name === "simhub_persist_v3") {
        return Response.json([{
          result: "accepted",
          observation_policy: {
            captureAllowed: policy,
            policyVersion: policy ? version : null,
          },
        }]);
      }
      if (name === "simhub_pit_visit_grant_v1") {
        grants++;
        if (proof === "slow") return await new Promise<Response>(() => {});
        if (proof === "error") {
          return Response.json({ message: "private" }, { status: 500 });
        }
        return Response.json(proof);
      }
      if (name === "simhub_store_pit_visit_v1") {
        stores++;
        check(JSON.stringify(args.p_visit) === body, "unmodified visit");
        if (result === "error") return Response.json(ack, { status: 500 });
        return Response.json(result);
      }
      if (name === "simhub_record_tyre_observations") {
        return Response.json(null);
      }
      throw Error("unexpected RPC");
    };
    const frame = JSON.parse(
      await Deno.readTextFile(
        new URL(
          "../../../tools/simhub-plugin/3SM.EnduranceConnector.DiagnosticsTests/Fixtures/v3-frame-baseline.json",
          import.meta.url,
        ),
      ),
    );
    frame.capturedAt = new Date().toISOString();
    frame.source = { ...frame.source, connectorVersion: "0.7.6.11" };
    const req = (data: BodyInit, overrides: RequestInit = {}) =>
      new Request("http://offline.invalid/", {
        method: "POST",
        headers,
        body: data,
        ...overrides,
      });
    const ingest = await load("../simhub-ingest-v3/index.ts");
    const send = async (h = ingest) => {
      const r = await h(req(JSON.stringify(frame)));
      check(r.status === 202, "core " + r.status);
      return (await r.json()).observation;
    };
    const obs = await send();
    check(
      JSON.stringify(obs.pitVisitsV1) ===
          JSON.stringify({ policyUpdatedAt: sample.policyUpdatedAt }) &&
        !obs.observationSchemas,
      "capability",
    );
    check(!Object.hasOwn(obs, "pitFactsV1"), "facts default off");
    Deno.env.set(factsFlag, "true");
    const both = await load("../simhub-ingest-v3/index.ts");
    const prior = grants;
    const negotiated = await send(both);
    check(grants === prior + 1, "single grant lookup");
    check(
      JSON.stringify(negotiated.pitFactsV1) === JSON.stringify(obs.pitVisitsV1),
      "same epoch sibling",
    );
    delete negotiated.pitFactsV1;
    const clock = performance.now;
    let elapsed = 0;
    try {
      performance.now = () => elapsed += 60000;
      const stale = await send(both);
      check(
        stale.pitVisitsV1 && !Object.hasOwn(stale, "pitFactsV1"),
        "stale grant",
      );
    } finally {
      performance.now = clock;
    }
    check(JSON.stringify(negotiated) === JSON.stringify(obs), "unchanged F2");
    delete obs.pitVisitsV1;
    for (
      proof of [
        null,
        { ...grant, deviceId: crypto.randomUUID() },
        { ...grant, ownerUserId: crypto.randomUUID() },
        { ...grant, policyVersion: 2 },
        { ...grant, policyUpdatedAt: "bad" },
        { ...grant, extra: true },
        "error",
        "slow",
      ]
    ) {
      check(
        JSON.stringify(await send(both)) === JSON.stringify(obs) &&
          JSON.stringify(await send()) === JSON.stringify(obs),
        "unchanged core",
      );
    }
    version = 2;
    proof = { ...grant, policyVersion: 2 };
    check(
      (await send()).pitVisitsV1?.policyUpdatedAt === grant.policyUpdatedAt,
      "policy 2",
    );
    version = 1;
    proof = grant;
    const before = grants;
    available = false;
    check(
      !(await send(await load("../simhub-ingest-v3/index.ts"))).pitVisitsV1,
      "unavailable",
    );
    available = true;
    Deno.env.set("SIMHUB_OBSERVATION_V1_ENABLED", "false");
    check(
      !(await send(await load("../simhub-ingest-v3/index.ts"))).pitVisitsV1,
      "mode off",
    );
    Deno.env.set("SIMHUB_OBSERVATION_V1_ENABLED", "true");
    row = { ...device, minimum: "0.7.6.12" };
    check(
      (await ingest(req(JSON.stringify(frame)))).status === 403,
      "existing host hold",
    );
    row = device;
    policy = false;
    check(!Object.hasOwn(await send(both), "pitFactsV1"), "facts denied");
    check(!(await send()).pitVisitsV1, "deny");
    policy = true;
    Deno.env.set(flag, "TRUE");
    check(
      !(await send(await load("../simhub-ingest-v3/index.ts"))).pitVisitsV1 &&
        before === grants,
      "disabled lookup",
    );
    const disabled = await load("./index.ts");
    check((await disabled(req(body))).status === 404, "disabled");
    Deno.env.set(flag, "true");
    const visit = await load("./index.ts");
    const codes: Record<number, string> = {
      400: "invalid_json",
      401: "invalid_device",
      403: "policy_denied",
      405: "method_not_allowed",
      409: "visit_conflict",
      413: "payload_too_large",
      415: "unsupported_media_type",
      422: "invalid_payload",
      426: "connector_update_required",
      429: "rate_limited",
      503: "unavailable",
    };
    const expect = async (
      status: number,
      data: BodyInit = body,
      opts: RequestInit = {},
    ) => {
      const r = await visit(req(data, opts));
      const json = await r.json();
      check(r.status === status, `expected ${status}, got ${r.status}`);
      check(
        status === 200
          ? JSON.stringify(json) === JSON.stringify(result)
          : Object.keys(json).join() === "error" &&
            json.error === codes[status],
        "response shape",
      );
    };
    await expect(401, body, {
      headers: { ...headers, authorization: "Bearer short" },
    });
    await expect(405, body, { method: "PUT" });
    await expect(415, body, {
      headers: {
        ...headers,
        "content-type": "application/json; charset=utf-16",
      },
    });
    await expect(413, body.padEnd(4097), {
      headers: { ...headers, "content-length": "10" },
    });
    await expect(413, body, {
      headers: { ...headers, "content-length": "4097" },
    });
    await expect(415, body, {
      headers: { ...headers, "content-encoding": "gzip" },
    });
    await expect(400, new Uint8Array([255]));
    await expect(400, body.replace("{", '{"revision":1,'));
    await expect(422, "{}");
    let cancelled = false;
    await expect(
      413,
      new ReadableStream({
        pull(c) {
          c.enqueue(new Uint8Array(1000));
        },
        cancel() {
          cancelled = true;
        },
      }),
    );
    check(cancelled, "stream not cancelled");
    row = null;
    await expect(401);
    row = { ...device, minimum: "0.7.6.12" };
    await expect(426);
    row = { ...device, minimum: undefined };
    await expect(503);
    row = { ...device, revoked_at: "now" };
    await expect(401);
    row = { ...device, expires_at: "2000-01-01T00:00:00Z" };
    await expect(401);
    row = device;
    check(stores === 0, "early store");
    await expect(200, body.padEnd(4096));
    result = { ...ack, result: "duplicate" };
    await expect(200);
    for (
      result of [
        null,
        [ack],
        { ...ack, stored: 1 },
        { ...ack, revision: "1" },
        { ...ack, visitUid: crypto.randomUUID() },
        { ...ack, extra: true },
        { ...ack, result: "accepted" },
        { error: "private" },
        "error",
      ]
    ) await expect(503);
    result = { error: "visit_conflict" };
    await expect(409);
    result = { error: "policy_denied" };
    await expect(403);
    result = { error: "invalid_device" };
    await expect(401);
  } finally {
    globalThis.fetch = oldFetch;
    Deno.serve = oldServe;
    for (const [k, v] of previous) {
      if (v === undefined) Deno.env.delete(k);
      else Deno.env.set(k, v);
    }
  }
});
