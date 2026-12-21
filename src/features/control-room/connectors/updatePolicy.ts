import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";

export type Policy = { minimum: string | null; recommended: string | null };
export type UpdateState = "required" | "available" | "current" | "disabled" | "unknown";
export type DeviceUpdate = Policy & { installed: string | null; state: UpdateState };

const valid = (value: unknown): value is string => typeof value === "string" && /^\d{1,5}(\.\d{1,5}){3}$/.test(value);
function below(installed: string, threshold: string) {
  const target = threshold.split(".").map(Number);
  for (const [i, part] of installed.split(".").entries()) {
    if (Number(part) !== target[i]) return Number(part) < target[i];
  }
  return false;
}

export function validPolicy(value: unknown): value is Policy {
  if (!value || typeof value !== "object") return false;
  const { minimum, recommended } = value as Policy;
  return (minimum === null || valid(minimum)) && (recommended === null || valid(recommended))
    && !(minimum && recommended && below(recommended, minimum));
}

// HTTP 403 denies telemetry, but is not evidence that an update is required.
// A later accepted frame supersedes the last reported rejection.
export function ingestDenied(code?: string | null, http?: number | null, healthAt?: string | null, frameAt?: string | null) {
  if (code !== "INGEST_403" && code !== "INGEST_401" && http !== 403 && http !== 401) return false;
  return !(Date.parse(frameAt ?? "") > Date.parse(healthAt ?? ""));
}

export function deviceUpdate(policy: Policy | undefined, installed?: string | null): DeviceUpdate {
  const { minimum = null, recommended = null } = policy ?? {};
  const state = !policy || !valid(installed) ? "unknown"
    : minimum && below(installed, minimum) ? "required"
    : recommended && below(installed, recommended) ? "available"
    : minimum || recommended ? "current" : "disabled";
  return { minimum, recommended, installed: valid(installed) ? installed : null, state };
}

// Keep the receiver: Supabase's rpc method reads this.rest.
type UpdateClient = { rpc(name: "get_simhub_update_admin" | "set_simhub_update_admin" | "get_simhub_update_status" | "get_simhub_update_fleet",
  args?: { p_minimum: string | null; p_recommended: string | null }): PromiseLike<{ data: unknown; error: unknown }> };
const client = supabase as unknown as UpdateClient;

export async function savePolicy(policy: Policy) {
  if (!validPolicy(policy)) throw new Error("Invalid policy");
  const { data, error } = await client.rpc("set_simhub_update_admin", {
    p_minimum: policy.minimum, p_recommended: policy.recommended,
  });
  if (error || !validPolicy(data) || data.minimum !== policy.minimum || data.recommended !== policy.recommended)
    throw new Error("Policy not confirmed");
  return data;
}

export function useUpdatePolicy(userId?: string) {
  const query = useQuery({
    queryKey: ["simhub", "updates", "admin", userId], enabled: !!userId,
    queryFn: async () => {
      const { data, error } = await client.rpc("get_simhub_update_admin");
      if (error || !validPolicy(data)) throw new Error("Policy unavailable");
      return data;
    },
    retry: false, gcTime: 0, refetchInterval: 10_000,
  });
  return query.isSuccess && userId ? query.data : undefined;
}

export function useOwnUpdates(userId?: string) {
  return useDeviceUpdates("own", userId);
}

export function useFleetUpdates(userId?: string) {
  return useDeviceUpdates("fleet", userId);
}

export function updatePaused(update?: DeviceUpdate) {
  return !update || update.state === "required" || Boolean(update.minimum && update.state === "unknown");
}

function useDeviceUpdates(scope: "own" | "fleet", userId?: string) {
  const query = useQuery({
    queryKey: ["simhub", "updates", scope, userId], enabled: !!userId,
    queryFn: async () => {
      const { data, error } = await client.rpc(scope === "own" ? "get_simhub_update_status" : "get_simhub_update_fleet");
      if (error || !Array.isArray(data)) throw new Error("Device updates unavailable");
      const updates = new Map<string, DeviceUpdate>();
      for (const row of data) {
        if (typeof row?.device_id !== "string" || typeof row.required !== "boolean" || typeof row.available !== "boolean") continue;
        const { device_id, installed, required, available } = row;
        // A device-specific hold may exceed the global recommendation.
        if ((row.minimum !== null && !valid(row.minimum)) || (row.recommended !== null && !valid(row.recommended))) continue;
        const update = deviceUpdate(row, installed);
        if (required) update.state = "required";
        else if (available && update.installed) update.state = "available";
        else if (update.state === "required" || update.state === "available") update.state = "unknown";
        updates.set(device_id, update);
      }
      return updates;
    },
    retry: false, gcTime: 0, refetchInterval: 5_000,
  });
  return query.isSuccess && userId ? query.data : undefined;
}
