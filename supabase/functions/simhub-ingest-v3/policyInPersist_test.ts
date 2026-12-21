// S2E5 — real-entry regression for the policy-in-persist package.
//
// Exercises the actual `simhub-ingest-v3` entry and the fixed cached SDK. No
// external request is possible: fetch is replaced and the test runs without
// --allow-net.
//
// Invariants proven here:
//   a) exactly one persist call and ZERO separate policy RPCs when the persist
//      result carries `observation_policy`;
//   b) the published policy is correct for allow and deny;
//   c) absent / null / malformed / error results omit the policy and keep the
//      accepted 202 (fail-closed);
//   d) a failed, revoked or replayed core, and the flag being off, do zero
//      policy work;
//   e) a forged body owner/device/hash never wins: the persist call carries the
//      hash of the authenticated bearer token;
//   f) the bounded separate lookup still works when the field is absent (older
//      database without the additive migration), including its 750ms deadline.
import { parsePaceCapture } from "../_shared/paceCapture.ts";
import type { TelemetryContextClient } from "./context.ts";

const assert = (condition: unknown, message: string): void => {
  if (!condition) throw new Error(message);
};

Deno.test("context port accepts a then-only SDK-style result", async () => {
  const result = { data: null, error: null };
  const thenOnly: PromiseLike<typeof result> = {
    then: (onfulfilled, onrejected) => Promise.resolve(result).then(onfulfilled, onrejected),
  };
  const port: TelemetryContextClient = {
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: () => thenOnly }) }) }),
    rpc: () => thenOnly,
  };
  assert((await port.from("simhub_ingest_devices").select("id").eq("token_hash", "hash").maybeSingle()).data === null, "thenable data");
  assert(!("catch" in thenOnly), "control must not be a full Promise");
});

Deno.test("PACE extension tuple preserves nullable fields and strict keys", () => {
  const metric = { id: "car", observedSessionTimeSeconds: 2, sectorMismatchCount: 0, sectorDiagnostic: null, sectorCount: null };
  const body = { schemaRevision: 1, observedSessionId: "session", segmentId: "segment", opponentMetrics: [metric], opponentLaps: [], traceChunks: [] };
  const parsed = parsePaceCapture(body);
  assert(parsed?.opponentMetrics[0].sectorDiagnostic === null, "explicit null retained");
  assert(!Object.hasOwn(parsed!.opponentMetrics[0], "sectorSource"), "missing remains missing");
  assert(parsePaceCapture({ ...body, opponentMetrics: [{ ...metric, forged: true }] }) === null, "unknown keys still rejected");
});

type Mode =
  | "embedded-allow"
  | "embedded-deny"
  | "embedded-null"
  | "embedded-malformed"
  | "embedded-future-version"
  | "absent-fallback-allow"
  | "absent-fallback-missing"
  | "absent-fallback-throw"
  | "absent-fallback-late"
  | "absent-fallback-late-reject"
  | "core-failed"
  | "core-replayed"
  | "core-rate-limited"
  | "revoked"
  | "flag-off";

const PERSIST = "simhub_persist_v3";
const POLICY = "simhub_observation_policy_v1";

type Reply = {
  observation: {
    enabled: boolean;
    mode: string;
    available: boolean;
    policy: { captureAllowed: boolean; policyVersion: number | null };
  };
};

