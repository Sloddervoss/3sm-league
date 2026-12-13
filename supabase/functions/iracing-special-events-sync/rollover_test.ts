import { checkedRoster, supportedMap, quarters, teamEditions, editions, planSeason } from "./rollover.ts";
declare const Deno: {test(name:string,fn:()=>void|Promise<void>):void};
const check=(x:boolean)=>{if(!x)throw Error("assertion");};
Deno.test("December, nieuwjaar, week 13/14 en kwartaalwisseling",()=>{
 for(const iso of ["2025-12-19","2026-12-18","2026-12-31","2027-01-01","2027-01-04","2027-03-30","2027-04-01"]) {
  const date = new Date(iso);const y=date.getUTCFullYear();const q=quarters(date);
  check(q.length===3 && q.some(x=>x.year===(date.getUTCMonth()===11?y+1:y)&&x.quarter===1));
 }
});
Deno.test("both editions retained, solo/unknown/unofficial rejected",()=>{
 const s={season_year:2027,series_id:584,season_id:6635,season_name:"Test",official:true,driver_changes:true};
 const prior={...s,season_year:2026,season_id:6450};
 const all=editions([prior],[[prior,s,{...s,season_id:5,official:false},{...s,season_id:6,driver_changes:false},{...s,season_id:7,driver_changes:undefined}]]);
 check(teamEditions(all,584).length===2 && !teamEditions(all,572).length);
});
Deno.test("UTC instants on both sides of Amsterdam DST; malformed snapshots rejected", async()=>{
 const seed={name:"Test",seriesName:"Test",seasonId:4,seriesId:5,year:2027,sourceKey:"iracing:2026:test"};
 const times=["2027-10-31T00:30:00Z","2027-10-31T01:30:00Z"];
 const w={track:{track_name:"Spa"},race_week_num:13,series_id:5,season_id:4,start_date:"2027-10-31",race_time_descriptors:[{session_times:times}]};
 const [r]=await planSeason(seed,[w]);check(r.sourceKey.startsWith("iracing:2027:test:season4:") && r.slots.length===2);
 for(const bad of [[],[w,w],[{...w,season_id:3}],[{...w,race_time_descriptors:[]}],[{...w,race_time_descriptors:[{repeating:true}]}]]){
  let failed=false;try{await planSeason(seed,bad);}catch{failed=true;} check(failed);
 }
});
Deno.test('quarter coverage through 2036 including leap years',()=>{
 for(let year=2026;year<=2036;year++)for(let month=0;month<12;month++){
  const list=quarters(new Date(Date.UTC(year,month+1,0)));
  const n=year*4+Math.floor(month/3);
  check(list.length===3 && list.every((q,i)=>q.year*4+q.quarter-1===n+i-1));
 }
});
Deno.test('an unknown car, absent season, partial records or wrong series cannot enable a roster',()=>{
 const groups=[{car_class_id:7,name:'GT3',cars_in_class:[{car_id:220}]}];
 const cars=[{car_id:220,car_name:'Lamborghini Temerario GT3'}];
 const map=supportedMap(237,{});
 check(checkedRoster([7],groups,cars,map,['GT3']).cars.length===1);
 for (const result of [checkedRoster(undefined,groups,cars,map,['GT3']), checkedRoster([7,9],groups,cars,map,['GT3']),checkedRoster([7],groups,[],map,['GT3']),checkedRoster([7],groups,cars,supportedMap(584,{}),['PROD']),checkedRoster([7],null,null,map,['GT3'])]) check(!result.cars.length);
});
