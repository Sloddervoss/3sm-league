// Executed by run.py. Replace Deno's listener and SDK fetch only, not the handler or serializer.
import assert from "node:assert/strict";
const [dll, mode, batch, scenario = ""] = Deno.args;
const stale = scenario === "stale", slow = scenario === "slow";
const backlog = scenario === "backlog", late = scenario === "late";
const mixed = scenario === "mixed";
const delayed = late || mixed;
const psql = Deno.env.get("PSQL_BIN")!;
const decoder = new TextDecoder();
const db = Deno.env.get("PGDATABASE");
assert(
  ["race", "practice", "dry", "swap"].includes(mode) &&
    /^(?:[234]{3}|backlog|mixed|late|slow|stale)?$/.test(scenario) &&
    db === `linechain_${mode}${scenario}`,
);
assert(Deno.env.get("PGHOST")?.startsWith("/"));
function query(statement: string, service = false) {
  const child = new Deno.Command(psql, {
    args: [
      "-XqAt",
      "-v",
      "ON_ERROR_STOP=1",
      "-c",
      `DO $$ BEGIN IF current_database()<>'${db}' OR inet_server_addr() IS NOT NULL OR current_setting('listen_addresses')<>'' THEN RAISE EXCEPTION 'fixture required'; END IF; END $$;
    ${
        service
          ? "set role service_role;set request.jwt.claim.role='service_role';"
          : ""
      } ${statement}`,
    ],
  }).outputSync();
  if (!child.success) {
    throw Error("SQL " + decoder.decode(child.stderr).split("\n")[0]);
  }
  return JSON.parse(decoder.decode(child.stdout));
}
function lit(x: unknown): string {
  if (x == null) return "NULL";
  if (typeof x === "object") return lit(JSON.stringify(x)) + "::jsonb";
  return "'" + String(x).replaceAll("'", "''") + "'";
}
let handler!: (req: Request) => Promise<Response>;
Object.assign(Deno, {
  serve: (f: typeof handler) => {
    handler = f;
  },
});
for (
  const [k, v] of Object.entries({
    SUPABASE_URL: "http://lab.invalid",
    SUPABASE_SERVICE_ROLE_KEY: "lab",
    SIMHUB_OBSERVATION_V1_ENABLED: "true",
    SIMHUB_OBSERVATION_V2_DEPLOYED: "true",
    SIMHUB_LINE_V1_ENABLED: "true",
  })
) Deno.env.set(k, v);
const unexpected = new Set<string>();
let persists = 0;
globalThis.fetch = async (input, init) => {
  const url = new URL(String(input));
  const name = url.pathname.split("/").at(-1)!;
  if (url.origin !== "http://lab.invalid") throw Error("unexpected origin");
  if (name === "simhub_ingest_devices") {
    const hash = url.searchParams.get("token_hash");
    assert(hash && hash.startsWith("eq."));
    return Response.json(
      query(
        `select to_jsonb(d)-'token_hash' from public.simhub_ingest_devices d where token_hash=${
          lit(hash.slice(3))
        }`,
        true,
      ),
    );
  }
  if (
    [
      "simhub_persist_v3",
      "simhub_line_v1_ready",
      "simhub_observation_v1_available",
      "simhub_observation_policy_v1",
    ].includes(name)
  ) {
    const body = await new Request(url, init).json();
    const args = Object.entries(body).map(
      ([k, v]) => {
        assert(/^p_[a-z_0-9]+$/.test(k));
        return `${k}=>${lit(v)}`;
      },
    );
    const rpc = `public.${name}(${args.join(",")})`;
    if (name === "simhub_persist_v3") persists++;
    return Response.json(
      query(
        name === "simhub_persist_v3"
          ? `select json_agg(r) from ${rpc} r`
          : `select to_jsonb(${rpc})`,
        true,
      ),
    );
  }
  unexpected.add(name);
  throw Error("unexpected fetch");
};
await import("../../functions/simhub-ingest-v3/index.ts");
function once(expectedRetries = 0) {
  const result = new Deno.Command("deno", {
    args: [
      "run",
      "--cached-only",
      "--no-lock",
      "--unstable-sloppy-imports",
      "--deny-net",
      "--allow-env=PGUSER,PGHOST,PGDATABASE,PSQL_BIN",
      "--allow-run=" + psql,
      "workers/pitwall-learning/main.ts",
      "--once",
    ],
    env: { PGUSER: "pitwall_learning_worker" },
  }).outputSync();
  assert(result.success, "worker failed");
  const stats = JSON.parse(decoder.decode(result.stdout));
  assert.deepEqual([
    stats.retries,
    stats.observations,
    stats.examples,
    stats.candidates,
  ], [expectedRetries, 0, 0, 0]);
  return stats;
}
const frames = batch === "1" ? 2 : 4;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
// Let one producer keep the original ledger and retry state. Do not release
// its next send until the current POST and its worker cycles have completed.
async function* posts() {
  const child = new Deno.Command("dotnet", {
    args: [dll, "--only-normal-observation"],
    env: { LINE_V1_CHAIN: mode, LINE_V1_BATCH: batch, LINE_V1_STREAM: "1" },
    stdin: "piped",
    stdout: "piped",
  }).spawn();
  const input = child.stdin.getWriter();
  let pending = "", last = "";
  try {
    for await (
      const chunk of child.stdout.pipeThrough(new TextDecoderStream())
    ) {
      const lines = (pending + chunk).split("\n");
      pending = lines.pop()!;
      for (const line of lines) {
        last = line;
        if (!line.startsWith("WIRE:")) continue;
        yield Uint8Array.from(atob(line.slice(5)), (c) => c.charCodeAt(0));
        if (persists < frames) await wait(slow ? 10500 / (frames - 1) : 500);
        await input.write(new TextEncoder().encode("next\n"));
      }
    }
    console.log(mode, pending || last);
    assert((await child.status).success, "connector diagnostics failed");
  } finally {
    await input.close();
    await child.status;
  }
}
let count = 0;
let firstCapture = 0, previousCapture = 0;
const expected = new Map<number, Record<string, unknown>>();
for await (const bytes of posts()) {
  const held = stale && count === 3;
  if (held) await wait(10500);
  const req = new Request("http://lab.invalid", {
    method: "POST",
    headers: {
      Authorization: "Bearer linechain-synthetic-not-a-real-device-token",
      "Content-Type": "application/json",
    },
    body: bytes,
  });
  assert.deepEqual(new Uint8Array(await req.clone().arrayBuffer()), bytes);
  const frame = JSON.parse(decoder.decode(bytes));
  const capture = Date.parse(frame.capturedAt);
  assert(capture > previousCapture);
  firstCapture ||= capture;
  previousCapture = capture;
  const res = await handler(req);
  const reply = await res.json();
  console.log(
    mode,
    frame.sequence,
    res.status,
    "ACK",
    reply.measurements?.laps?.accepted?.length,
  );
  assert.equal(res.status, 202);
  assert(reply.accepted && reply.lineV1);
  const ack = reply.measurements.laps;
  assert(ack.stored);
  assert.deepEqual(ack.rejected, []);
  assert.deepEqual(
    ack.accepted.map((a: { id: string; recordRevision: number }) =>
      a.id + ":" + a.recordRevision
    ).sort(),
    frame.lapSummaries.map((
      l: { summaryUid: string; recordRevision: number },
    ) => l.summaryUid + ":" + l.recordRevision).sort(),
  );
  count += frame.lapSummaries.length;
  assert.equal(query("select count(*) from simhub_lap_summaries"), count);
  for (const lap of frame.lapSummaries) {
    if (lap.observation.lineV1) {
      expected.set(lap.lapNumber, lap.observation.lineV1);
    }
    assert.equal(
      query(
        `select count(*) from simhub_lap_summaries where summary_uid=${
          lit(lap.summaryUid)
        } and record_revision=${lit(lap.recordRevision)} and observation=${
          lit(lap.observation)
        }`,
      ),
      1,
    );
  }
  assert.equal(
    query(
      `select count(*) from simhub_telemetry_latest where sequence=${
        lit(frame.sequence)
      } and connector_version='0.7.6.12' and not v3_normalized::text like '%lineV1%'`,
    ),
    1,
  );
  const [age, fresh] = query(`select json_build_array(
    round(extract(epoch from received_at-captured_at)*1000),
    captured_at between received_at-interval '10 seconds' and received_at+interval '1 second')
    from simhub_telemetry_latest`);
  console.log("capture span ms", capture - firstCapture, "receipt age ms", age);
  assert.equal(fresh, !held);
  if (held) assert(age > 10000);
  if ((backlog || delayed) && count > 1) {
    if (delayed && count === 2) {
      assert.equal(
        query(`with held as (update pitwall_learning.jobs
        set next_attempt_at=now()+interval '1 hour' where status='pending'
        returning id) select count(*) from held`),
        1,
      );
    }
    if (count < 4) continue;
    assert.equal(once().materialized, delayed ? 2 : 3);
  } else assert.equal(once().materialized, 1);
  if (scenario && !slow && !stale && count === 4) {
    const order = delayed ? "43" : backlog ? "432" : scenario;
    // Schedule real jobs, not sorted worker responses. Split the backlog so
    // only lap 4 is leased and confirmed in the first validation cycle.
    const pending = query(`with scheduled as (update pitwall_learning.jobs j
      set next_attempt_at=case when ${backlog} and c.lap<>4 then now()+interval '1 hour'
        else now()-interval '10 seconds'+strpos('${order}',c.lap::text)*interval '1 second' end
      from pitwall_learning.line_current c where c.revision=j.source_revision_id
      and j.status='pending' returning c.lap,j.next_attempt_at)
      select json_agg(lap order by next_attempt_at,lap desc) from scheduled`);
    assert.equal(pending.join(""), order);
    console.log("scheduled", scenario, pending);
  }
  if (batch === "1") {
    console.log(
      "pending by claim key",
      query(`select json_agg(l.lap_number order by j.next_attempt_at,j.id)
      from pitwall_learning.jobs j join pitwall_learning.source_revisions r on j.source_revision_id=r.id
      join simhub_lap_summaries l on l.summary_uid=r.source_uid where j.status<>'done'`),
    );
  }
  if ((backlog || delayed) && count === 4) {
    if (mixed) {
      // Same claim, but materialization sorts after both validations.
      assert.equal(
        query(
          `with released as (update pitwall_learning.jobs set next_attempt_at=now()
        where status='pending' and kind='materialize_capture_batch' returning id) select count(*) from released`,
        ),
        1,
      );
    }
    const first = once();
    assert.equal(first.jobs, mixed ? 3 : late ? 2 : 1);
    assert.equal(first.materialized, mixed ? 1 : 0);
    const readSeal = () =>
      query(`select jsonb_build_array(sealed_at,confirmed_at,frozen,pace,pins)
      from pitwall_learning.line_shadow where lap=4`);
    const seal = readSeal();
    assert(seal[0] && seal[1]);
    assert.equal(
      query(
        `with released as (update pitwall_learning.jobs set next_attempt_at=now()
      where status='pending' returning id) select count(*) from released`,
      ),
      delayed ? 1 : 2,
    );
    if (late) assert.equal(once().materialized, 1);
    assert.equal(once().jobs, delayed ? 1 : 2);
    assert.deepEqual(readSeal(), seal);
  } else assert.equal(once(held ? 1 : 0).jobs, frame.lapSummaries.length);
  assert.equal(
    query(
      `select count(*) from pitwall_learning.source_revisions r join simhub_lap_summaries l on l.summary_uid=r.source_uid and r.content_hash=l.content_hash and r.record_revision=l.record_revision where r.payload->'observation'=jsonb_strip_nulls(l.observation)`,
    ),
    count,
  );
  assert.equal(
    query(`select count(*) from pitwall_learning.jobs where status<>'done'`),
    held ? 1 : 0,
  );
  if (held) {
    assert.equal(
      query(`select count(*) from pitwall_learning.jobs j
        join pitwall_learning.line_current c on c.revision=j.source_revision_id
        where j.kind='source_validate' and j.status='pending' and c.lap=4
          and j.attempts=1 and j.next_attempt_at-j.updated_at=interval '5 seconds'`),
      1,
    );
  }
}
assert.equal(persists, frames);
if (slow) assert(previousCapture - firstCapture > 10000);
assert.equal(count, 4);
assert.equal(unexpected.size, 0);
assert.deepEqual([...expected.keys()], mode === "swap" ? [2, 4] : [2, 3, 4]);
assert.equal(
  query(`select count(*) from pitwall_learning.line_current`),
  expected.size,
);
const rows = query(
  `select coalesce(json_agg(s order by lap),'[]') from pitwall_learning.line_shadow s`,
);
console.log(
  mode,
  "current",
  expected.size,
  "sealed laps",
  rows.map((r: { lap: number }) => r.lap),
);
// Replayed after the swap: only driver B matches the delivering frame.
assert.deepEqual(
  rows.map((r: { lap: number }) => r.lap),
  stale ? [2, 3] : mode === "swap" ? [4] : [2, 3, 4],
);
for (const row of rows) {
  assert(row.sealed_at && !row.closed_at && !row.attempt);
  assert.equal(row.fact.sessionStartedAt, rows[0].fact.startedAt);
  if ((batch === "1" || backlog || delayed) && row.lap < 4) {
    assert.equal(row.frozen, null);
    assert.equal(row.confirmed_at, null);
  }
  const line = expected.get(row.lap)!;
  for (const [key, value] of Object.entries(line)) {
    assert.deepEqual(row.fact[key], value);
  }
  assert.equal(
    row.fact.scope.driver,
    mode === "swap" ? "driver-b" : "driver-a",
  );
  assert.equal(row.fact.sessionType, mode === "practice" ? "Practice" : "Race");
  assert.equal(row.fact.regime, "free");
  assert.equal(row.fact.endMs - row.fact.startMs, 90000);
  if (mode === "dry") assert(!("startMl" in row.fact || "endMl" in row.fact));
  else assert.equal(row.fact.startMl - row.fact.endMl, 3000);
  if (mode === "practice" || mode === "dry") assert.equal(row.frozen, null);
  if (mode === "swap" || row.lap !== 4) assert.equal(row.pace, null);
}
const last = rows.at(-1);
// The delivering frame reports completedLaps=4; laps 2 and 3 cannot confirm.
if (!stale) assert(last.confirmed_at);
if (stale) {
  assert(rows.every((r: typeof last) => r.confirmed_at === null));
  assert.equal(
    query("select count(*) from pitwall_learning.line_current where lap=4"),
    1,
  );
  assert(rows.every((r: typeof last) => !r.pace && !r.frozen?.features));
  console.log("stale: lap 4 stored, no seal or prediction");
} else if (late) assert.equal(last.pace, null);
else if (mode !== "swap") {
  assert.equal(last.pace.seconds, 90);
  assert.equal(last.pace.targetLap, 6);
  assert.deepEqual(
    last.pace.revisions,
    rows.map((r: { revision: string }) => r.revision),
  );
}
if (mode === "race" && !late && !stale) {
  assert.equal(last.frozen.reason, "no-fit");
  assert.equal(last.frozen.features.baseline, 3);
  assert.deepEqual(last.frozen.features.forecast.baselineSamples, [3, 3, 3]);
} else assert(!last.frozen?.features);
assert(
  query(
    `select to_jsonb(not advice_enabled and not exists(select from pitwall_learning.deployments)
 and not exists(select from pitwall_learning.models) and not exists(select from pitwall_learning.fuel_visibility where qualified_data is not null))
 from pitwall_learning.runtime_settings where id=1`,
  ),
);
console.log(
  "PASS",
  mode,
  "paceSeconds",
  last.pace?.seconds ?? null,
  "baselineLitres",
  last.frozen?.features?.baseline ?? null,
  "promotion=false",
);
