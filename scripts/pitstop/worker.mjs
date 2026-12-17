const PAGE=/*EMBED*/"";
export const START=Date.parse('2026-12-18T05:00:00Z'); // 06:00 CET
const DAY_END=Date.parse('2026-12-18T23:00:00Z');
const SITE='https://3stripemotorsport.cc';
const API='https://api.3stripemotorsport.cc';
export function advance(s,t,ok,offline=!ok){
  if(t<=s.t)return s;
  if(s.done)return {...s,t,healthy:Number(ok)};
  if(t<START)return {...s,t,healthy:Number(ok)};
  const down=Number(s.down || (offline && s.t>=START && s.checks==='000' && t-s.t<=90000));
  // Never unlock just because the equipment is still on when maintenance starts.
  const since=ok && (down || t>=DAY_END) ? (s.since && t-s.t<=90000?s.since:t):0;
  return {t,healthy:Number(ok),down,since,done:Number(Boolean(since && t-since>=300000))};
}
async function probe(url,check,headers={}){
  try{
    const r=await fetch(url.includes('?')?url:url+'?pit_health='+Date.now(),{headers,redirect:'manual',cache:'no-store',signal:AbortSignal.timeout(8000)});
    if(r.status!==200 || r.headers.get('cf-cache-status')==='HIT')return false;
    return check(await r.text());
  }catch{return false;}
}
export async function health(env){
  const tests=await Promise.all([
    probe(SITE+'/',s=>s.includes('<title>3 Stripe Motorsport') && s.includes('/assets/index-')),
    probe(API+'/functions/v1/simhub-version',s=>{const x=JSON.parse(s);return !!x.version && /^[a-f0-9]{64}$/i.test(x.sha256);}),
    probe(API+'/rest/v1/races?select=id&limit=1',s=>Array.isArray(JSON.parse(s)),{apikey:env.ANON})
  ]);
  return tests.map(Number).join('');
}
async function state(env){return env.DB.prepare('SELECT * FROM pit WHERE id=1').first();}
export function fallback(req,planned,now){
  const html=['GET','HEAD'].includes(req.method) && (req.headers.get('accept')?.includes('text/html') || new URL(req.url).pathname==='/');
  let body=html?PAGE:'Service unavailable';
  if(html && !planned)body=body.replace('Scheduled maintenance','Service interruption').replace('Gepland onderhoud','Tijdelijke storing').replace('We werken aan onze servers. ','').replace('We’re working on our servers. ','');
  if(html && (!planned || now>=DAY_END))body=body.replace('We verwachten vanavond weer online te zijn.','Deze pagina vernieuwt automatisch zodra we terug zijn.').replace('We expect to be back this evening.','This page will refresh when we’re back.').replace('Friday · 18 December 2026','3 Stripe Motorsport').replace('Vrijdag · 18 december 2026','3 Stripe Motorsport');
  return new Response(req.method==='HEAD'?null:body,{status:503,headers:{'Content-Type':html?'text/html; charset=utf-8':'text/plain; charset=utf-8','Cache-Control':'no-store','Retry-After':'60','X-Content-Type-Options':'nosniff','X-3SM-Mode':planned?'maintenance':'outage'}});
}
export default {
  async scheduled(event,env){
    const checks=await health(env), t=Date.now(), prev=await state(env), s=advance(prev,t,checks==='111',checks==='000');
    await env.DB.prepare('UPDATE pit SET t=?, healthy=?, down=?, since=?, done=?, checks=? WHERE id=1 AND t=?').bind(s.t,s.healthy,s.down,s.since,s.done,checks,prev.t).run();
  },
  async fetch(req,env){
    const now=Date.now();
    if(now>=START){
      let planned=now<DAY_END;
      try{planned=!(await state(env)).done;}catch{}
      if(planned)return fallback(req,true,now);
    }
    let r;
    try{r=await fetch(req);}catch{return fallback(req,false,now);}
    if([502,503,504,520,521,522,523,524,525,526,530].includes(r.status))return fallback(req,false,now);
    return r;
  }
};
