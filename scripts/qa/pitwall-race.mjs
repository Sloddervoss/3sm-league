#!/usr/bin/env node
// Synthetic RPC transport, real Endurance page, polling, readers, advice and DOM.
// Local Vite only. No Supabase credentials, no writes, no external traffic.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { BASE, CHROME, ROUTES, eventRow, session, startVite, rpcFixture, handleRest, fulfillJson } from './pitwall-release.mjs';

const band = '[data-pitwall-decision-band]';
const panel = '[data-pitwall-slot="fuel"]';
const circuit = ROUTES.endurance;
const call = { wait: null, later: 'PIT_IN_LAPS', stay: 'STAY_OUT' };

function sample(mode, lap, phase) {
  const now = new Date().toISOString();
  const body = rpcFixture('get_pitwall_data', now);
  const v = body.v3_normalized;
  const service = phase === 'full' || phase === 'partial';
  const stop = phase === 'entry' || service;
  const second = lap > 10 || (lap === 10 && ['full', 'exit'].includes(phase));
  const third = lap > 20 || (lap === 20 && ['partial', 'exit'].includes(phase));
  const atLine = phase === 'last' || phase === 'flag';
  const fuel = third ? 10.5 - (lap - 20 + (atLine ? 0.99 : 0)) * 3 : second ? 34.5 - (lap - 10) * 3 : 34.5 - lap * 3;
  const ended = phase === 'finish';
  const restarted = lap >= 7;
  const driver = lap >= 6 ? 'Beta QA' : 'Alpha QA';
  v.identity.currentDriverName = driver;
  v.identity.currentDriverId = lap >= 6 ? '222' : '111';
  v.transportSessionId = body.telemetry.session_id = restarted ? 'restart' : 'initial';
  body.telemetry.sequence = (restarted ? lap - 7 : lap + 1) * 4 + ({ entry: 2, full: 3, partial: 3, exit: 4 }[phase] ?? 1);
  const remaining = Math.max(0, 22 - lap);
  v.session = { ...v.session, sessionState: ended ? 'cool_down' : phase === 'flag' ? 'checkered' : 'racing',
    sessionTimeSeconds: lap * 90, sessionTimeRemainingSeconds: mode === 'time' ? Math.max(0, remaining * 90 - 1) : null,
    sessionLapsRemaining: null };
  if (atLine && mode === 'time') { v.session.sessionTimeSeconds = 1979; v.session.sessionTimeRemainingSeconds = 0; }
  v.timing = {completedLaps:lap, currentLapElapsedSeconds:atLine ? 89 : 0, lastLapTimeSeconds:lap ? 90 : null, bestLapTimeSeconds:lap ? 90 : null};
  v.track = {lapDistancePct:atLine ? 0.99 : 0, onPitRoad:stop, trackSurface:service ? 'in_pit_stall' : stop ? 'approaching_pits' : 'on_track'};
  v.fuel = {fuelCapacityLitres:34.5, fuelLitres:fuel, fuelPct:fuel / 34.5, fuelPerLapLitres:lap ? 3 : null};
  if (phase === 'flag') body.telemetry.sequence += 1;
  if (lap === 2) body.tyre_estimate = { grade: 'A', sigma_laps: 1,
    estimate: { weakest: 'fl', per_corner: { fl: { value: 42, rate_per_lap: -1, laps_to_threshold: 2 } } } };
  v.tyres.sets.used = third ? 2 : 1;
  v.vehicle.speedKph = service ? 0 : stop ? 60 : 195;
  v.pitService = service ? {requiredRepairSeconds:42, optionalRepairSeconds:0} : null;
  for(const name of ['frontLeft','frontRight','rearLeft','rearRight']) v.vehicle[name].wearPercent = 100 - (third ? lap - 20 : lap);
  for(const car of v.opponents) {
    if(car.isPlayer) car.driverName = driver;
    car.lap = car.position === 1 && lap >= 16 ? Math.min(23,lap + 1) : lap;
    if (car.position === 1 && atLine) car.lap = 23;
    car.lapDistancePct = car.isPlayer ? v.track.lapDistancePct : 0.1;
  }
  Object.assign(body.strategy, {last_completed_laps:lap, current_fuel_litres:fuel, fuel_per_lap_litres:lap ? 3 : null,
    race_fuel_per_lap_litres:null, fuel_laps_remaining:null, fuel_to_finish_litres:null, session_laps_remaining:null,
    current_fuel_stint:third ? 3 : second ? 2 : 1, valid_fuel_sample_count:lap, current_stint_valid_sample_count:third ? lap - 20 : second ? lap - 10 : lap});
  body.fuel_samples = Array.from({length:body.strategy.current_stint_valid_sample_count}, (_, i) => ({lap:lap-i, used:3, lap_time:90, captured_at:now}));
  return body;
}

