import { parsePitFact } from "./parse.ts";
import stop from "./stop.fixture.json" with { type: "json" };
import gate from "./gate.fixture.json" with { type: "json" };
import { sha256Hex } from "../_shared/simhub.ts";
function check(ok: unknown, label: string) {
  if (!ok) throw Error(label);
}
const now = Date.parse(gate.exitAt);
const parse = (o: unknown) => parsePitFact(JSON.stringify(o), now);
Deno.test("closed schemas, exact decimals and calendar", () => {
  for (const source of [stop, gate]) {
    check(
      JSON.stringify(parse(source)) === JSON.stringify(source),
      "roundtrip",
    );
    for (const k of Object.keys(source)) {
      check(!parse({ ...source, [k]: undefined }), k);
    }
    for (const k of Object.keys(source.facts)) {
      check(
        !parse({ ...source, facts: { ...source.facts, [k]: undefined } }),
        k,
      );
    }
    for (
      const delta of [
        { owner: true },
        { visitUid: stop.visitUid.toUpperCase() },
        { policyVersion: 3 },
        { revision: "1" },
        { kind: "other" },
        { observedSessionId: "sim-sub1-s1001" },
        { segmentId: "bad" },
        { transportSessionId: "bad" },
        { connectorVersion: "1.2.3" },
        { entryAt: stop.exitAt },
        { entryAt: "2026-02-29T00:00:00.000000Z" },
        { exitAt: stop.exitAt.replace("000000", "000") },
        { policyUpdatedAt: stop.exitAt },
        { facts: { ...source.facts, extra: null } },
      ]
    ) check(!parse({ ...source, ...delta }), Object.keys(delta)[0]);
  }
  for (
    const delta of [
      { waitingSeconds: 320.001 },
      { stallStandingSeconds: -1 },
      { unknownStandingSeconds: null },
      { fuelBeforeLitres: 250.001 },
      { fuelAfterLitres: "0" },
      { fuelAfterLitres: 1.1234 },
    ]
  ) check(!parse({ ...stop, facts: { ...stop.facts, ...delta } }), "stop");
  const raw = JSON.stringify(stop);
  for (const n of ["1e-500", "1.00000000000000001", "1e400"]) {
    check(!parsePitFact(raw.replace("12.345", n), now), "precision");
  }
  let duplicate = false;
  try {
    parsePitFact(
      raw.replace(
        '"waitingSeconds"',
        '"waiting\\u0053econds":0,"waitingSeconds"',
      ),
      now,
    );
  } catch (e) {
    duplicate = e instanceof SyntaxError;
  }
  check(duplicate, "duplicate");
});
Deno.test("forward gates, microseconds, wrap, grid, reference and exact tolerance", () => {
  const g = gate.facts;
  const test = (delta: object) => parse({ ...gate, facts: { ...g, ...delta } });
  check(
    test({
      referenceCount: 2,
      normalSegmentSeconds: null,
      pitSegmentSeconds: 54.003,
    }),
    "inclusive",
  );
  check(
    test({
      aPct: 0,
      a: {
        lo: { ...g.a.lo, lapDistancePct: .99 },
        hi: { ...g.a.hi, lapDistancePct: .01 },
      },
    }),
    "wrap",
  );
  for (
    const delta of [
      { quality: "verified" },
      { gateVersion: "other" },
      { direction: "reverse" },
      { aPct: .8901 },
      { bPct: g.aPct },
      { referenceCount: 13 },
      { referenceCount: 3.1 },
      { referenceCount: 2 },
      { normalSegmentSeconds: null },
      { normalSegmentSeconds: 0 },
      { pitSegmentSeconds: 54.004 },
      { pitSegmentSeconds: 53.996 },
      { net: 0 },
    ]
  ) check(!test(delta), "gate " + Object.keys(delta)[0]);
  for (
    const delta of [
      { capturedAt: g.a.lo.capturedAt },
      { capturedAt: "2026-10-31T09:14:08.900001Z" },
      { sessionTimeSeconds: 589.150000001 },
      { lapDistancePct: .88 },
      { lapDistancePct: .8891 },
      { lapDistancePct: .910 },
      { lapDistancePct: .8900000001 },
      { extra: false },
    ]
  ) check(!test({ a: { ...g.a, hi: { ...g.a.hi, ...delta } } }), "bracket");
  check(
    !parse({ ...gate, policyUpdatedAt: g.a.hi.capturedAt }),
    "late consent",
  );
  check(
    !parse({ ...gate, entryAt: "2026-10-31T09:14:08.000000Z" }),
    "A at entry",
  );
  check(
    !parse({ ...gate, exitAt: "2026-10-31T09:15:02.000000Z" }),
    "B at exit",
  );
  check(!parsePitFact(JSON.stringify(gate), now - 58000), "future");
});