Deno.test({
  name: "real entry: policy comes from the persist result, never a second hop",
  fn: async () => {
    const originalFetch = globalThis.fetch;
    const originalServe = Deno.serve;
    const env = ["SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "SIMHUB_OBSERVATION_V1_ENABLED"];
    const previous = env.map(key => Deno.env.get(key));
    let handler: ((request: Request) => Response | Promise<Response>) | undefined;
    let mode: Mode = "embedded-allow";
    let calls: string[] = [];
    let persistArgs: Record<string, unknown> | null = null;
    let policyArgs: Record<string, unknown> | null = null;
    let policyPending = false;
    let historyOverlapped = false;
    const did = "d5000000-0000-4000-8000-000000000003";
    const token = "s2e5-synthetic-device-token-000000000000";
    const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)))]
      .map(x => x.toString(16).padStart(2, "0")).join("");
    const fixture = JSON.parse(await Deno.readTextFile(
      new URL("../../../tools/simhub-plugin/3SM.EnduranceConnector.DiagnosticsTests/Fixtures/v3-frame-baseline.json", import.meta.url),
    ));
    try {
      Deno.env.set(env[0], "http://s2e5.invalid");
      Deno.env.set(env[1], "synthetic-lab-service-key");
      Deno.env.set(env[2], "true");
      // The assignment intentionally retains Deno.serve's actual overload type.
      Deno.serve = ((callback: typeof handler) => { handler = callback; return {}; }) as typeof Deno.serve;
      globalThis.fetch = async (input, init) => {
        const url = new URL(String(input));
        const name = url.pathname.split("/").at(-1)!;
        calls.push(name);
        const reply = (body: unknown) =>
          new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
        if (name === "simhub_observation_v1_available") return reply(true);
        if (name === "simhub_ingest_devices") {
          return reply({
            id: did, minimum: null,
            owner_user_id: "authenticated-owner",
            revoked_at: mode === "revoked" ? "now" : null,
            connector_id: "lab",
            endurance_event_id: null,
            endurance_team_id: null,
          });
        }
        const args = JSON.parse(String(init?.body));
        if (name === PERSIST) {
          persistArgs = args;
          assert(args.p_token_hash === hash, "persist must use the authenticated token hash");
          assert(args.p_v3_normalized.observationPolicyRequested === true, "ON intent missing at SQL boundary");
          if (mode === "core-failed") {
            return new Response(JSON.stringify({ code: "XX000", message: "synthetic" }),
              { status: 500, headers: { "Content-Type": "application/json" } });
          }
          const result = mode === "core-replayed"
            ? "replayed"
            : (mode === "core-rate-limited" ? "rate_limited" : "accepted");
          const row: Record<string, unknown> = { result, received_at: "synthetic" };
          if (mode.startsWith("embedded-")) {
            if (mode === "embedded-allow") row.observation_policy = { captureAllowed: true, policyVersion: 2 };
            else if (mode === "embedded-deny") row.observation_policy = { captureAllowed: false, policyVersion: null };
            else if (mode === "embedded-null") row.observation_policy = null;
            else if (mode === "embedded-malformed") row.observation_policy = { captureAllowed: "yes", policyVersion: 1 };
            else row.observation_policy = { captureAllowed: true, policyVersion: 3 };
          }
          return reply([row]);
        }
        if (name === POLICY) {
          policyArgs = args;
          assert(args.p_token_hash === hash, "forged payload hash won");
          if (mode === "absent-fallback-throw") throw new Error("synthetic rejection");
          if (mode === "absent-fallback-missing") {
            return new Response(JSON.stringify({ code: "PGRST202", message: "missing" }),
              { status: 404, headers: { "Content-Type": "application/json" } });
          }
          if (mode === "absent-fallback-late") {
            policyPending = true;
            await new Promise(resolve => setTimeout(resolve, 900));
            policyPending = false;
          }
          if (mode === "absent-fallback-late-reject") {
            await new Promise(resolve => setTimeout(resolve, 900));
            throw new Error("synthetic late rejection");
          }
          return reply({ captureAllowed: true, policyVersion: 4 });
        }
        if (name === "simhub_record_lap_times") {
          historyOverlapped = policyPending;
          return reply(null);
        }
        if (name === "simhub_record_tyre_observations") return reply(null);
        throw new Error("unexpected URL " + url.pathname);
      };
      await import("./index.ts");
      assert(handler, "actual entry did not register handler");

      const run = async (current: Mode, enabled = true) => {
        mode = current;
        calls = [];
        persistArgs = null;
        policyArgs = null;
        Deno.env.set(env[2], enabled ? "true" : "false");
        const body = {
          ...fixture,
          capturedAt: new Date().toISOString(),
          sequence: 1,
          ownerUserId: "forged-owner",
          tokenHash: "f".repeat(64),
          deviceId: "forged-device",
          observationPolicyRequested: { owner: "forged-owner", mode: "on" },
          ...(current === "absent-fallback-late" ? {
            lapTimes: [{ carId: "synthetic", sessionKey: "synthetic:1:0", lap: 7, seconds: 121.456, source: "sdk" }],
          } : {}),
        };
        const response = await handler!(new Request("http://s2e5.invalid/functions/v1/simhub-ingest-v3", {
          method: "POST",
          headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }));
        return { response, json: (await response.json()) as unknown as Reply };
      };
      const count = (name: string) => calls.filter(x => x === name).length;

      // (e) forged body values never win, in every successful mode.
      for (const current of ["embedded-allow", "absent-fallback-allow"] as Mode[]) {
        const { response, json } = await run(current);
        assert(response.status === 202, `${current}: accepted core lost`);
        assert(persistArgs!.p_token_hash === hash, `${current}: forged body hash won`);
        assert(!JSON.stringify(persistArgs).includes("forged-owner"), `${current}: body owner forwarded`);
        assert(!JSON.stringify(persistArgs).includes("forged-device"), `${current}: body device forwarded`);
        assert(JSON.stringify(json.observation.policy) === JSON.stringify(
          current === "embedded-allow"
            ? { captureAllowed: true, policyVersion: 2 }
            : { captureAllowed: true, policyVersion: 4 },
        ), `${current}: wrong policy`);
      }

      // (a)+(b) embedded allow: one persist, zero policy RPCs.
      {
        const { response, json } = await run("embedded-allow");
        assert(response.status === 202, "embedded allow lost core");
        assert(count(PERSIST) === 1, `exactly one persist call, got ${count(PERSIST)}`);
        assert(count(POLICY) === 0, `policy hop still used: ${count(POLICY)}`);
        assert(json.observation.enabled === true && json.observation.mode === "on", "observation flags changed");
        assert(json.observation.available === true, "availability changed");
        assert(json.observation.policy.captureAllowed === true, "allow not published");
        assert(json.observation.policy.policyVersion === 2, "version not published");
      }

      // (b) embedded deny: explicit deny, still zero hops.
      {
        const { response, json } = await run("embedded-deny");
        assert(response.status === 202, "embedded deny lost core");
        assert(count(PERSIST) === 1 && count(POLICY) === 0, "deny must not add a hop");
        assert(json.observation.policy.captureAllowed === false, "deny not published");
        assert(json.observation.policy.policyVersion === null, "deny must carry null version");
      }

      // Unknown future version is published verbatim, never blessed as 1.
      {
        const { json } = await run("embedded-future-version");
        assert(json.observation.policy.policyVersion === 3, "future version rewritten");
        assert(count(POLICY) === 0, "future version added a hop");
      }

      // (c) null and malformed embedded values: omit, never an extra hop.
      for (const current of ["embedded-null", "embedded-malformed"] as Mode[]) {
        const { response, json } = await run(current);
        assert(response.status === 202, `${current}: fail-closed lost the core`);
        assert(!("policy" in json.observation), `${current}: unusable policy published`);
        assert(count(PERSIST) === 1, `${current}: persist count changed`);
        assert(count(POLICY) === 0, `${current}: null must not trigger a second hop`);
      }

      // (f) absent field: the old bounded lookup still works, exactly once.
      {
        const { response, json } = await run("absent-fallback-allow");
        assert(response.status === 202, "fallback lost core");
        assert(count(POLICY) === 1, `fallback must read exactly once, got ${count(POLICY)}`);
        assert(policyArgs!.p_token_hash === hash, "fallback used the wrong hash");
        assert(json.observation.policy.policyVersion === 4, "fallback policy not published");
      }
      for (const current of ["absent-fallback-missing", "absent-fallback-throw"] as Mode[]) {
        const { response, json } = await run(current);
        assert(response.status === 202, `${current}: fallback fault lost core`);
        assert(count(POLICY) === 1, `${current}: fallback not attempted exactly once`);
        assert(!("policy" in json.observation), `${current}: fault published a policy`);
      }
      {
        const started = performance.now();
        const { response, json } = await run("absent-fallback-late");
        const elapsed = performance.now() - started;
        assert(response.status === 202, "late fallback lost core");
        assert(!("policy" in json.observation), "late fallback published a policy");
        assert(elapsed < 5000, `fallback deadline lost: ${elapsed}ms`);
        assert(count(POLICY) === 1, "late fallback must read exactly once");
        assert(count("simhub_record_lap_times") === 1 && historyOverlapped, "policy/history no longer overlap");
        await new Promise(resolve => setTimeout(resolve, 250));
      }

      // (d) failed or replayed core: zero policy work, no observation block.
      {
        const { response, json } = await run("absent-fallback-late-reject");
        assert(response.status === 202, "late rejecting fallback lost core");
        assert(!("policy" in json.observation), "late rejection published policy");
        await new Promise(resolve => setTimeout(resolve, 250));
        assert(count(POLICY) === 1, "late rejection retried");
      }
      for (const [current, status] of [["core-replayed", 409], ["core-rate-limited", 429], ["core-failed", 500]] as [Mode, number][]) {
        const { response, json } = await run(current);
        assert(response.status === status, `${current}: core status changed`);
        assert(count(POLICY) === 0, `${current}: policy read on a failed core`);
        assert(!json.observation, `${current}: policy published on a failed core`);
      }

      // (d) revoked device: refused before any persist or policy call.
      {
        const { response, json } = await run("revoked");
        assert(response.status === 401, "revoked status changed");
        assert(count(PERSIST) === 0, "revoked device reached persist");
        assert(count(POLICY) === 0, "revoked device reached the policy lookup");
        assert(!json.observation, "revoked device published a policy");
      }
    } finally {
      globalThis.fetch = originalFetch;
      Deno.serve = originalServe;
      env.forEach((key, i) => previous[i] === undefined ? Deno.env.delete(key) : Deno.env.set(key, previous[i]!));
    }
  },
});

