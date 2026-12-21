import { z } from "zod";
import { supabase } from "@/integrations/supabase/client";

export const choices = ["unknown", "new", "used", "retained"] as const;
const wheel = z.enum(choices);
const wheels = z.array(wheel).length(4); // FL FR RL RR
const revision = z.int().nonnegative();
const visit = z.object({
  sessionKey: z.string().refine(value => value.trim().length > 0),
  anchorSeq: z.int().nonnegative(),
  lap: z.int().nonnegative().nullable(),
  exitAt: z.iso.datetime({ offset: true }).regex(/(?:Z|\+00:00)$/),
  revision,
  wheels: wheels.nullable(),
});
const feed = z.object({ stops: z.array(visit).max(5) });
const receipt = z.object({ ok: z.literal(true), revision });
export type Visit = z.infer<typeof visit>;
export type Wheels = z.infer<typeof wheels>;
export const all = (value: Wheels[number]): Wheels => [value, value, value, value];
export const same = (a: Wheels, b: Wheels) => a.every((value, i) => value === b[i]);
const sameVisit = (a: Visit, b: Visit) => a.sessionKey === b.sessionKey && a.anchorSeq === b.anchorSeq;

// The authenticated client supplies identity. Neither team nor current telemetry is a stop selector.
type Rpc = (name: "get_personal_wheel_stops" | "report_personal_wheel_stop", args: Record<string, unknown>) =>
  PromiseLike<{ data: unknown; error: unknown }>;
const rpc: Rpc = (name, args) => (supabase.rpc as unknown as Rpc)(name, args);

export async function readStops(deviceId: string) {
  const { data, error } = await rpc("get_personal_wheel_stops", { p_device_id: deviceId });
  if (error) throw error;
  const { stops } = feed.parse(data);
  if (stops.some((stop, i) => stops.findIndex(row => sameVisit(row, stop)) !== i)) throw Error();
  return stops;
}

export async function reportStop(deviceId: string, stop: Visit, draft: Wheels) {
  const { data, error } = await rpc("report_personal_wheel_stop", {
    p_device_id: deviceId, p_session_key: stop.sessionKey, p_anchor_seq: stop.anchorSeq,
    p_expected_revision: stop.revision, p_wheels: draft,
  });
  if (error) throw error;
  const ack = receipt.parse(data);
  if (ack.revision !== stop.revision + 1) throw Error();
  return ack.revision;
}

export function verifiedIndex(stops: Visit[], previous: Visit, expected: Wheels, version: number) {
  const index = stops.findIndex(row => sameVisit(row, previous));
  const current = stops[index];
  if (!current || current.exitAt !== previous.exitAt || current.lap !== previous.lap ||
    current.revision !== version || !same(current.wheels ?? all("unknown"), expected)) throw Error();
  return index;
}
