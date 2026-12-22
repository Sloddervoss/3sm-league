import { deepStrictEqual as equal, ok } from "node:assert/strict";

// Real entry + cached SDK; run with --cached-only --deny-net --allow-env --allow-read.
Deno.test("private self rating is isolated from V3 persistence and its ACK", async () => {
  const fixture = JSON.parse(
    await Deno.readTextFile(
      new URL(
        "../../../tools/simhub-plugin/3SM.EnduranceConnector.DiagnosticsTests/Fixtures/v3-frame-baseline.json",
        import.meta.url,
      ),
    ),
  );
  const device = "10000000-0000-4000-8000-000000000001";
  const owner = "20000000-0000-4000-8000-000000000002";
  const capturedAt = new Date().toISOString();
  const sample = {
    userId: 1234567,
    playerCarIdx: 0,
    driverCarIdx: 0,
    carIdx: 0,
    category: "sports_car",
    iRating: 20000,
    licenseClass: "R",
    safetyRating: 4.99,
  };
  const probe = { selfRatingProbe: true };
  const rpc = "simhub_self_rating";
  const original = { fetch, serve: Deno.serve, warn: console.warn, error: console.error, log: console.log };
  const settings = {
    SUPABASE_URL: "http://rating.invalid",
    SUPABASE_SERVICE_ROLE_KEY: "synthetic",
    SIMHUB_OBSERVATION_V1_ENABLED: "false",
  };
  const previous = Object.keys(settings).map((k) => Deno.env.get(k));
  let handler!: (req: Request) => Promise<Response>;
  let result = "accepted", revoked = false;
  let reply: unknown = sample.userId;
  let aborted = false;
  const logs: unknown[] = [];
  const calls: string[] = [], args: unknown[] = [], persisted: unknown[] = [];
  try {
    for (const [k, v] of Object.entries(settings)) Deno.env.set(k, v);
    console.warn = console.error = console.log = (...values: unknown[]) => {
      logs.push(values);
    };
    Deno.serve = ((callback: typeof handler) => {
      handler = callback;
      return {};
    }) as typeof Deno.serve;
    globalThis.fetch = async (input, init) => {
      const name = new URL(String(input)).pathname.split("/").at(-1)!;
      calls.push(name);
      if (name === "simhub_ingest_devices") {
        return Response.json({
          id: device,
          owner_user_id: owner,
          minimum: null,
          revoked_at: revoked ? "now" : null,
        });
      }
      const body = JSON.parse(String(init?.body));
      if (name === rpc) {
        args.push(body);
        if (reply === "error") return Response.json({ message: "private-marker" }, { status: 404 });
        if (reply === "throw") throw new Error("private-marker");
        if (reply === "timeout") {
          init?.signal?.addEventListener("abort", () => {
            aborted = true;
          });
          return await new Promise<Response>(() => {});
        }
        return Response.json(reply);
      }
      persisted.push(body);
      if (name === "simhub_persist_v3") return Response.json([{ result, received_at: capturedAt }]);
      return Response.json(null);
    };
    await import("./index.ts");
    const run = async (extra: Record<string, unknown>, status = 202) => {
      calls.length =
        args.length =
        persisted.length =
        logs.length =
          0;
      const res = await handler(
        new Request("http://rating.invalid/", {
          method: "POST",
          headers: {
            Authorization: "Bearer synthetic-device-token-00000000000000",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ ...fixture, capturedAt, ...extra }),
        }),
      );
      const ack = await res.json();
      equal(res.status, status);
      if (status === 202) equal(ack.accepted, true);
      ok(!/selfRating|private-marker|playerCarIdx|iRating/.test(JSON.stringify([persisted, logs])));
      ok(!/private-marker|playerCarIdx|iRating|safetyRating/.test(JSON.stringify(ack)));
      return ack;
    };
    // Optional cross-language gate: feed actual connector bodies through the
    // HTTP entry point and export only the resulting synthetic RPC arguments.
    const dir = Deno.env.get("SELF_RATING_WIRE_TEST");
    if (dir) {
      reply = 42;
      for (const kind of ["probe", "sample"]) {
        const wire = JSON.parse(await Deno.readTextFile(`${dir}/${kind}.json`));
        equal((await run(wire)).selfRatingUserId, 42);
        equal(args.length, 1);
        await Deno.writeTextFile(`${dir}/${kind}.rpc`, JSON.stringify(args[0]));
      }
      reply = sample.userId;
    }
    const baseline = await run({});
    const ordinary = [...persisted];
    ok(!("selfRatingUserId" in baseline));
    equal(args, []);
    for (
      const extra of [{ selfRatingProbe: false }, { selfRatingProbe: "true" }, { selfRating: null }, {
        selfRatingUserId: 42,
      }]
    ) {
      equal(await run(extra), baseline);
      equal(args, []);
    }
    for (
      const value of [null, sample, ...["formula_car", "oval", "dirt_oval", "dirt_road"].map(category => ({ ...sample, category })), {
        ...sample,
        carIdx: 63,
        driverCarIdx: 63,
        playerCarIdx: 63,
        safetyRating: 2.01,
        iRating: 2,
        licenseClass: "A",
      }]
    ) {
      const extra = value ? { selfRating: value } : probe;
      equal(await run({ ...extra, deviceId: "forged", ownerUserId: "forged" }), {
        ...baseline,
        selfRatingUserId: sample.userId,
      });
      equal(persisted, ordinary);
      ok(calls.indexOf(rpc) > calls.indexOf("simhub_persist_v3"));
      equal(args, [{ p_device_id: device, p_owner_user_id: owner, p_captured_at: capturedAt, p_sample: value }]);
    }
    for (
      const patch of [
        { playerCarIdx: 1 },
        { driverCarIdx: 1 },
        { carIdx: 1 },
        { carIdx: 64, playerCarIdx: 64, driverCarIdx: 64 },
        { userId: "1234567" },
        { userId: 0 },
        { userId: null },
        { category: "road" },
        { category: "Formula" },
        { category: null },
        { category: ["oval"] },
        { category: "oval " },
        { iRating: 1 },
        { iRating: 20001 },
        { iRating: 2.5 },
        { licenseClass: "P" },
        { safetyRating: 0.99 },
        { safetyRating: 5 },
        { safetyRating: 2.001 },
        { extra: "private-marker" },
      ]
    ) {
      equal(await run({ selfRating: { ...sample, ...patch } }), { ...baseline, selfRatingUserId: null });
      equal(args, []);
    }
    for (
      const extra of [
        { session: { ...fixture.session, isInCar: false } },
        ...["unknown", "garage", "ended", "checkered"].map((sessionState) => ({
          session: { ...fixture.session, sessionState },
        })),
        { source: { game: "other" } },
        { source: { game: 42 } },
        { session: { ...fixture.session, sessionType: "Replay" } },
        { track: { ...fixture.track, trackSurface: "not_in_world" } },
        { selfRating: sample },
      ]
    ) {
      equal((await run({ ...probe, ...extra })).selfRatingUserId, null);
      equal(args, []);
    }
    equal(
      (await run({
        selfRating: sample,
        source: { game: "IRacing" },
        session: { ...fixture.session, sessionType: "Practice" },
      })).selfRatingUserId,
      sample.userId,
    );
    equal(args.length, 1);
    equal(
      (await run({ selfRating: sample, session: { ...fixture.session, isInCar: false } })).selfRatingUserId,
      null,
    );
    equal(args, []);
    for (
      const [failure, status] of [["replayed", 409], ["rate_limited", 429], ["invalid_device", 401], [
        "other",
        500,
      ]] as const
    ) {
      result = failure;
      ok(!("selfRatingUserId" in await run(probe, status)));
      equal(args, []);
    }
    result = "accepted";
    revoked = true;
    ok(!("selfRatingUserId" in await run(probe, 401)));
    equal(args, []);
    revoked = false;
    for (reply of [null, false, 0, -1, 1.5, 2147483648, "1234567", [1234567], "error", "throw", "timeout"]) {
      equal(await run(probe), { ...baseline, selfRatingUserId: null });
      equal(args.length, 1);
    }
    ok(aborted);
  } finally {
    globalThis.fetch = original.fetch;
    Deno.serve = original.serve;
    console.warn = original.warn;
    console.error = original.error;
    console.log = original.log;
    Object.keys(settings).forEach((k, i) =>
      previous[i] === undefined ? Deno.env.delete(k) : Deno.env.set(k, previous[i]!)
    );
  }
});
