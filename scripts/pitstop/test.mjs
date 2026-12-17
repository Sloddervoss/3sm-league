import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
const source=execFileSync('node',['bundle.mjs'],{cwd:new URL('.',import.meta.url)});
const {advance,START,health,default:w}=await import('data:text/javascript;base64,'+source.toString('base64'));
const req=new Request('https://3stripemotorsport.cc/admin',{headers:{Accept:'text/html'}});
test('probe isolates DB credentials and does not inject PostgREST filters',async t=>{
 let db=true;
 t.mock.method(globalThis,'fetch',async(url,opts)=>{
   if(url.includes('/rest/')){
     assert.equal(opts.headers.apikey,'anonymous');
     assert.equal(new URL(url).search,'?select=id&limit=1');
     return db?Response.json([]):new Response('fail',{status:503});
   }
   assert.equal(opts.headers.apikey,undefined);
   return url.includes('/functions/')?Response.json({version:'1',sha256:'a'.repeat(64)}):new Response('<title>3 Stripe Motorsport</title> /assets/index-');
 });
 assert.equal(await health({ANON:'anonymous'}),'111');db=false;
 assert.equal(await health({ANON:'anonymous'}),'110');
});
test('no scheduled outage: require healthy samples from midnight',()=>{
 let s={t:0,done:0,down:0,since:0};const end=Date.parse('2026-12-18T23:00:00Z');
 for(let i=-1;i<=5;i++){s=advance(s,end+i*60000,true);assert.equal(s.done,Number(i===5));}
});
test('maintenance HEAD is bodyless and a rejected POST is not replayed',async t=>{
 t.mock.method(Date,'now',()=>START);
 const upstream=t.mock.method(globalThis,'fetch',async()=>new Response('unexpected'));
 for(const method of ['HEAD','POST']){
   const r=await w.fetch(new Request(req,{method}),{});
   assert.equal(r.status,503);assert.equal(await r.text(),method==='HEAD'?'':'Service unavailable');
 }
 assert.equal(upstream.mock.callCount(),0);
});
test('hold through powered morning and one glitch; only release after continuous recovery',()=>{
 let s={t:0,done:0,down:0,since:0};let t=START;
 function tick(checks){s={...advance(s,t,checks==='111',checks==='000'),checks};t+=60000;return s.done;}
 assert.equal(new Date(START).toISOString(),'2026-12-18T05:00:00.000Z');
 tick('000');for(let i=0;i<60;i++)assert.equal(tick('111'),0);
 tick('000');tick('000');assert.equal(s.down,1);
 for(let i=0;i<5;i++)assert.equal(tick('111'),0);
 tick('110');tick('111');t+=180000;
 for(let i=0;i<5;i++)assert.equal(tick('111'),0);
 assert.equal(tick('111'),1);assert.equal(tick('000'),1);
});
test('real bundle: before, exact start, recovery, future outage',async t=>{
 let at=START-1,done=0,status=200;
 const env={DB:{prepare:()=>({first:async()=>({done})})}};
 t.mock.method(Date,'now',()=>at);t.mock.method(globalThis,'fetch',async()=>new Response('normal',{status}));
 assert.equal(await (await w.fetch(req,env)).text(),'normal');at++;
 const r=await w.fetch(req,env);assert.equal(r.status,503);assert.equal(r.headers.get('retry-after'),'60');assert.match(await r.text(),/Gepland onderhoud/);
 done=1;assert.equal((await w.fetch(req,env)).status,200);
 status=530;const text=await (await w.fetch(req,env)).text();assert.match(text,/Tijdelijke storing/);assert.doesNotMatch(text,/december|vanavond|Gepland onderhoud/);
 status=404;assert.equal((await w.fetch(req,env)).status,404);
});