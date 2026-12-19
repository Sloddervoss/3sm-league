import type { V3Normalized } from "../pitwallHelpers";

export interface PitLossScope {
  owner: string;
  car: string;
  driver: string;
  trackId: number;
  context: string;
}

const text = (value: unknown) => typeof value === "string" ? value.trim() : "";

/** Geen naam, apparaatmetadata of vastgehouden identiteit als vervanging voor het huidige frame. */
export function pitLossScope(viewer: string | undefined, owner: unknown, frame: V3Normalized | null, key: string): PitLossScope | null {
  const car = text(frame?.identity?.carId);
  const driver = text(frame?.identity?.currentDriverId);
  const trackId = frame?.identity?.trackId;
  const transport = text(frame?.transportSessionId);
  const observed = frame?.session?.observedSessionId;
  if (!viewer || viewer !== owner || !key || !transport || !car || !driver ||
      frame?.session?.isInCar !== true || typeof observed !== "string" ||
      !/^sim-(sub|event|uid)[1-9][0-9]{0,18}-s[0-9]{1,4}$/.test(observed) ||
      text(frame?.session?.sessionType).toLowerCase() !== "race" ||
      typeof trackId !== "number" || !Number.isInteger(trackId) || trackId < 1 || trackId > 2147483647) return null;
  return { owner: viewer, car, driver, trackId,
    context: JSON.stringify([key, transport, observed, frame?.identity?.trackConfig]) };
}

export interface LearnedPitLoss {
  source: "personal" | "insufficient" | "none";
  samples: number;
  lastLaneSeconds: number | null;
  lastStandingSeconds: number | null;
  lossSeconds: number | null;
}

const seconds = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;

/** Laatste bezoek en mediaan zijn onafhankelijk. Stilstand zit al in de pitstraattijd. */
export function mapLearnedPitLoss(raw: unknown): LearnedPitLoss | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const { source, samples } = record;
  if (source !== "personal" && source !== "insufficient" && source !== "none") return null;
  if (typeof samples !== "number" || !Number.isInteger(samples) || samples < 0 || samples > 50) return null;
  const loss = seconds(record.lossSeconds);
  // Mirror the v2 visit bounds. A positive segment time is deducted from the lane time.
  if (source === "personal" && (samples < 3 || loss === null || loss <= 0 || loss >= 300)) return null;
  const gross = seconds(record.lastLaneSeconds);
  const lane = source !== "none" && gross !== null && gross >= 3 && gross <= 300 ? gross : null;
  const standing = seconds(record.lastStandingSeconds);
  return {
    source, samples,
    lastLaneSeconds: lane,
    lastStandingSeconds: lane !== null && standing !== null && standing <= 180 && standing < lane ? standing : null,
    lossSeconds: source === "personal" ? loss : null,
  };
}

interface PitLossRpcClient {
  rpc(name: "pitwall_pit_loss_learned_v2", args: { p_car: string; p_track_id: number; p_driver: string }):
    PromiseLike<{ data: unknown; error: unknown }>;
}

export async function loadLearnedPitLoss(client: PitLossRpcClient, scope: PitLossScope): Promise<LearnedPitLoss | null> {
  const { data, error } = await client.rpc("pitwall_pit_loss_learned_v2", {
    p_car: scope.car, p_track_id: scope.trackId, p_driver: scope.driver,
  });
  return error ? null : mapLearnedPitLoss(data);
}