async function run(browser, mode) {
  const event = {...eventRow, planned_laps: mode === 'distance' ? 23 : null,
    planned_duration_minutes: mode === 'time' ? 33 : null};
  const ctx = await browser.newContext({viewport:{width:1440,height:900},locale:'nl-NL',serviceWorkers:'block'});
  await ctx.routeWebSocket(/.*/, ws => new URL(ws.url()).host === new URL(BASE).host ? ws.connectToServer() : ws.close());
  const page = await ctx.newPage();
  const errors = [], queue = [];
  let polls = 0;
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if(m.type() === 'error') errors.push(m.text()); });
  await page.addInitScript(s => { localStorage.setItem('sb-127-auth-token',s); localStorage.setItem('3sm-language','nl'); }, JSON.stringify(session));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin === BASE) return route.continue();
    if (url.origin !== 'http://127.0.0.1:54321') return route.abort();
    if (url.pathname.startsWith('/auth/v1/')) return fulfillJson(route,url.pathname.endsWith('/user') ? session.user : {});
    if (url.pathname === '/rest/v1/rpc/get_pitwall_data') {
      polls++; queue.push(route); return;
    }
    if (url.pathname === '/rest/v1/endurance_events') return fulfillJson(route,[event]);
    if (url.pathname.startsWith('/rest/v1/')) return handleRest(route);
    return route.abort();
  });
  const pending = async () => {
    for (let i=0;!queue.length && i<300;i++) await page.waitForTimeout(50);
    assert.equal(queue.length,1,`${mode}: telemetry poll`);
    return queue.shift();
  };
  try {
    await page.goto(new URL(circuit.path,BASE).href,{waitUntil:'domcontentloaded'});
    await circuit.beforeMarker(page);
    await page.locator(circuit.marker).first().waitFor({state:'visible'});
    await page.getByText('Pitwall laden…',{exact:true}).waitFor();
    assert.equal(await page.locator(band).count(),0);
    await page.evaluate(sel => {
      window.qaRoot=document.querySelector(sel); window.qaUpdates=0;
      new MutationObserver(()=>window.qaUpdates++).observe(window.qaRoot,{childList:true,subtree:true,characterData:true});
    },circuit.marker);
    let previous;
    const read = async (label,expected,body,status) => {
      const driver=body?.v3_normalized.identity.currentDriverName;
      const tank=body?.v3_normalized.fuel.fuelLitres.toFixed(1)+'L';
      await page.waitForFunction(({band,panel,expected,driver,tank,status})=>{
        const el=document.querySelector(band);
        return (expected === null ? !el : el?.dataset.pitwallCall===expected) && (status ? window.qaRoot.innerText.includes(status) :
          window.qaRoot.innerText.includes(driver) && document.querySelector(panel)?.innerText.split(/\s+/).some(t=>t.startsWith(tank)));
      },{band,panel,expected,driver,tank,status},{timeout:2700});
      const d=await page.evaluate(({band,panel,root})=>{
        const el=document.querySelector(band);
        const repair=window.qaRoot.querySelector('[data-pitwall-in-box]');
        return {same:document.querySelector(root)===window.qaRoot, text:el?.innerText ?? '', fuel:document.querySelector(panel)?.innerText,
          add:el?.querySelector('[data-pitwall-stop-add]')?.dataset.pitwallStopAdd ?? null,
          context:el?.querySelector('.pitwall-call-context')?.textContent ?? '',
          box:repair?.innerText ?? null, updates:window.qaUpdates, heap:performance.memory?.usedJSHeapSize};
      },{band,panel,root:circuit.marker});
      assert(d.same); assert([null,'unknown'].includes(d.add));
      assert.doesNotMatch(d.text,/WISSELEN BIJ STOP|WISSEL VÓÓR STOP|BANDEN OK/i);
      if (['entry','full','partial'].includes(label)) {
        assert.match(d.fuel,/Tankstand tijdens de stop/i);
        if (label !== 'entry') assert.match(d.box,/pitstraat[\s\S]*42 s/i);
        assert.doesNotMatch(d.text,/PIT OVER|PIT DEZE RONDE|BLIJF BUITEN/i);
      }
      if(label==='last') {
        assert.match(d.text,/BLIJF BUITEN/);
        assert.match(d.fuel,/Tot finish excl. reserve\s+3\.0L/i);
        assert.match(d.fuel,/Bereik met reserve\s+1(?:\.\d+)?\s+ronden/i);
        assert.doesNotMatch(d.text,/tank 0 rondes|0 rondes op deze set/);
      }
      if(label==='flag') {
        assert.match(d.fuel,/Eigen finish nog niet bevestigd/i);
        assert.doesNotMatch(d.text+' '+d.fuel,/race is voorbij|finish bereikt|BLIJF BUITEN/i);
      }
      if(body?.tyre_estimate) assert.doesNotMatch(d.text,/experimenteel bereik/i);
      if(label==='lapped') assert.match(d.fuel,/18\.0L/);
      if(body && expected===call.later) assert.match(d.text,new RegExp(`PIT OVER ${body.strategy.last_completed_laps < 10 ? 10-body.strategy.last_completed_laps : 20-body.strategy.last_completed_laps} RONDE`));
      if(label==='exit' && body.strategy.last_completed_laps===10) assert.match(d.text,/PIT OVER 10 RONDES/);
      if(label==='exit' && body.strategy.last_completed_laps===20) assert.match(d.fuel,/Tot finish excl. reserve\s+6\.0L/i);
      assert.doesNotMatch(d.text,/\+\s*72|NaN|Infinity/);
      if (status) { assert.doesNotMatch(d.text+' '+d.fuel,/Alpha QA|Beta QA|PIT OVER|BLIJF BUITEN|PIT DEZE RONDE|22\.5L/); }
      else {
        if (expected) assert.ok(d.context.includes(driver));
        assert.doesNotMatch(d.text+d.context,driver==='Alpha QA' ? /Beta QA/ : /Alpha QA/);
        if(label==='finish') assert.match(d.fuel,/finish bereikt/i);
        if(label==='start') assert.match(d.fuel,/Alleen tankinhoud/i);
        if(label==='entry' || label==='exit') assert.equal(d.box,null);
      }
      console.log(JSON.stringify({mode,label,lap:body?.strategy.last_completed_laps,expected,polls,...d}));
    };
    async function send(lap,phase,expected) {
      const route=await pending(); const data=sample(mode,lap,phase);
      await fulfillJson(route,data);
      await read(phase,expected,data);
      previous=data;
    }
    await send(0,'start',call.wait);
    for (let lap=1;lap<=22;lap++) {
      if (lap===5) {
        const delayed=await pending();
        // The driver stays visible until receipt expiry, but advice expires first.
        await page.locator(band).waitFor({state:'detached',timeout:5000});
        await read('short-gap',call.wait,null,'Alpha QA');
        await page.getByText(/Geen actuele telemetrie — geen advies/).first().waitFor({timeout:11000});
        await read('long-gap',call.wait,null,'Geen actuele telemetrie — geen advies');
        await fulfillJson(delayed,previous); await page.waitForTimeout(200);
        await read('late',call.wait,null,'Geen actuele telemetrie — geen advies');
      }
      const old=previous;
      if(lap===10 || lap===20){
        await send(lap,'entry',call.wait);
        await send(lap,lap===10?'full':'partial',call.wait);
        await send(lap,'exit',lap===10?call.later:call.stay);
      } else {
        const phase=({5:'recovery',6:'swap',7:'restart',16:'lapped',21:'last',22:'finish'})[lap] ?? 'lap';
        await send(lap,phase,lap===22 ? call.wait : lap>=21 ? call.stay : call.later);
      }
      if(lap===21) await send(lap,'flag',call.wait);
      if(lap===7){
        const route=await pending(); await fulfillJson(route,old); await page.waitForTimeout(200);
        await read('old-session',call.later,previous);
      }
    }
    assert.deepEqual(errors,[]);
    console.log(JSON.stringify({mode,ok:true,polls}));
  } catch(e) {
    console.error(mode,polls,errors,(await page.locator(circuit.marker).first().innerText()).slice(0,600),
      await page.locator(panel).first().innerText({timeout:2000}).catch(()=>''));
    throw e;
  } finally { await ctx.close(); }
}
const server = await startVite();
try {
  const browser=await chromium.launch({executablePath:CHROME,headless:true});
  try { await Promise.all(['time','distance'].map(mode=>run(browser,mode))); }
  finally {await browser.close();}
} finally {await server.close();}
