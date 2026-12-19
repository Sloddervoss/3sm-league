// deno-lint-ignore no-import-prefix -- same pinned SDK as ingest-v3, no workspace import map
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.110.7";
import {
  assertAllowedOrigin,
  consumeEdgeRateLimit,
  deviceToken,
  jsonResponse,
  sha256Hex,
} from "./simhub.ts";
import { exact, type Fields } from "./pitVisitV1.ts";
import { needsUpdate } from "../simhub-ingest-v3/updateHold.ts";
import { versionPattern } from "../simhub-pit-visits-v1/parse.ts";

const limit = 4096;

async function readVisit(request: Request) {
  if (Number(request.headers.get("content-length")) > limit) return undefined;
  const reader = request.body?.getReader();
  if (!reader) return null;
  const buffer = new Uint8Array(limit);
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.length > limit) {
        void reader.cancel().catch(() => {});
        return undefined;
      }
      buffer.set(value, size);
      size += value.length;
    }
  } finally {
    reader.releaseLock();
  }
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
    buffer.subarray(0, size),
  );
}

const failures = new Map<string, number>([
  ["invalid_device", 401],
  ["policy_denied", 403],
  ["visit_conflict", 409],
  ["invalid_payload", 422],
  ["visit_out_of_window", 422],
  ["connector_update_required", 426],
  ["rate_limited", 429],
]);

// Route selection is fixed by the entrypoint, never by request data.
export function servePitReceipt(
  route: "visit" | "fact",
  parse: (raw: string) => Fields | null,
) {
  const fact = route === "fact";
  const enabled = Deno.env.get("SIMHUB_PIT_VISITS_V1_ENABLED") === "true" &&
    (!fact || Deno.env.get("SIMHUB_PIT_FACTS_V1_ENABLED") === "true");
  const url = Deno.env.get("SUPABASE_URL");
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const service = enabled && url && key
    ? createClient(url, key, { auth: { persistSession: false } })
    : null;
  const ackKeys = ["stored", "visitUid", "revision", "result"];
  if (fact) ackKeys.push("kind");
  Deno.serve(async (request: Request) => {
    const fail = (status: number, error: string) =>
      jsonResponse(request, { error }, status);
    const unavailable = () => fail(503, "unavailable");
    if (!enabled) return fail(404, "disabled");
    if (request.method !== "POST") return fail(405, "method_not_allowed");
    if (!service) return unavailable();
    try {
      assertAllowedOrigin(request);
    } catch {
      return fail(403, "policy_denied");
    }
    const token = deviceToken(request);
    if (!token) return fail(401, "invalid_device");
    if (
      !/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(
        request.headers.get("content-type") ?? "",
      ) ||
      (request.headers.get("content-encoding") ?? "identity").toLowerCase() !==
        "identity"
    ) return fail(415, "unsupported_media_type");
    try {
      const address = request.headers.get("cf-connecting-ip") ||
        request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
        "unknown";
      if (
        !await consumeEdgeRateLimit(
          `pit-${route}s-v1-address:${address}`,
          600,
          60000,
        )
      ) return fail(429, "rate_limited");
      let visit;
      try {
        const raw = await readVisit(request);
        if (raw === undefined) return fail(413, "payload_too_large");
        visit = parse(raw ?? "");
      } catch {
        return fail(400, "invalid_json");
      }
      if (!visit) return fail(422, "invalid_payload");
      const hash = await sha256Hex(token);
      // Same effective per-device + global floor as ingest-v3. No fallback to
      // health: each closed visit has a required original connector version.
      const { data: device, error } = await service.from(
        "simhub_ingest_devices",
      )
        .select("revoked_at, expires_at, minimum").eq("token_hash", hash)
        .maybeSingle();
      if (error) return unavailable();
      if (!device || device.revoked_at !== null) {
        return fail(401, "invalid_device");
      }
      if (
        device.expires_at !== null &&
        !(typeof device.expires_at === "string" &&
          Date.parse(device.expires_at) > Date.now())
      ) return fail(401, "invalid_device");
      if (
        device.minimum !== null &&
        (typeof device.minimum !== "string" ||
          !versionPattern.test(device.minimum))
      ) return unavailable();
      if (needsUpdate(visit.connectorVersion as string, device.minimum)) {
        return fail(426, "connector_update_required");
      }

      // The write RPC locks and rechecks authorization, version, epoch and retention.
      // A separate grant read is not proof of consent at commit time.
      const stored = fact
        ? await service.rpc("simhub_store_pit_fact_v1", {
          p_token_hash: hash,
          p_fact: visit,
        })
        : await service.rpc("simhub_store_pit_visit_v1", {
          p_token_hash: hash,
          p_visit: visit,
        });
      if (stored.error !== null) return unavailable();
      const ack: unknown = stored.data;
      if (exact(ack, ["error"]) && typeof ack.error === "string") {
        if (fact && ack.error === "parent_pending") return fail(503, ack.error);
        if (fact && ack.error === "fact_conflict") return fail(409, ack.error);
        const status = failures.get(ack.error);
        return status ? fail(status, ack.error) : unavailable();
      }
      if (
        !exact(ack, ackKeys) || (fact && ack.kind !== visit.kind) ||
        ack.stored !== true || ack.visitUid !== visit.visitUid ||
        ack.revision !== visit.revision ||
        (ack.result !== "inserted" && ack.result !== "duplicate")
      ) return unavailable();
      return jsonResponse(request, ack, 200);
    } catch {
      return unavailable();
    }
  });
}
