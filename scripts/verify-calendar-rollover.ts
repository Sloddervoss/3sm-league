// Read-only live API replay. No database or publication credentials required.
import { createIRacingClient } from '../supabase/functions/_shared/iracingClient.ts';
import { teamEditions, editions, quarters, planSeason, batchRows, type Edition } from '../supabase/functions/iracing-special-events-sync/rollover.ts';
declare const Deno: { env:{get(key:string):string|undefined}; args:string[];readTextFileSync(path:string):string;writeTextFileSync(path:string,text:string):void };
const client = await createIRacingClient();
const mapping = JSON.parse(Deno.env.get('ENDURANCE_IRACING_SEASON_MAP_JSON')!);
const snapshot = JSON.parse(Deno.readTextFileSync('src/features/endurance/calendar/preliminary2027S1.json')).rows;
const lists: Edition[][]=[];
for(const {year,quarter} of [...quarters(new Date('2026-01-03')), ...quarters(new Date('2026-12-13'))]) {
  const data = await client.fetchData<{seasons:Edition[]}>(`/data/season/list?season_year=${year}&season_quarter=${quarter}`);
  lists.push(data.seasons);
}
const all=editions(await client.fetchData<Edition[]>('/data/series/seasons'),lists);
const checked=new Set<string>(); let starts=0;
for(const entry of mapping.filter((e:{kind:string})=>e.kind==='series')){
 for(const e of teamEditions(all,entry.seriesId)){
  if(e.season_year!==2027 && entry.seriesId!==584 && ![275,451].includes(entry.seriesId)) continue;
  const sc=await client.fetchData(`/data/series/season_schedule?season_id=${e.season_id}`);
  const seed={...entry.seed,seasonId:e.season_id,seriesId:e.series_id,year:e.season_year,seriesName:entry.seed.name,combined:entry.combined};
  const races=await planSeason(seed,sc);
  console.log(e.series_id,e.season_year,e.season_quarter,e.season_id,races.length,races.flatMap(r=>r.slots).length);
  if(e.season_year!==2027 || e.season_quarter!==1) continue;
  for(const r of races){
    const p=snapshot.find((p:{slug:string;start:string;end:string})=>p.slug===r.sourceKey.split(':')[2] && p.start<=r.dateStart! && p.end>=r.dateStart!);
    if(!p||!(p.track===r.circuit||p.track.startsWith(r.circuit+' - '))||JSON.stringify(p.starts.map(Date.parse).sort())!==JSON.stringify(r.slots.map(s=>Date.parse(s.sessionStartAt)).sort())||r.slots.some(s=>!s.sessionDurationMinutes))throw Error(r.sourceKey);
    checked.add(p.slug+p.start);starts+=r.slots.length;
  }
  if(Deno.args[0])Deno.writeTextFileSync(`${Deno.args[0]}/${e.season_id}.json`,JSON.stringify(batchRows(races,seed,entry.localClassIds,entry.localCarMap)));
 }
}
if(checked.size!==snapshot.length||starts!==114)throw Error('Coverage mismatch');
console.log('PASS',checked.size,starts);