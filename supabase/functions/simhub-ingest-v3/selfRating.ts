import { exact } from "../_shared/pitVisitV1.ts";
import type { ResolvedTelemetryContext } from "./context.ts";

const uuid = /^(?!00000000-0000-0000-0000-000000000000)[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const integer = (n: unknown, min: number, max: number): n is number =>
  typeof n === "number" && Number.isInteger(n) && n >= min && n <= max;

function validSample(value: unknown) {
  if (
    !exact(value, [
      "userId",
      "playerCarIdx",
      "driverCarIdx",
      "carIdx",
      "category",
      "iRating",
      "licenseClass",
      "safetyRating",
    ])
  ) return false;
  const { carIdx, safetyRating, licenseClass } = value;
  return integer(value.userId, 1, 2147483647) && integer(carIdx, 0, 63) &&
    value.playerCarIdx === carIdx && value.driverCarIdx === carIdx &&
    typeof value.category === "string" &&
    ["sports_car", "formula_car", "oval", "dirt_oval", "dirt_road"].includes(value.category) &&
    integer(value.iRating, 2, 20000) &&
    typeof licenseClass === "string" && ["A", "B", "C", "D", "R"].includes(licenseClass) &&
    typeof safetyRating === "number" && safetyRating >= 1 && safetyRating <= 4.99 &&
    Math.round(safetyRating * 100) / 100 === safetyRating;
}

// Called only after simhub_persist_v3 accepted this frame. SDK-only evidence
// (occupant, spectator, replay) stays with the sender; SQL rechecks the link,
// freshness, device ownership and the sample against the owner's verified ID.
export async function selfRatingAck(
  context: ResolvedTelemetryContext,
  source: unknown,
  probe: unknown,
  sample: unknown,
  lookup: (args: Record<string, unknown>, signal: AbortSignal) => PromiseLike<{ data: unknown; error: unknown }>,
): Promise<{ selfRatingUserId?: number | null }> {
  const hasSample = sample !== null && typeof sample === "object" && !Array.isArray(sample);
  if (probe !== true && !hasSample) return {};
  const denied = { selfRatingUserId: null };
  const { deviceId, ownerUserId, normalized: frame } = context;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // Current V3 sends version metadata without a game. Only an absent game
    // may use V3's iRacing default; malformed values normalize to null too.
    const gameMissing = source == null ||
      (typeof source === "object" && !Array.isArray(source) && !Object.hasOwn(source, "game"));
    if (
      !deviceId || !uuid.test(deviceId) || !ownerUserId || !uuid.test(ownerUserId) ||
      frame?.protocolVersion !== 3 || frame.session.isInCar !== true ||
      !["warmup", "parade_laps", "racing"].includes(frame.session.sessionState) ||
      frame.track.trackSurface === "not_in_world" ||
      (!gameMissing && frame.source?.game?.toLowerCase() !== "iracing") ||
      (frame.session.sessionType != null &&
        !["practice", "race", "qualify", "lone qualify", "open qualify", "qualifying", "warmup", "offline testing"]
          .includes(frame.session.sessionType.toLowerCase())) ||
      (probe != null && typeof probe !== "boolean") ||
      (probe === true ? sample != null : !validSample(sample))
    ) return denied;

    const controller = new AbortController();
    const deadline = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        resolve(null);
        controller.abort();
      }, 250);
    });
    const reply = await Promise.race([
      deadline,
      lookup({
        p_device_id: deviceId,
        p_owner_user_id: ownerUserId,
        p_captured_at: frame.capturedAt,
        p_sample: probe === true ? null : sample,
      }, controller.signal),
    ]);
    if (reply?.error !== null || !integer(reply.data, 1, 2147483647)) return denied;
    return { selfRatingUserId: reply.data };
  } catch {
    // Never log a private sample, account identifier or RPC diagnostic.
    return denied;
  } finally {
    clearTimeout(timer);
  }
}
