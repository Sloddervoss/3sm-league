import { needsUpdate } from "./updateHold.ts";
import { parseTelemetryV3Envelope, normalizeTelemetryEnvelope } from "../_shared/simhub.ts";
import type {
  NormalizedTelemetryEnvelope,
  TelemetryV3ParseOptions,
} from "../_shared/simhub.ts";

export type ResolvedTelemetryContext = {
  deviceId: string | null;
  eventId: string | null;
  teamId: string | null;
  isAuthority: boolean;
  raceRunId: string | null;
  runKind: string | null;
  hasActiveRaceRun: boolean;
  // Device-source fields needed by the V3 latest/event persistence path
  // (connector_id / simhub_version / owner / legacy race-team refs).
  connectorId: string | null;
  deviceName: string | null;
  ownerUserId: string | null;
  raceId: string | null;
  result:
    | "accepted_context"
    | "accepted_context_no_race_run"
    | "accepted_device_context"
    | "invalid_device"
    | "revoked"
    | "not_bound"
    | "not_authority"
    | "invalid_payload"
    | "version_check_unavailable"
    | "connector_update_required"
    | "unsupported_version";
  normalized: NormalizedTelemetryEnvelope | null;
};

/**
 * Resolve telemetry context from an authenticated device token and raw payload body.
 *
 * Flow:
 *  1. Hash token, look up device with server-owned update policy
 *  2. Parse body via version dispatch (normalizeTelemetryEnvelope handles V1/V2/V3)
 *  3. Resolve device binding (event/team) from device endurance columns
 *  4. Check primary authority (device_role = 'primary', device_status = 'active_binding')
 *  5. Resolve active raceRun via simhub_get_active_race_run (Phase B) if bound + primary
 *
 * Valid unbound/non-primary devices are accepted without team routing.
 * The persistence RPC rechecks binding/registration at write time.
 */
export type TelemetryContextClient = {
    from: (table: string) => {
      select: (cols: string) => {
        eq: (col: string, val: unknown) => {
          maybeSingle: () => PromiseLike<{ data: unknown; error: unknown }>;
        };
      };
    };
    rpc: (fn: string, params: Record<string, unknown>) => PromiseLike<{ data: unknown; error: unknown }>;
};

export const resolveTelemetryContext = async (
  token: string,
  rawBody: unknown,
  supabase: TelemetryContextClient,
  sha256: (s: string) => Promise<string>,
  parseOptions: TelemetryV3ParseOptions = {},
): Promise<ResolvedTelemetryContext> => {
  // 1. Hash token and look up device
  const tokenHash = await sha256(token);
  const { data: device, error: deviceError } = await supabase
    .from("simhub_ingest_devices")
    .select("id, owner_user_id, race_id, team_id, endurance_event_id, endurance_team_id, device_status, device_role, revoked_at, connector_id, device_name, minimum, health_version")
    .eq("token_hash", tokenHash)
    .maybeSingle();

  if (deviceError) return mkResult("version_check_unavailable", null);
  if (!device) {
    return mkResult("invalid_device", null);
  }
  const dev = device as unknown as {
    id: string; owner_user_id: string; race_id: string | null; team_id: string | null;
    endurance_event_id: string | null; endurance_team_id: string | null;
    device_status: string | null; device_role: string | null; revoked_at: string | null;
    connector_id: string | null; device_name: string | null;
    minimum: string | null; health_version: string | null;
  };
  if (dev.revoked_at) {
    return mkResult("revoked", null, dev.id);
  }

  // 2. Parse body via version dispatch
  let normalized: NormalizedTelemetryEnvelope;
  try {
    const root = rawBody as Record<string, unknown>;
    const version = root?.protocolVersion;
    if (version === 3) {
      // T13-S1: de observation-classifier krijgt de device-UUID uit DEZE
      // token-opzoeking. De override staat bewust hier, niet bij de aanroeper:
      // ook een toekomstige caller kan zo geen payload-device of zelfgekozen
      // UUID als "geauthenticeerd" doorgeven.
      normalized = parseTelemetryV3Envelope(rawBody, {
        ...parseOptions,
        authenticatedDeviceId: dev.id,
      });
    } else if (version === 1 || version === 2) {
      normalized = normalizeTelemetryEnvelope(rawBody);
    } else {
      console.error("[ingest] payload afgekeurd", { code: "protocol" });
      return mkResult("unsupported_version", null, dev.id);
    }
  } catch (fout) {
    // Never log a device identifier, arbitrary validator message or field value.
    const message = fout instanceof Error ? fout.message : "";
    const code = ["sequence", "capturedAt", "transportSessionId", "identity", "session",
      "timing", "position", "track", "fuel", "raceState", "pitService", "opponents"]
      .find(key => [key, `payload.${key}`].some(prefix =>
        message.startsWith(`${prefix}.`) || message.startsWith(`${prefix}[`) || message.startsWith(`${prefix} `)));
    console.error("[ingest] payload afgekeurd", { code: code ?? "invalid_payload" });
    return mkResult("invalid_payload", null, dev.id);
  }

  if (normalized.protocolVersion === 3 && needsUpdate(
    normalized.source?.connectorVersion ?? dev.health_version, dev.minimum ?? null,
  )) return mkResult("connector_update_required", null, dev.id);

  // 3-4. Resolve binding + check authority
  const eventId: string | null = dev.endurance_event_id ?? null;
  const teamId: string | null = dev.endurance_team_id ?? null;
  const isBound = eventId && teamId;

  const isPrimary = dev.device_role === "primary" && dev.device_status === "active_binding";
  if (!isBound || !isPrimary) {
    return {
      ...mkResult("accepted_device_context", normalized, dev.id),
      connectorId: dev.connector_id,
      deviceName: dev.device_name,
      ownerUserId: dev.owner_user_id,
    };
  }

  // 5. Resolve active race run (Phase B)
  let raceRunId: string | null = null;
  const { data: rrData } = await supabase.rpc("simhub_get_active_race_run", {
    p_event_id: eventId,
    p_team_id: teamId,
    p_run_kind: "race",
  });
  if (rrData) {
    const raw = Array.isArray(rrData) ? rrData[0] : rrData;
    raceRunId = (raw && typeof raw === "object" ? String((raw as Record<string, unknown>)["simhub_get_active_race_run"] ?? raw) : String(raw)) || null;
  }

  return {
    deviceId: dev.id,
    eventId, teamId,
    isAuthority: true,
    raceRunId,
    runKind: raceRunId ? "race" : null,
    hasActiveRaceRun: raceRunId !== null,
    connectorId: dev.connector_id,
    deviceName: dev.device_name,
    ownerUserId: dev.owner_user_id,
    raceId: dev.race_id,
    result: raceRunId ? "accepted_context" : "accepted_context_no_race_run",
    normalized,
  };
};

const mkResult = (
  result: ResolvedTelemetryContext["result"],
  normalized: NormalizedTelemetryEnvelope | null,
  deviceId?: string,
  eventId?: string | null,
  teamId?: string | null,
): ResolvedTelemetryContext => ({
  deviceId: deviceId ?? null,
  eventId: eventId ?? null,
  teamId: teamId ?? null,
  isAuthority: false,
  raceRunId: null,
  runKind: null,
  hasActiveRaceRun: false,
  connectorId: null,
  deviceName: null,
  ownerUserId: null,
  raceId: null,
  result,
  normalized,
});