type Handler = (r: Request) => Promise<Response>;
Deno.test("actual facts handler: streams, device floor, exact RPC and ACK", async () => {
  const visits = "SIMHUB_PIT_VISITS_V1_ENABLED",
    facts = "SIMHUB_PIT_FACTS_V1_ENABLED";
  const env = {
    SUPABASE_URL: "http://offline.invalid",
    SUPABASE_SERVICE_ROLE_KEY: "offline-only",
    [visits]: "true",
    [facts]: "true",
  };
  const before = Object.keys(env).map((k) => [k, Deno.env.get(k)] as const);
  const original = fetch, serve = Deno.serve;
  const device = {
    revoked_at: null,
    expires_at: null,
    minimum: stop.connectorVersion,
  };
  const ack = {
    stored: true,
    visitUid: stop.visitUid,
    revision: 1,
    kind: "stop",
    result: "inserted",
  };
  let row: unknown = device,
    result: unknown = ack,
    handler: Handler,
    stores = 0;
  const token = crypto.randomUUID(), hash = await sha256Hex(token);
  const raw = JSON.stringify(stop);
  const load = async () => {
    await import("./index.ts?test=" + crypto.randomUUID());
  };
  const expect = async (
    status: number,
    code: string,
    body: BodyInit = raw,
    headers: Record<string, string> = {},
  ) => {
    const r = await handler(
      new Request("https://offline.invalid/", {
        method: "POST",
        headers: {
          authorization: "Bearer " + token,
          "content-type": "application/json",
          ...headers,
        },
        body,
      }),
    );
    check(
      r.status === status &&
        JSON.stringify(await r.json()) ===
          JSON.stringify(status === 200 ? result : { error: code }),
      `${status} ${code} got ${r.status}`,
    );
  };
  try {
    for (const [k, v] of Object.entries(env)) Deno.env.set(k, v);
    Deno.serve = ((h: Handler) => {
      handler = h;
      return {};
    }) as typeof Deno.serve;
    globalThis.fetch = (input, init) => {
      const url = new URL(String(input));
      if (
        url.pathname.endsWith("/simhub_ingest_devices") &&
        url.searchParams.get("token_hash") === "eq." + hash
      ) return Promise.resolve(Response.json(row));
      stores++;
      const args = JSON.parse(String(init?.body));
      if (
        !url.pathname.endsWith("/simhub_store_pit_fact_v1") ||
        args.p_token_hash !== hash || Object.keys(args).length !== 2 ||
        JSON.stringify(args.p_fact) !==
          (args.p_fact.kind === "gate" ? JSON.stringify(gate) : raw)
      ) throw Error("wrong RPC");
      if (result === "rpc_failure") {
        return Promise.resolve(Response.json(ack, { status: 500 }));
      }
      return Promise.resolve(Response.json(result));
    };
    for (const k of [visits, facts]) {
      Deno.env.set(k, "TRUE");
      await load();
      await expect(404, "disabled");
      Deno.env.set(k, "true");
    }
    await load();
    await expect(401, "invalid_device", raw, { authorization: "Bearer short" });
    await expect(403, "policy_denied", raw, {
      origin: "https://other.invalid",
    });
    await expect(415, "unsupported_media_type", raw, {
      "content-encoding": "gzip",
    });
    await expect(413, "payload_too_large", raw.padEnd(4095) + "é", {
      "content-length": "1",
    });
    let cancelled = false;
    await expect(
      413,
      "payload_too_large",
      new ReadableStream({
        pull(c) {
          c.enqueue(new Uint8Array(1000));
        },
        cancel() {
          cancelled = true;
        },
      }),
    );
    check(cancelled, "cancel");
    await expect(400, "invalid_json", new Uint8Array([255]));
    await expect(400, "invalid_json", raw.replace("{", '{"revision":1,'));
    await expect(422, "invalid_payload", "{}");
    for (
      row of [null, { ...device, expires_at: "2000-01-01" }, {
        ...device,
        revoked_at: "now",
      }]
    ) await expect(401, "invalid_device");
    row = { ...device, minimum: "0.7.6.12" };
    await expect(426, "connector_update_required");
    row = { ...device, minimum: undefined };
    await expect(503, "unavailable");
    row = device;
    check(stores === 0, "early store");
    await expect(200, "", raw.padEnd(4096));
    result = { ...ack, kind: "gate", result: "duplicate" };
    await expect(200, "", JSON.stringify(gate));
    for (
      result of [
        "rpc_failure",
        { ...ack, stored: 1 },
        { ...ack, kind: undefined },
        { ...ack, kind: "gate" },
        { ...ack, visitUid: crypto.randomUUID() },
        { ...ack, extra: true },
        { ...ack, revision: "1" },
        { ...ack, result: "other" },
        { error: "private" },
      ]
    ) await expect(503, "unavailable");
    for (
      const [error, status] of Object.entries({
        parent_pending: 503,
        fact_conflict: 409,
        policy_denied: 403,
        visit_out_of_window: 422,
        connector_update_required: 426,
        rate_limited: 429,
      })
    ) {
      result = { error };
      await expect(status, error);
    }
    // The address limiter must also work before any RPC is reached.
    const address = { "cf-connecting-ip": "192.0.2.1" };
    for (let i = 0; i < 600; i++) {
      await expect(422, "invalid_payload", "{}", address);
    }
    result = ack;
    await expect(429, "rate_limited", raw, address);
  } finally {
    Deno.serve = serve;
    globalThis.fetch = original;
    for (const [k, v] of before) {
      if (v === undefined) Deno.env.delete(k);
      else Deno.env.set(k, v);
    }
  }
});
