import { z } from "zod";

export const reasons = {
  invalid_frame: { nl: "Ongeldige meting", en: "Invalid reading" },
  discontinuity: { nl: "Onderbroken meetreeks", en: "Interrupted readings" },
  missing_entry: { nl: "Pitingang ontbreekt", en: "Missing pit entry" },
  missing_exit: { nl: "Pituitgang ontbreekt", en: "Missing pit exit" },
  missing_data: { nl: "Gegevens ontbreken", en: "Missing data" },
  counter_conflict: { nl: "Tellers spreken elkaar tegen", en: "Conflicting counters" },
  fuel_increase: { nl: "Brandstofniveau gestegen", en: "Fuel level increased" },
  wear_increase: { nl: "Bandenwaarde gestegen", en: "Tyre reading increased" },
  stale_wear: { nl: "Verouderde bandenmeting", en: "Stale tyre reading" },
  unknown_pit: { nl: "Pitstatus onbekend", en: "Unknown pit status" },
  unproven_change: { nl: "Bandenwissel niet bevestigd", en: "Unconfirmed tyre change" },
  too_short: { nl: "Minder dan drie ronden", en: "Fewer than three laps" },
  implausible_rate: { nl: "Onwaarschijnlijk slijtagetempo", en: "Implausible wear rate" },
  lap_coverage: { nl: "Onvolledige rondegegevens", en: "Incomplete lap coverage" },
  timing: { nl: "Ongeldige tijdmeting", en: "Invalid timing" },
};
export const kinds = {
  race: { nl: "Race", en: "Race" },
  practice: { nl: "Training", en: "Practice" },
  "offline testing": { nl: "Offline testen", en: "Offline testing" },
};
const count = z.number().int().min(0).max(2147483647);
const group = z.strictObject({
  car: z.string().regex(/^[A-Za-z0-9_ .-]{1,80}$/).refine(value => value.trim() === value),
  trackId: count.positive(),
});
const error = z.number().min(0).max(5).nullable();
const tyre = group.extend({
  kind: z.enum(Object.keys(kinds) as (keyof typeof kinds)[]),
  blocks: count, cleanLaps: count, wheelSamples: count, issued: count, scored: count,
  rejected: z.strictObject(Object.fromEntries(Object.keys(reasons).map(key => [key, count.optional()]))),
  mae: error, baselineMae: error,
}).refine(row => row.scored <= row.issued && (row.scored > 0
  ? row.mae !== null && row.baselineMae !== null
  : row.mae === null && row.baselineMae === null));
const visit = group.extend({ visits: count, paired: count }).refine(row => row.paired <= row.visits);
export const snapshot = z.strictObject({
  generatedAt: z.iso.datetime({ precision: 3 }).nullable(),
  rows: z.array(tyre).max(1000).refine(rows => new Set(rows.map(r => `${r.car}:${r.trackId}:${r.kind}`)).size === rows.length),
  pit: z.array(visit).max(1000).refine(rows => new Set(rows.map(r => `${r.car}:${r.trackId}`)).size === rows.length),
});
export type Snapshot = z.infer<typeof snapshot>;
