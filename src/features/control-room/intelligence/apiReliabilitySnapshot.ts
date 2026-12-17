import { z } from "zod";
import { supabase } from "@/integrations/supabase/client";

export const sources = ["lan", "public", "external"] as const;
export const periods = [1, 7, 30] as const;
const timestamp = z.string().datetime({ offset: true });
const count = z.number().int().safe().nonnegative();
const latency = z.number().finite().nonnegative().nullable();
const check = z.object({
  ok: z.boolean(), ms: latency, dnsMs: latency, tlsMs: latency, status: count.nullable(),
  error: z.enum(["dns", "tls", "connect", "timeout", "http", "body", "unknown"]).nullable(),
}).strict();
const snapshot = z.object({
  at: timestamp, lan: check, public: check, external: check.nullable(),
  tunnel: count.nullable(), replica: count.nullable(),
  windows: z.array(z.object({
    days: z.union([z.literal(1), z.literal(7), z.literal(30)]), source: z.enum(sources),
    samples: count, ok: count, p95Ms: latency,
  }).strict().refine(row => row.ok <= row.samples)).max(9)
    .refine(rows => new Set(rows.map(row => `${row.source}:${row.days}`)).size === rows.length),
  incidents: z.array(z.object({
    start: timestamp, end: timestamp.nullable(), source: z.enum([...sources, "tunnel", "replica"]), cause: z.string(),
  }).strict()),
  simhub: z.array(z.object({ endpoint: z.string(), status: count, count }).strict()),
  simhubSince: timestamp.nullable(),
}).strict();
export type ApiSnapshot = z.infer<typeof snapshot>;

export async function loadApiReliability() {
  // The generated client may predate the aggregate RPC. Validate its JSON before rendering.
  const { data, error } = await supabase.rpc("get_api_reliability" as never);
  const result = snapshot.nullable().safeParse(data);
  if (error || !result.success) throw new Error("API report unavailable");
  return result.data;
}
