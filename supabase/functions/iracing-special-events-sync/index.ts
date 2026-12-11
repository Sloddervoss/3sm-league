import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { createIRacingClient } from "../_shared/iracingClient.ts";
import { findPublishedSpecialSeason, hasSeriesScheduleRows, resolveCurrentSeriesSeasonId, seriesBucketForSeason, type PublishedSeason } from "./discovery.ts";
import {
  countAdmittedUpcomingEvents,
  findApprovedSpecialEvent,
  shouldImportSpecialEvent,
} from "./allowlist.ts";
import {
  discoverCombinedSeriesEvent,
  discoverSeriesRaces,
  discoverUpcomingSpecialEvents,
  normalizeSpecialEvent,
  resolveSeriesRoster,
  type SeriesSeed,
  type SpecialEventSeed,
} from "./normalize.ts";

declare const Deno: {
  env: { get(name: string): string | undefined };
  serve(handler: (request: Request) => Response | Promise<Response>): void;
};

type SeasonMapEntry = {
  kind?: "special" | "series";
  seasonId: number;
  seriesId?: number | null;
  combined?: boolean;
  localClassIds: string[];
  localCarMap?: Record<string, string>;
  seed: SpecialEventSeed;
};
type Counts = { events_seen: number; events_inserted: number; events_updated: number; slots_seen: number; slots_inserted: number; slots_updated: number };

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { "content-type": "application/json", "cache-control": "no-store" },
});
const bearer = (request: Request) => request.headers.get("authorization")?.replace(/^Bearer\s+/i, "").trim() ?? "";
const cleanError = (error: unknown) => String(error instanceof Error ? error.message : error)
  .replace(/bearer\s+[^\s]+/gi, "Bearer [REDACTED]")
  .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[REDACTED_EMAIL]")
  .replace(/((?:cookie|password|token|authorization|code_verifier)\s*[:=]\s*)[^\s,;]+/gi, "$1[REDACTED]")
  .replace(/([?&](?:token|key|code|password)=)[^&\s]+/gi, "$1[REDACTED]")
  .replace(/[A-Za-z0-9_-]{32,}/g, "[REDACTED]")
  .slice(0, 500);

const parseSeasonMap = (): SeasonMapEntry[] => {
  const raw = Deno.env.get("ENDURANCE_IRACING_SEASON_MAP_JSON") ?? "";
  if (!raw) throw new Error("ENDURANCE_IRACING_SEASON_MAP_JSON ontbreekt");
  const parsed = JSON.parse(raw) as unknown;
  if (!Array.isArray(parsed)) throw new Error("ENDURANCE_IRACING_SEASON_MAP_JSON moet een array zijn");
  return parsed.map((entry) => {
    const value = entry as Partial<SeasonMapEntry>;
    if (!Number.isInteger(value.seasonId) || Number(value.seasonId) <= 0 || !Array.isArray(value.localClassIds) || !value.localClassIds.every((id) => typeof id === "string")
      || (value.localCarMap !== undefined && (typeof value.localCarMap !== "object" || Array.isArray(value.localCarMap)
        || !Object.entries(value.localCarMap).every(([sourceKey, localId]) => sourceKey.trim() && typeof localId === "string" && localId.trim())))
      || !value.seed?.sourceKey || !value.seed?.name) {
      throw new Error("Ongeldige seasonmapping");
    }
    if (value.kind !== undefined && value.kind !== "special" && value.kind !== "series") {
      throw new Error("Ongeldig mappingtype");
    }
    // De seriesId is het anker waarmee het lopende seizoen wordt opgezocht. Zonder
    // dat anker valt de sync stil terug op het vaste seizoen en veroudert de
    // kalender zonder melding — daarom hier hard falen in plaats van doorgaan.
    if (value.kind === "series" && (!Number.isInteger(value.seriesId) || Number(value.seriesId) <= 0)) {
      throw new Error("seriesId ontbreekt bij een serie-mapping");
    }
    return value as SeasonMapEntry;
  });
};

const seasonIdFor = (entry: SeasonMapEntry, seasons: readonly PublishedSeason[] | null): number =>
  resolveCurrentSeriesSeasonId(entry.seasonId, entry.seriesId, seasons ?? []);

