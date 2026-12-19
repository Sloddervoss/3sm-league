import type { TyreTelemetry } from "../_shared/tyreTelemetry.ts";
import { exact } from "../_shared/pitVisitV1.ts";
import { readPersistedObservationPolicy } from "../_shared/observationPolicyV1.ts";
import { ObservationProbeRetryMs, type ObservationCapability } from "./observationCapability.ts";

const uuid = /^(?!00000000-0000-0000-0000-000000000000)[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const fresh = (age: number) => age >= 0 && age < 60_000;

// No fallback lookup: consent must belong to this accepted persist. Recheck
// the same grant at response time; best-effort history may have taken too long.
export function wearReady(
  row: { received_at?: unknown; observation_policy?: unknown }, capturedAt: string, deviceId: string | null,
  ownerId: string | null, probe: ObservationCapability, started: number,
) {
  const policy = readPersistedObservationPolicy(row).policy;
  // The SQL column is a JSON object; only standalone lookups use row arrays.
  if (Array.isArray(row.observation_policy)) return false;
  if (policy?.captureAllowed !== true || (policy.policyVersion !== 1 && policy.policyVersion !== 2) ||
    !deviceId || !uuid.test(deviceId) || !ownerId || !uuid.test(ownerId) ||
    !probe.available || typeof row.received_at !== "string") return false;
  const now = Date.now();
  const received = Date.parse(row.received_at);
  const frame = Date.parse(capturedAt);
  return fresh(performance.now() - started) && now >= probe.checkedAt && now - probe.checkedAt < ObservationProbeRetryMs &&
    fresh(now - received) && frame <= received + 25 && now - frame < 60_000;
}

// A frozen observation can legitimately be much older than the frame. Never
// advance its clock here; cross-frame continuity belongs to the ordered replay.
export function privateWearEvidence(
  wire: unknown, tyres: TyreTelemetry, capturedAt: string, deviceId: string, ownerId: string,
) {
  if (!wire || typeof wire !== "object" || Array.isArray(wire)) return;
  const { wearEvidenceV1: value, wearPercent } = wire as Record<string, unknown>;
  if (!exact(value, ["epoch", "zoneMs", "counterMs"])) return;
  const { epoch, zoneMs, counterMs } = value;
  if (typeof epoch !== "string" || !/^[0-9a-f]{32}$/.test(epoch) ||
    epoch === deviceId.replaceAll("-", "") || epoch === ownerId.replaceAll("-", "") ||
    !Array.isArray(zoneMs) || zoneMs.length !== 12 || !Array.isArray(counterMs) || counterMs.length !== 4 ||
    !wearPercent || typeof wearPercent !== "object") return;
  const latest = Date.parse(capturedAt) + 25;
  const valid = (clock: unknown, reading: number | null | undefined) => clock === null ||
    (reading != null && typeof clock === "number" && Number.isSafeInteger(clock) && clock > 0 && clock <= latest);
  const corners = [["fl", "frontLeft"], ["fr", "frontRight"], ["rl", "rearLeft"], ["rr", "rearRight"]] as const;
  for (const [i, [short, long]] of corners.entries()) {
    // Legacy aliases are still valid for display, but two conflicting readings
    // cannot establish which value the private clock refers to.
    if (Object.hasOwn(wearPercent, short) && Object.hasOwn(wearPercent, long)) return;
    const zone = tyres.wearPercent[short];
    if (!valid(zoneMs[3 * i], zone?.l) || !valid(zoneMs[3 * i + 1], zone?.m) ||
      !valid(zoneMs[3 * i + 2], zone?.r) || !valid(counterMs[i], tyres.sets[long])) return;
  }
  return { epoch, zoneMs, counterMs };
}