for (const setting of ["false", "absent", "unavailable", "default", "disabled", "active"]) Deno.test({
  name: `real entry: tyre proof and forged intent (observation/shadow: ${setting})`,
  fn: async () => {
    const on = ["default", "disabled", "active"].includes(setting);
    const originalFetch = globalThis.fetch;
    const originalServe = Deno.serve;
    const env = ["SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "SIMHUB_OBSERVATION_V1_ENABLED", "TYRE_SHADOW_SESSIONS_V2"];
    const previous = env.map(key => Deno.env.get(key));
    let handler: ((request: Request) => Response | Promise<Response>) | undefined;
    const calls: string[] = [];
    let persistedLayout: unknown;
    let tyreRaw: Record<string, unknown> | undefined;
    let tyreVersion: unknown;
    let policy: unknown = { captureAllowed: true, policyVersion: 2 };
    let owner: string | null = "owner";
    let minimum: string | null | undefined = null;
    let health_version: string | null = "0.4.2.1";
    let result = "accepted";
    const token = "s2e5-synthetic-device-token-000000000000";
    const fixture = JSON.parse(await Deno.readTextFile(
      new URL("../../../tools/simhub-plugin/3SM.EnduranceConnector.DiagnosticsTests/Fixtures/v3-frame-baseline.json", import.meta.url),
    ));
    try {
      Deno.env.set(env[0], "http://s2e5.invalid");
      Deno.env.set(env[1], "synthetic-lab-service-key");
      if (setting === "absent") Deno.env.delete(env[2]);
      else Deno.env.set(env[2], setting === "false" ? "false" : "true");
      if (setting === "default") Deno.env.delete(env[3]);
      else Deno.env.set(env[3], setting === "disabled" ? "false" : "true");
      Deno.serve = ((callback: typeof handler) => { handler = callback; return {}; }) as typeof Deno.serve;
      globalThis.fetch = (input, init) => {
        const url = new URL(String(input));
        const name = url.pathname.split("/").at(-1)!;
        calls.push(name);
        const reply = (body: unknown) =>
          Promise.resolve(new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } }));
        if (name === "simhub_observation_v1_available") return reply(on);
        if (name === "simhub_ingest_devices") {
          return reply({ id: "d5000000-0000-4000-8000-000000000004", minimum, health_version, owner_user_id: owner, revoked_at: null, connector_id: "lab", endurance_event_id: null, endurance_team_id: null });
        }
        if (name === "simhub_persist_v3") {
          const args = JSON.parse(String(init?.body));
          persistedLayout = args.p_v3_normalized.identity.trackConfig;
          assert(args.p_v3_normalized.observationPolicyRequested === on, "forged intent reached SQL");
          return reply([{ result, received_at: "synthetic", observation_policy: policy }]);
        }
        if (name === "simhub_observation_policy_v1") return reply({ captureAllowed: true, policyVersion: 2 });
        if (name === "simhub_record_tyre_observations") {
          const row = JSON.parse(String(init?.body)).p_rows[0];
          tyreRaw = row.raw;
          tyreVersion = row.connectorVersion;
          return reply(null);
        }
        throw new Error("unexpected URL " + url.pathname);
      };
      // Isolate startup flags and capability cache.
      await import(new URL(`./index.ts?s2e5-mode-${setting}`, import.meta.url).href);
      assert(handler, "actual entry did not register handler");
      const capturedAt = new Date().toISOString();
      const expected = { owner: "owner", race: "sim-sub24-s2", driver: "user-jaimy", car: "car-mercedes-gt3",
        track: 42, layout: "Full Course", compound: 4, capturedAt, inCar: true };
      const request = (sessionType: string, session = {}, identity = {}, tyres = {}, source?: unknown) => {
        calls.length = 0;
        tyreRaw = undefined;
        return handler!(new Request("http://s2e5.invalid/functions/v1/simhub-ingest-v3", {
          method: "POST",
          headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
          body: JSON.stringify({ ...fixture, source, ownerUserId: "forged", observationPolicyRequested: true,
            shadowSessionV2: { owner: "forged" }, observation_policy: { captureAllowed: true, policyVersion: 1 },
            session: { ...fixture.session, sessionType, observedSessionId: expected.race, ...session },
            identity: { ...fixture.identity, ...identity }, tyres: { ...fixture.tyres, ...tyres }, capturedAt, sequence: 1 }),
        }));
      };
      const send = async (...args: Parameters<typeof request>) => {
        const [sessionType] = args;
        const response = await request(...args);
        const json = await response.json() as Reply;
        assert(response.status === 202 && tyreRaw, `${sessionType}: lost accepted frame or tyre write`);
        const raw = tyreRaw!;
        assert(calls.filter(x => x === POLICY).length === (policy === undefined && on ? 1 : 0), "policy hop changed");
        assert(calls.filter(x => x === PERSIST).length === 1 &&
          calls.filter(x => x === "simhub_record_tyre_observations").length === 1, "write count changed");
        assert((json.observation.mode === "on") === on, "mode mismatch");
        assert(json.observation.enabled === (on || setting === "unavailable"), "flag not reported");
        if (on && policy === undefined) assert(json.observation.policy.policyVersion === 2, "fallback ACK lost");
        if (!on) assert(!("policy" in json.observation), "flag off published a policy");
        if (sessionType !== "Race") assert(!("shadowRaceV1" in raw), "non-race got race proof");
        return raw;
      };
      const practice = await send("Practice");
      assert(calls.includes("simhub_observation_v1_available") === (on || setting === "unavailable"), "mode probe mismatch");
      if (setting === "false") {
        assert(calls.filter(x => x === "simhub_ingest_devices").length === 1, "device lookup count");
        minimum = "0.4.2.2";
        for (const source of [undefined, { connectorVersion: "0.4.2.1" }, { connectorVersion: "invalid" }]) {
          const blocked = await request("Race", {}, {}, {}, source);
          assert(blocked.status === 403 && (await blocked.json()).error === "connector_update_required", "hold missing");
          assert(calls.join() === "simhub_ingest_devices", "blocked frame reached persistence");
        }
        await send("Practice", {}, {}, {}, { connectorVersion: "0.4.2.2" });
        health_version = "0.4.10.0";
        await send("Practice");
        const downgrade = await request("Race", {}, {}, {}, { connectorVersion: "0.4.2.1" });
        assert(downgrade.status === 403, "old frame bypassed via health");
        minimum = undefined;
        assert((await request("Race")).status === 503 && !calls.includes(PERSIST), "missing policy accepted");
        minimum = null;
      }
      await send("Race", {}, {}, {}, { connectorVersion: "1.2.3.4", simHubVersion: "9.0" });
      assert(tyreVersion === "1.2.3.4", "missing same-frame connector version");
      const race = await send("Race");
      assert(tyreVersion === null, "version carried across frames");
      assert(JSON.stringify(race.shadowRaceV1) === JSON.stringify(expected) && !("shadowSessionV2" in race), "race changed");
      assert(!("shadowRaceV1" in await send("Race", { observedSessionId: null })), "unproven race");
      const nord = { trackId: 249, trackName: "Nürburgring Nordschleife", trackConfig: null };
      for (const kind of ["Race", "Practice", "Offline Testing"]) {
        const key = kind === "Race" ? "shadowRaceV1" : "shadowSessionV2";
        const allowed = kind === "Race" || setting === "active";
        const raw = await send(kind, {}, nord);
        assert(persistedLayout === null, "tyre layout leaked into telemetry");
        const proof = raw[key] as Record<string, unknown> | undefined;
        if (allowed) {
          assert(proof?.track === 249 && proof.layout === "Industriefahrten" &&
            (kind === "Race" || proof.kind === kind.toLowerCase()), `${kind}: missing Nordschleife proof`);
          const explicit = await send(kind, {}, { ...nord, trackConfig: "Other" });
          assert((explicit[key] as Record<string, unknown>)?.layout === "Other", "explicit layout overwritten");
        } else assert(!(key in raw), `${kind}: layout bypassed flags`);
        // The adjacent ID has its own layout, even with a misleading display name.
        const gp = await send(kind, {}, { ...nord, trackId: 250 }, {}, { game: "IRacing" });
        if (allowed) {
          const layoutProof = gp[key] as Record<string, unknown> | undefined;
          assert(layoutProof?.track === 250 && layoutProof.layout === "Grand Prix", `${kind}: missing catalog layout`);
          assert(persistedLayout === null, "catalog layout leaked into telemetry");
        } else assert(!(key in gp), `${kind}: catalog bypassed flags`);
        for (const trackId of [12, 2147483647, null]) {
          assert(!(key in await send(kind, {}, { ...nord, trackId })), "inferred by name or adjacent ID");
        }
        assert(!(key in await send(kind, {}, nord, {}, { game: "Other" })), "inferred outside iRacing");
        assert(!(key in await send(kind, {}, nord, {}, { game: "Other Simulation With A Long Game Name" })), "invalid game inferred as iRacing");
        assert((key in await send(kind, {}, nord, {}, { game: "iRacing" })) === allowed, "explicit iRacing gate changed");
        assert(!(key in await send(kind, { observedSessionId: null }, nord)), "layout bypassed session gate");
      }
      assert(!("shadowSessionV2" in await send("Qualifying", {}, nord)), "layout bypassed session type");
      if (setting !== "active") {
        assert(!("shadowSessionV2" in practice) && !("shadowSessionV2" in await send("Offline Testing")), "inactive proof");
        return;
      }
      const checkProof = (raw: Record<string, unknown>, kind: string, policyVersion: number, compound: number, layout = expected.layout) => {
        const proof = raw.shadowSessionV2 as Record<string, unknown> | undefined;
        const fields = Object.entries({ ...expected, layout, compound, kind, policyVersion });
        assert(proof && Object.keys(proof).length === fields.length && fields.every(([k, v]) => proof[k] === v),
          `${kind}: wrong same-frame proof`);
      };
      checkProof(practice, "practice", 2, 4);
      policy = { captureAllowed: true, policyVersion: 1 };
      checkProof(await send("Offline Testing", {}, {}, { compoundId: 0 }), "offline testing", 1, 0);
      for (const kind of ["Qualifying", "Testing", "Open Practice"]) {
        assert(!("shadowSessionV2" in await send(kind)), `${kind} got proof`);
      }
      checkProof(await send("Practice", {}, { trackConfig: null }, {}, {}), "practice", 1, 4, "Historical Grand Prix");
      for (const source of [false, [], "IRacing", { game: null }, { game: 42 }, { game: " " }]) {
        assert(!("shadowRaceV1" in await send("Race", {}, nord, {}, source)), "malformed source inferred");
      }
      for (const trackConfig of ["", " ", 42, [], "x".repeat(121)]) {
        const response = await request("Race", {}, { ...nord, trackConfig });
        assert(response.status === 422 && !tyreRaw && !calls.includes(PERSIST), "malformed config accepted");
      }
      for (const field of ["currentDriverId", "carId", "trackId"]) {
        assert(!("shadowSessionV2" in await send("Practice", {}, { [field]: null })), `missing ${field}`);
      }
      assert(!("shadowSessionV2" in await send("Practice", { observedSessionId: null })), "missing session");
      assert(!("shadowSessionV2" in await send("Practice", { isInCar: false })), "not driving");
      assert(!("shadowSessionV2" in await send("Practice", {}, {}, { compoundId: null })), "missing compound");
      owner = null;
      assert(!("shadowSessionV2" in await send("Practice")), "missing owner");
      owner = "owner";
      result = "replayed";
      assert((await request("Practice")).status === 409 && !calls.includes("simhub_record_tyre_observations"),
        "replayed frame wrote tyre evidence");
      result = "accepted";
      for (policy of [null, { captureAllowed: false, policyVersion: 2 }, { captureAllowed: "true", policyVersion: 1 },
        { captureAllowed: true, policyVersion: 3 }, { captureAllowed: true, policyVersion: "1" }, undefined]) {
        assert(!("shadowSessionV2" in await send("Offline Testing", {}, nord)), "layout bypassed consent");
        assert(!("shadowSessionV2" in await send("Practice")), `unauthorized policy: ${JSON.stringify(policy)}`);
      }
    } finally {
      globalThis.fetch = originalFetch;
      Deno.serve = originalServe;
      env.forEach((key, i) => previous[i] === undefined ? Deno.env.delete(key) : Deno.env.set(key, previous[i]!));
    }
  },
});