/**
 * Het jaar dat iRacing bij dit seizoen meldt. Zonder deze waarde zou een race uit
 * een seizoen dat over de jaarwisseling loopt onder het jaar van de configuratie
 * worden weggeschreven — met een verkeerd jaarlabel en een sleutel die kan botsen.
 */
const yearForSeason = (seasonId: number, seasons: readonly PublishedSeason[] | null): number | null => {
  const season = seasons?.find((candidate) => Number(candidate?.season_id) === seasonId);
  // Number(null) en Number("") zijn 0 en Number.isInteger(0) is true; zonder de
  // > 0-eis zou een ontbrekend veld als jaar 0 in de database belanden.
  const year = Number(season?.season_year);
  return Number.isInteger(year) && year > 0 ? year : null;
};

Deno.serve(async (request) => {
  if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
  const syncToken = Deno.env.get("ENDURANCE_IRACING_SYNC_TOKEN") ?? "";
  if (!supabaseUrl || !serviceKey || !anonKey || !syncToken) return json({ error: "server_configuration_missing" }, 503);

  const token = bearer(request);
  const scheduled = token.length >= 32 && token === syncToken;
  const service = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false } });
  if (!scheduled) {
    if (!token) return json({ error: "unauthorized" }, 401);
    const auth = createClient(supabaseUrl, anonKey, { auth: { persistSession: false } });
    const { data: userData, error: userError } = await auth.auth.getUser(token);
    if (userError || !userData.user) return json({ error: "unauthorized" }, 401);
    const { data: roles, error: roleError } = await service.from("user_roles").select("role").eq("user_id", userData.user.id);
    if (roleError || !(roles ?? []).some((row: { role: string }) => row.role === "super_admin")) {
      return json({ error: "forbidden" }, 403);
    }
  }

  // Sluit een verlopen lease af. De partial unique index op status='running'
  // maakt de daaropvolgende insert atomair bij gelijktijdige requests.
  const leaseCutoff = new Date(Date.now() - 15 * 60_000).toISOString();
  await service.from("endurance_iracing_sync_runs").update({
    status: "failed", finished_at: new Date().toISOString(), error_summary: "sync_lease_expired",
  }).eq("status", "running").lt("started_at", leaseCutoff);

  const { data: run, error: runError } = await service.from("endurance_iracing_sync_runs")
    .insert({ status: "running" }).select("id").single();
  if (runError?.code === "23505") return json({ error: "sync_already_running" }, 409);
  if (runError || !run) return json({ error: "sync_run_start_failed" }, 500);

  const counts: Counts = { events_seen: 0, events_inserted: 0, events_updated: 0, slots_seen: 0, slots_inserted: 0, slots_updated: 0 };
  const errors: string[] = [];
  // Niet-fatale signalen: ze veranderen de runstatus niet, maar staan wel in het
  // antwoord en daarmee in het journaal van de timer. Stilte is het echte risico.
  const warnings: string[] = [];
  try {
    const mapping = parseSeasonMap();
    if (!mapping.some((entry) => entry.kind === "series")) throw new Error("geen gevolgde endurance-series geconfigureerd");
    let calendarHtml = "";
    let calendarModifiedAt: string | null = null;
    let calendarSourceUrl: string | null = null;
    try {
      // Stable officiële Special Events route (public HTML). De oude WP page-id API
      // (wp/v2/pages/263677) is dood (HTTP 404); de en-server toegankelijke route is
      // dezelfde als de site-navigatiepagina. `discoverUpcomingSpecialEvents` in
      // normalize.ts parse de <h2>-events + "Cars Competing"-secties uit deze HTML.
      calendarSourceUrl = "https://www.iracing.com/special-events/";
      const calendarResponse = await fetch(calendarSourceUrl, {
        headers: { Accept: "text/html,application/xhtml+xml", "User-Agent": "3SM Endurance Sync/1.0" },
        redirect: "follow",
      });
      if (!calendarResponse.ok) throw new Error(`HTTP ${calendarResponse.status}`);
      calendarHtml = await calendarResponse.text();
      // fallback modified-at als header aanwezig is
      const lastMod = calendarResponse.headers.get("last-modified");
      if (lastMod) calendarModifiedAt = new Date(lastMod).toISOString();
      if (!calendarHtml || calendarHtml.length < 1000) throw new Error("lege officiële kalender");
    } catch (error) {
      errors.push(`official_calendar: ${cleanError(error)}`);
    }
    const discoveredSeeds = calendarHtml
      ? discoverUpcomingSpecialEvents(calendarHtml)
      : mapping.map((entry) => entry.seed);
    const mappingBySourceKey = new Map(mapping.map((entry) => [entry.seed.sourceKey, entry]));
    // Existing approved catalog entries must keep refreshing even before a
    // season mapping is published. Never expand the catalog to unknown events.
    const { data: knownEvents, error: knownError } = await service.from("endurance_iracing_events")
      .select("id,source_key,local_class_ids,cars,availability_status,event_end_date").eq("active", true);
    if (knownError) throw knownError;
    const knownByKey = new Map((knownEvents ?? []).map((event) => [event.source_key, event]));
    if (calendarHtml) {
      const discoveredKeys = new Set(discoveredSeeds.map((seed) => seed.sourceKey));
      for (const event of knownEvents ?? []) {
        if (event.source_key.includes(":week") || /:season\d+$/.test(event.source_key)
          || mappingBySourceKey.get(event.source_key)?.kind === "series") continue;
        if (event.event_end_date >= new Date().toISOString().slice(0, 10) && !discoveredKeys.has(event.source_key)) {
          errors.push(`${event.source_key}: verwacht event ontbreekt op officiële kalender; bestaande data behouden`);
        }
      }
    }
    let publishedSeasons: PublishedSeason[] | null = null;
    let clientPromise: ReturnType<typeof createIRacingClient> | null = null;
    const dataClient = async () => {
      clientPromise ??= createIRacingClient();
      try { return await clientPromise; }
      catch (error) { clientPromise = null; throw error; }
    };

    // Persist één genormaliseerd event + zijn child-slots. Idempotent op
    // source_key / (catalog_event_id, source_slot_key).
    const upsertEventAndSlots = async (normalized: Awaited<ReturnType<typeof normalizeSpecialEvent>>, entry: SeasonMapEntry | undefined) => {
      const { data: existing, error: existingError } = await service.from("endurance_iracing_events")
        .select("id,source_hash,source_payload,iracing_season_id,cars").eq("source_key", normalized.sourceKey).maybeSingle();
      if (existingError) throw existingError;
      const storedCars = new Map<string, string>((Array.isArray(existing?.cars) ? existing.cars : [])
        .filter((car) => typeof car?.sourceKey === "string" && typeof car?.localCarId === "string")
        .map((car) => [car.sourceKey, car.localCarId]));
      const localCarMap = entry?.localCarMap ?? {};
      const cars = normalized.cars.map((car) => ({
        ...car, localCarId: localCarMap[car.sourceKey] ?? storedCars.get(car.sourceKey) ?? null,
      }));
      const localCarIds = [...new Set(cars.flatMap((car) => car.localCarId ? [car.localCarId] : []))];

      // Een armere payload mag nooit een rijkere rij overschrijven. Levert iRacing
      // deze ronde geen tijden (seizoen net afgelopen of nog niet gepubliceerd), dan
      // zou de rij naar `tbd` gaan en verdwijnen de al bekende tijdsloten uit de
      // kalender — precies wat er met de Nürburgring van 7-8 november gebeurde.
      if (existing && normalized.slots.length === 0) {
        const { data: stillActive, error: activeError } = await service.from("endurance_iracing_event_slots")
          .select("id").eq("catalog_event_id", existing.id).eq("active", true).limit(1);
        if (activeError) throw activeError;
        if ((stillActive ?? []).length > 0) {
          errors.push(`${normalized.sourceKey}: iRacing leverde deze ronde geen tijdsloten; bestaande slots en status behouden`);
          return;
        }
      }

      // De eventsleutel bevat het weeknummer en het circuit, niet het seizoen. Komt
      // dezelfde week+baan in een volgend seizoen terug, dan wijst de sleutel naar
      // dezelfde rij. Hangt daar een echte 3SM-race aan, dan mag de sync die rij
      // niet stil vervangen: de kaart zou dan een andere race tonen dan waar de
      // inschrijving bij hoort, en de nieuwe race wordt door de unieke index
      // bovendien onactiveerbaar. Overslaan en melden is beter dan overschrijven.
      if (existing && entry?.seasonId != null && existing.iracing_season_id != null
        && Number(existing.iracing_season_id) !== Number(entry.seasonId)) {
        const { data: linked, error: linkedError } = await service.from("endurance_events")
          .select("id,name").eq("iracing_catalog_event_id", existing.id).limit(1).maybeSingle();
        if (linkedError) throw linkedError;
        if (linked) {
          // An official event was not imported; do not report complete coverage.
          errors.push(`${normalized.sourceKey}: rij is gekoppeld aan 3SM-event "${linked.name}"; seizoenswissel niet doorgevoerd`);
          return;
        }
      }
      // Pas tellen als vaststaat dat deze rij ook echt geschreven gaat worden.
      counts.events_seen += 1;
      counts.slots_seen += normalized.slots.length;

      const eventPayload = {
        source_key: normalized.sourceKey,
        iracing_series_id: entry?.seriesId ?? null,
        iracing_season_id: entry?.seasonId ?? null,
        name: normalized.name,
        year: normalized.year,
        circuit: normalized.circuit,
        configuration: normalized.configuration,
        track_id: normalized.trackId,
        event_start_date: normalized.dateStart,
        event_end_date: normalized.dateEnd,
        duration_minutes: normalized.durationMinutes,
        class_ids: normalized.classIds,
        local_class_ids: entry?.localClassIds ?? [],
        local_car_ids: localCarIds,
        cars,
        team_event: normalized.teamEvent,
        official_url: normalized.officialUrl,
        poster_url: normalized.posterUrl,
        source_payload: calendarHtml ? {
          provenance: entry
            ? "official iRacing Special Events page + authenticated Data API"
            : "official iRacing Special Events page; exact times pending explicit season mapping",
          calendar_source_url: calendarSourceUrl,
          calendar_modified_at: calendarModifiedAt,
          season_id: entry?.seasonId ?? null,
        } : existing?.source_payload ?? {
          provenance: "authenticated iRacing Data API; calendar verification pending",
          season_id: entry?.seasonId ?? null,
        },
        source_hash: normalized.sourceHash,
        availability_status: normalized.availabilityStatus,
        active: true,
        last_seen_at: new Date().toISOString(),
        source_updated_at: new Date().toISOString(),
      };
      const { data: event, error: eventError } = await service.from("endurance_iracing_events")
        .upsert(eventPayload, { onConflict: "source_key" }).select("id").single();
      if (eventError || !event) throw eventError ?? new Error("Event-upsert gaf geen id");
      if (!existing) counts.events_inserted += 1;
      else if (existing.source_hash !== normalized.sourceHash) counts.events_updated += 1;

      for (const slot of normalized.slots) {
        const { data: previous, error: previousError } = await service.from("endurance_iracing_event_slots")
          .select("id,session_start_at,estimated_race_start_at").eq("catalog_event_id", event.id)
          .eq("source_slot_key", slot.sourceSlotKey).maybeSingle();
        if (previousError) throw previousError;
        const slotPayload = {
          catalog_event_id: event.id,
          source_slot_key: slot.sourceSlotKey,
          session_start_at: slot.sessionStartAt,
          practice_start_at: slot.practiceStartAt,
          practice_duration_minutes: slot.practiceDurationMinutes,
          qualifying_start_at: slot.qualifyingStartAt,
          qualifying_duration_minutes: slot.qualifyingDurationMinutes,
          transition_duration_minutes: slot.transitionDurationMinutes,
          estimated_race_start_at: slot.estimatedRaceStartAt,
          race_duration_minutes: slot.raceDurationMinutes,
          race_lap_limit: slot.raceLapLimit,
          session_duration_minutes: slot.sessionDurationMinutes,
          session_timing_status: slot.sessionTimingStatus,
          label: slot.label,
          source: slot.source,
          active: true,
          missing_successful_syncs: 0,
          last_seen_at: new Date().toISOString(),
        };
        const { error: slotError } = await service.from("endurance_iracing_event_slots")
          .upsert(slotPayload, { onConflict: "catalog_event_id,source_slot_key" });
        if (slotError) throw slotError;
        if (!previous) counts.slots_inserted += 1;
        else if (Date.parse(previous.session_start_at) !== Date.parse(slot.sessionStartAt)
          || (previous.estimated_race_start_at ? Date.parse(previous.estimated_race_start_at) : null)
            !== (slot.estimatedRaceStartAt ? Date.parse(slot.estimatedRaceStartAt) : null)) counts.slots_updated += 1;
      }
      if (normalized.slots.length > 0) {
        const { data: stored, error: verifyError } = await service.from("endurance_iracing_event_slots")
          .select("source_slot_key,session_start_at").eq("catalog_event_id", event.id).eq("active", true);
        if (verifyError) throw verifyError;
        const persisted = new Map((stored ?? []).map((slot) => [slot.source_slot_key, Date.parse(slot.session_start_at)]));
        const missing = normalized.slots.filter((slot) => persisted.get(slot.sourceSlotKey) !== Date.parse(slot.sessionStartAt));
        if (missing.length) throw new Error(`${missing.length} officiële tijdsloten ontbreken of wijken af in de catalogus`);
      }
      if (entry && calendarHtml && normalized.availabilityStatus === "exact_slots" && normalized.slots.length > 0) {
        const currentKeys = normalized.slots.map((slot) => slot.sourceSlotKey);
        const { data: candidates, error: candidatesError } = await service.from("endurance_iracing_event_slots")
          .select("id,source_slot_key,missing_successful_syncs").eq("catalog_event_id", event.id).eq("active", true);
        if (candidatesError) throw candidatesError;
        for (const candidate of candidates ?? []) {
          if (currentKeys.includes(candidate.source_slot_key)) continue;
          const { data: linked, error: linkedError } = await service.from("endurance_events")
            .select("id").eq("iracing_catalog_slot_id", candidate.id).limit(1);
          if (linkedError) throw linkedError;
          if ((linked ?? []).length) continue;
          const misses = Number(candidate.missing_successful_syncs ?? 0) + 1;
          const { error: staleError } = await service.from("endurance_iracing_event_slots")
            .update({ missing_successful_syncs: misses, active: misses < 2 }).eq("id", candidate.id);
          if (staleError) throw staleError;
        }
      }
      // Deze teller wordt pas na een volledig geslaagde event+slotronde aangepast.
      // Partial failures verwijderen of deactiveren dus nooit oude goede slots.
    };

    // Gewone endurance-series: elke season_schedule-row is één individuele race.
    // Een serie met `combined: true` (bv. Nürburgring EC, alle races op één
    // circuit) wordt juist één event met per-week child-slots.
    // Officiële klassen+auto's: één keer per serie de season car_class_ids
    // laden en via /data/carclass/get + /data/car/get naar namen resolven.
    let roster: Map<number, Awaited<ReturnType<typeof resolveSeriesRoster>>> | null = null;
    // Voor het jaartalsignaal verderop: welk seizoen meldt iRacing bij elke
    // serie-koppeling? Dit wordt gevuld uit dezelfde seizoenslijst die de
    // tijdsloten levert, dus zonder aanname over de vorm van de sleutel.
    let seriesSeasonYears: Array<{
      sourceKey: string;
      mappedSeasonId: number;
      followsSeason: boolean;
    }> = [];
    // Als de seizoenslijst niet opgehaald kan worden, valt de import terug op de
    // vaste seizoenen. Dat is precies de veroudering waarvoor het signaal bestaat,
    // dus dat mag niet stil blijven.
    let seasonsUnavailable = false;
    const seriesEntries = mapping.filter((entry) => entry.kind === "series");
    if (seriesEntries.length) {
      try {
        const client = await dataClient();
        const seasonsRaw = await client.fetchData("/data/series/seasons") as unknown;
        const seasonsArr = Array.isArray(seasonsRaw) ? seasonsRaw : seasonsRaw ? Object.values(seasonsRaw) : [];
        publishedSeasons = seasonsArr as PublishedSeason[];
        if (publishedSeasons.length === 0) throw new Error("lege officiële seizoenslijst");
        seriesSeasonYears = seriesEntries.map((entry) => {
          const effective = seasonIdFor(entry, publishedSeasons);
          return {
            sourceKey: entry.seed.sourceKey,
            mappedSeasonId: entry.seasonId,
            followsSeason: publishedSeasons?.some((season) => Number(season?.season_id) === effective
              && Number(season?.series_id) === Number(entry.seriesId) && season.official !== false) ?? false,
          };
        });
        const seasonBySeasonId = new Map(seasonsArr
          .filter((s): s is { season_id: number } => Boolean(s && typeof s === "object" && (s as { season_id?: unknown }).season_id))
          .map((s) => [Number((s as { season_id: number }).season_id), s as { season_id: number; car_class_ids?: number[] }]));
        const carClassData = await client.fetchData("/data/carclass/get").catch(() => null);
        const carData = await client.fetchData("/data/car/get").catch(() => null);
        roster = new Map();
        for (const entry of seriesEntries) {
          const effectiveSeasonId = seasonIdFor(entry, publishedSeasons);
          const season = seasonBySeasonId.get(effectiveSeasonId);
          if (!season) continue;
          const resolved = resolveSeriesRoster(
            season.car_class_ids,
            (carClassData ?? null) as Record<string | number, unknown> | unknown[] | null | undefined,
            (carData ?? null) as Record<string | number, unknown> | unknown[] | null | undefined,
          );
          roster.set(effectiveSeasonId, resolved);
        }
      } catch (error) {
        seasonsUnavailable = true;
        errors.push(`series_roster: ${cleanError(error)}`);
      }
    }
    for (const seriesEntry of seriesEntries) {
      // Do not re-publish an older fallback as if it were the current season.
      if (!seriesSeasonYears.find((row) => row.sourceKey === seriesEntry.seed.sourceKey)?.followsSeason) continue;
      try {
        const effectiveSeasonId = seasonIdFor(seriesEntry, publishedSeasons);
        const rosterForSeries = roster?.get(effectiveSeasonId);
        const year = yearForSeason(effectiveSeasonId, publishedSeasons) ?? seriesEntry.seed.year;
        const bucket = seriesBucketForSeason(seriesEntry.seed.sourceKey, year, effectiveSeasonId);
        const seriesSeed: SeriesSeed = {
          ...seriesEntry.seed,
          seasonId: effectiveSeasonId,
          year,
          // Date bounds belong to the former season; derive dates from the new API schedule.
          ...(effectiveSeasonId === seriesEntry.seasonId ? {} : { dateStart: null, dateEnd: null }),
          seriesId: seriesEntry.seriesId ?? null,
          seriesName: seriesEntry.seed.name,
          combined: seriesEntry.combined === true,
          classIds: rosterForSeries?.classIds ?? seriesEntry.seed.classIds ?? [],
          cars: rosterForSeries?.cars ?? seriesEntry.seed.cars ?? [],
        };
        const schedule = await (await dataClient()).fetchData(`/data/series/season_schedule?season_id=${effectiveSeasonId}`);
        // Een leeg schema betekent: seizoen afgelopen of nog niet gepubliceerd. Dat
        // mag een bestaande, gepubliceerde serie nooit downgraden naar `tbd` — dan
        // verdwijnt een race die dit weekend verreden wordt uit de kalender terwijl
        // de tijdsloten er nog staan. Overslaan en de run als `partial` melden.
        if (!hasSeriesScheduleRows(schedule)) {
          errors.push(`${seriesEntry.seed.sourceKey}: iRacing leverde geen bruikbaar seizoensschema; bestaande slots en status behouden`);
          continue;
        }
        // Het effectieve seizoen gaat mee de upsert in, zodat iracing_season_id en
        // de bronpayload het seizoen noemen waaruit de rij echt is opgebouwd.
        const catalogEntry: SeasonMapEntry = { ...seriesEntry, seasonId: effectiveSeasonId };
        const persistSeriesRace = async (race: Awaited<ReturnType<typeof normalizeSpecialEvent>>) => {
          // Retain historical IDs when this very season was already imported under a legacy key.
          const { data: legacy, error } = await service.from("endurance_iracing_events")
            .select("iracing_season_id").eq("source_key", race.sourceKey).maybeSingle();
          if (error) throw error;
          const key = Number(legacy?.iracing_season_id) === effectiveSeasonId
            ? race.sourceKey : bucket + race.sourceKey.slice(seriesSeed.sourceKey.length);
          await upsertEventAndSlots({ ...race, sourceKey: key }, catalogEntry);
        };
        if (seriesSeed.combined) {
          const combined = await discoverCombinedSeriesEvent(seriesSeed, schedule as never);
          if (combined) await persistSeriesRace(combined);
          else errors.push(`${seriesEntry.seed.sourceKey}: geen bevestigde weekslots ontvangen; bestaande data behouden`);
        } else {
          const races = await discoverSeriesRaces(seriesSeed, schedule as never);
          for (const race of races) {
            await persistSeriesRace(race);
          }
        }
      } catch (error) {
        errors.push(`${seriesEntry.seed.sourceKey}: ${cleanError(error)}`);
      }
    }

    // Losse special events: gemapte events, al bestaande goedgekeurde catalogusrijen
    // of events van de expliciete endurance-lijst (allowlist.ts). Al het andere
    // wordt niet geïmporteerd — nooit gokken op basis van de kalender alleen.
    for (const discoveredSeed of discoveredSeeds) {
      try {
        let entry = mappingBySourceKey.get(discoveredSeed.sourceKey);
        const known = knownByKey.get(discoveredSeed.sourceKey);
        // Dit is de kern van de reparatie. De eventsleutel bevat het jaartal, dus
        // zonder deze uitzondering is élk nieuw seizoen "onbekend" en wordt het
        // overgeslagen: de kalender liep daardoor stil leeg. Een event dat nog niet
        // in de catalogus staat en niet in de seizoenslijst staat, komt er nu in
        // als het op de expliciete endurance-lijst staat (allowlist.ts) — een
        // besluit van de eigenaar, geen afleiding.
        const approved = findApprovedSpecialEvent(discoveredSeed);
        if (!shouldImportSpecialEvent({ mapped: Boolean(entry), known: Boolean(known), approved: Boolean(approved) })) continue;
        if (!entry) {
          if (!publishedSeasons) {
            const raw = await (await dataClient()).fetchData("/data/series/seasons");
            publishedSeasons = (Array.isArray(raw) ? raw : Object.values(raw ?? {})) as PublishedSeason[];
          }
          const season = findPublishedSpecialSeason(discoveredSeed, publishedSeasons);
          if (season) {
            // `known` mag hier ontbreken: een goedgekeurd event uit de allowlist
            // dat voor het eerst langskomt heeft nog geen catalogusrij.
            entry = { kind: "special", seasonId: season.season_id, seriesId: season.series_id,
              seed: discoveredSeed, localClassIds: known?.local_class_ids ?? [],
              localCarMap: Object.fromEntries((known?.cars ?? []).filter((car: { localCarId?: string }) => car.localCarId)
                .map((car: { sourceKey: string; localCarId: string }) => [car.sourceKey, car.localCarId])),
            };
          } else if (!known) {
            // Nieuw goedgekeurd endurance-event waarvan iRacing de tijdsloten nog
            // niet heeft gepubliceerd. Alleen de kalendergegevens vastleggen (naam,
            // datums, klassen, poster): geen slots en geen verzonnen tijden. Zodra
            // het seizoen verschijnt vult de bestaande seizoensopzoeking de exacte
            // tijden aan op dezelfde rij, want de eventsleutel blijft gelijk.
            // Dit gebruikt exact dezelfde, al bewezen functies als de andere events.
            await upsertEventAndSlots(await normalizeSpecialEvent(discoveredSeed, null), undefined);
            continue;
          } else {
            // Refresh verified calendar fields only. Preserve existing API data,
            // car mappings and slots; no fabricated times or cleared links.
            const now = new Date().toISOString();
            const { error } = await service.from("endurance_iracing_events").update({
              name: discoveredSeed.name, event_start_date: discoveredSeed.dateStart,
              event_end_date: discoveredSeed.dateEnd, poster_url: discoveredSeed.posterUrl,
              ...(discoveredSeed.circuit ? { circuit: discoveredSeed.circuit } : {}),
              last_seen_at: now, source_updated_at: now,
            }).eq("id", known.id);
            if (error) throw error;
            counts.events_seen += 1;
            if (known.availability_status === "exact_slots") errors.push(`${discoveredSeed.sourceKey}: gepubliceerde season ontbreekt; oude slots behouden`);
            continue;
          }
        }
        // Serie-buckets worden door de series-loop geïmporteerd (per-week events
        // voor niet-combined, één combined-event voor combined). Hier zou de bucket
        // anders als losse actieve kaart verschijnen naast zijn eigen week-rijen.
        if (entry.kind === "series") continue;
        // Officiële paginadata wint; handmatige seedvelden vullen uitsluitend
        // ontbrekende track/API-metadata aan voor expliciet gemapte events.
        const officialSeed = {
          ...discoveredSeed,
          sourceKey: entry.seed.sourceKey,
          circuit: discoveredSeed.circuit ?? entry.seed.circuit ?? null,
          configuration: discoveredSeed.configuration ?? entry.seed.configuration ?? null,
          trackId: discoveredSeed.trackId ?? entry.seed.trackId ?? null,
          officialUrl: entry.seed.officialUrl ?? discoveredSeed.officialUrl ?? null,
        };
        const schedule = await (await dataClient()).fetchData(`/data/series/season_schedule?season_id=${entry.seasonId}`);
        const normalized = await normalizeSpecialEvent(officialSeed, schedule as never);
        await upsertEventAndSlots(normalized, entry);
      } catch (error) {
        errors.push(`${discoveredSeed.sourceKey}: ${cleanError(error)}`);
      }
    }
    const notFollowed = seriesSeasonYears.filter((entry) => !entry.followsSeason);
    if (seasonsUnavailable) {
      errors.push("season_mapping: officiële seizoenslijst onbeschikbaar; bestaande kalender behouden");
    } else if (notFollowed.length > 0) {
      errors.unshift(`season_mapping: ${notFollowed.length} van ${seriesEntries.length} series zonder gepubliceerd seizoen: `
        + notFollowed.map(({ sourceKey }) => sourceKey).join(", "));
    }
    const now = new Date();
    const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Amsterdam" }).format(now);
    // Query again after import: the initial snapshot neither includes inserts nor verifies visibility.
    const { data: upcomingRows, error: upcomingError } = await service.from("endurance_iracing_events")
      .select("source_key,availability_status,endurance_iracing_event_slots(id)")
      .eq("active", true).neq("availability_status", "tbd").gte("event_end_date", today)
      .eq("endurance_iracing_event_slots.active", true).gte("endurance_iracing_event_slots.session_start_at", now.toISOString());
    if (upcomingError) throw upcomingError;
    const upcoming = (upcomingRows ?? []).filter((row) => row.availability_status === "date_only" || row.endurance_iracing_event_slots.length > 0);
    const upcomingEvents = upcoming.length;
    for (const row of upcoming.filter((row) => row.availability_status === "date_only")) {
      warnings.push(`${row.source_key}: officiële datum bekend, exacte starttijden ontbreken`);
    }
    const upcomingImportable = countAdmittedUpcomingEvents(discoveredSeeds, today,
      new Set(mappingBySourceKey.keys()), new Set(knownByKey.keys()));
    const visibleKeys = new Set(upcoming.map((row) => row.source_key));
    for (const seed of discoveredSeeds) {
      if (!countAdmittedUpcomingEvents([seed], today, new Set(mappingBySourceKey.keys()), new Set(knownByKey.keys()))) continue;
      if (mappingBySourceKey.get(seed.sourceKey)?.kind === "series") continue;
      if (!visibleKeys.has(seed.sourceKey)) errors.push(`${seed.sourceKey}: officieel aankomend event ontbreekt in de zichtbare catalogus`);
    }
    if (upcomingEvents === 0 && upcomingImportable === 0) warnings.push("geen bevestigd aankomend event in de 3SM-selectie");

    const status = errors.length === 0 ? "success" : counts.events_seen > 0 ? "partial" : "failed";
    const finishedAt = new Date().toISOString();
    await service.from("endurance_iracing_sync_runs").update({
      status,
      finished_at: finishedAt,
      ...counts,
      error_summary: errors.length ? errors.join(" | ").slice(0, 1000) : null,
      source_modified_at: calendarModifiedAt,
    }).eq("id", run.id);
    return json({ status, ...counts, upcoming_events: upcomingEvents, warnings, errors: errors.slice(0, 20), finished_at: finishedAt }, status === "success" ? 200 : 502);
  } catch (error) {
    const finishedAt = new Date().toISOString();
    await service.from("endurance_iracing_sync_runs").update({
      status: "failed", finished_at: finishedAt, ...counts, error_summary: cleanError(error),
    }).eq("id", run.id);
    return json({ status: "failed", ...counts, finished_at: finishedAt }, 502);
  }
});
