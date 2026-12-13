import { type PublishedSeason, seriesBucketForSeason } from "./discovery.ts";
import { resolveSeriesRoster, discoverCombinedSeriesEvent, discoverSeriesRaces, type SeriesSeed } from "./normalize.ts";

export type Edition = PublishedSeason & { driver_changes?: boolean; car_class_ids?: number[] };
export function quarters(now: Date) {
  const index = now.getUTCFullYear()*4 + Math.floor(now.getUTCMonth()/3);
  return [index-1,index,index+1].map(n => ({year:Math.floor(n/4), quarter:n%4+1}));
}
export function editions(active: Edition[], lists: Edition[][]) {
  const found = new Map<number, Edition>();
  for (const e of [...lists.flat(), ...active]) {
    if (![e.season_id,e.series_id,e.season_year].every(x => Number.isSafeInteger(x) && Number(x)>0)) continue;
    const old = found.get(e.season_id);
    if (old && (old.series_id !== e.series_id || old.season_year !== e.season_year ||
      (old.driver_changes != null && e.driver_changes != null && old.driver_changes !== e.driver_changes))) {
      throw new Error(`Tegenstrijdige editie ${e.season_id}`);
    }
    found.set(e.season_id,{...old,...e});
  }
  return Array.from(found.values());
}
export function teamEditions(all: Edition[], series: number) {
  return all.filter(e => e.series_id === series && e.official === true && e.driver_changes === true);
}
type Week = { season_id?: number; series_id?: number; race_week_num?: number; track?: {track_name?:string}; start_date?: string;
  race_time_descriptors?: {session_times?:string[];first_session_time?:string;repeating?:boolean}[] };
export async function planSeason(seed: SeriesSeed, raw: unknown) {
  const envelope = raw as {season_id?:number;success?:boolean;schedules?:Week[]};
  const weeks: Week[] | undefined = Array.isArray(raw) ? raw : envelope?.schedules;
  if (!weeks?.length || envelope.success === false || (envelope.season_id && envelope.season_id !== seed.seasonId)) throw new Error("Leeg of verkeerd seizoen");
  const bucket = seriesBucketForSeason(seed.sourceKey,seed.year,seed.seasonId);
  const scoped = {...seed, sourceKey:bucket, dateStart:null, dateEnd:null};
  const seen = new Set<number>();
  for (const w of weeks) {
    if (!w?.track?.track_name || w.season_id !== seed.seasonId || w.series_id !== seed.seriesId ||
      !Number.isInteger(w.race_week_num) || seen.has(w.race_week_num!) || !Number.isFinite(Date.parse(w.start_date ?? ""))) throw new Error("Ongeldige of dubbele ronde");
    seen.add(w.race_week_num!);
    for (const d of w.race_time_descriptors ?? []) {
      if ((d.repeating && !d.session_times?.length) || [...(d.session_times ?? []),...(d.first_session_time ? [d.first_session_time] : [])].some(t => !Number.isFinite(Date.parse(t)))) throw new Error("Onvolledig tijdschema");
    }
  }
  const races = await discoverSeriesRaces(scoped,raw as never);
  if (races.length !== weeks.length || races.some(r => !r.slots.length)) throw new Error("Geen volledige starttijden; bestaande reeks behouden");
  if (!seed.combined) return races;
  const combined = await discoverCombinedSeriesEvent(scoped,raw as never);
  if (!combined) throw new Error("Lege gecombineerde serie");
  return [combined];
}

export function batchRows(races: Awaited<ReturnType<typeof planSeason>>, seed:SeriesSeed, classes:string[], carMap:Record<string,string>) {
  return races.map(r => {
    const cars = r.cars.map(c=>({...c,localCarId:carMap[c.sourceKey] ?? null}));
    return {
      source_key:r.sourceKey, iracing_series_id:seed.seriesId, iracing_season_id:seed.seasonId,
      name:r.name, year:r.year, circuit:r.circuit, configuration:r.configuration, track_id:r.trackId,
      event_start_date:r.dateStart, event_end_date:r.dateEnd, duration_minutes:r.durationMinutes,
      class_ids:r.classIds, local_class_ids:classes, local_car_ids:[...new Set(cars.flatMap(c=>c.localCarId?[c.localCarId]:[]))],
      cars, team_event:true, official_url:r.officialUrl, poster_url:r.posterUrl,
      source_payload:{provenance:"iRacing Data API season_schedule",season_id:seed.seasonId},
      source_hash:r.sourceHash, availability_status:"exact_slots", active:true,
      slots:r.slots.map(s=>({source_slot_key:s.sourceSlotKey,session_start_at:s.sessionStartAt,
        practice_start_at:s.practiceStartAt,practice_duration_minutes:s.practiceDurationMinutes,
        qualifying_start_at:s.qualifyingStartAt,qualifying_duration_minutes:s.qualifyingDurationMinutes,
        transition_duration_minutes:s.transitionDurationMinutes,estimated_race_start_at:s.estimatedRaceStartAt,
        race_duration_minutes:s.raceDurationMinutes,race_lap_limit:s.raceLapLimit,
        session_duration_minutes:s.sessionDurationMinutes,session_timing_status:s.sessionTimingStatus,
        label:s.label,source:s.source,active:true})),
    };
  });
}
// Only accept complete, season-specific class membership. Restrictions are not entries.
export function checkedRoster(ids:number[]|undefined, classes:unknown, cars:unknown,
    mapping:Record<string,string>, local:string[]) {
  const empty = {cars:[],classIds:[]};
  if (!ids?.length || !local?.length || !Array.isArray(classes) || !Array.isArray(cars)
      || !ids.every(id=>Number.isSafeInteger(id) && id>0) || new Set(ids).size!==ids.length) return empty;
  const members:number[]=[];
  for(const id of ids){
    const group=classes.filter(c=>c?.car_class_id===id);
    if(group.length!==1 || !Array.isArray(group[0].cars_in_class) || !group[0].cars_in_class.length) return empty;
    for(const entry of group[0].cars_in_class){
      if(!Number.isSafeInteger(entry?.car_id) || cars.filter(c=>c?.car_id===entry.car_id && c.car_name?.trim()).length!==1) return empty;
      members.push(entry.car_id);
    }
  }
  const result=resolveSeriesRoster(ids,classes,cars);
  const mapped=result.cars.map(c=>mapping[c.sourceKey]);
  return result.classIds.length===ids.length && mapped.length===members.length && mapped.every(Boolean)
    && new Set(mapped).size===members.length ? result : empty;
}
export function supportedMap(series:number, configured:Record<string,string>){
  const map={...configured};
  if([237,331,419].includes(series)) map['lamborghini-temerario-gt3'] ??= 'lamborghini-temerario-gt3';
  if([331,419].includes(series)) map['aston-martin-valkyrie-amr-lmh'] ??= 'aston-martin-valkyrie-amr-lmh';
  return map;
}
