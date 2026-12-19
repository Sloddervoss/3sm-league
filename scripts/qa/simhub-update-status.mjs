// Offline SQL → browser contract. Auth, fleet and telemetry are synthetic;
// the update RPCs and React consumers are the actual migration and application.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { build } from 'vite';
import { createPolicyFixture } from '../../supabase/tests/simhubUpdateFixture.mjs';

const src = process.cwd() + '/src';
const input = src + '/updateProbe.tsx';
const modules = new Map([
  ['@/components/Navbar', 'export default () => null'],
  ['@/components/Footer', 'export default () => null'],
  ['@/contexts/AuthContext', 'export const useAuth = () => ({user:{id:window.uid},isSuperAdmin:!window.owner})'],
  ['@/integrations/supabase/client', 'export const supabase = {rpc: (...args) => window.fixture(...args)}'],
  [input, `
    import '@/index.css';
    import { fixtureV3 } from '../docs/pitwall-look/preview/fixtures';
    import { createRoot } from 'react-dom/client';
    import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
    import { MemoryRouter } from 'react-router-dom';
    import { LanguageContext } from '@/i18n/languageContextCore';
    import Page from '@/pages/PitwallDeviceTestPage';
    import Personal from '@/pages/PersonalPitwallPage';
    import Admin from '@/features/control-room/connectors/SimHubConnectorsModule';
    const client = new QueryClient();
    const rows = window.ids.map((device_id,i) => ({device_id, device_name:i?'Rig B':'Rig A',
      device_status:'inactive', diagnostic_code:'OK', connector_version:'0.4.2.1'}));
    window.fixture = async (name,args) => {
      const now = new Date().toISOString();
      if (window.owner && name.startsWith('get_simhub_') && name !== 'get_simhub_update_status') {
        window.unexpected = name;
        throw new Error('Unexpected management read');
      }
      if (name==='pitwall_my_devices_v2') {
        const fresh = window.mode==='owner';
        return {data:{devices:rows.slice(0,fresh?2:1).map(row => ({id:row.device_id,name:row.device_name,
          fresh,telemetry_received_at:fresh?now:null}))}};
      }
      if (name.startsWith('get_simhub_update_')) return {data:await window.readStatus(name)};
      if (name==='get_simhub_fleet') return {data:rows.map(row => ({...row,health_received_at:now,telemetry_received_at:now}))};
      if (name==='get_simhub_device_details' || name==='pitwall_owner_device_detail_v2') {
        const id = args.p_device_id;
        const row = rows.find(r => r.device_id===id);
        return {data:{device:{id,...row},health:{received_at:now,connector_version:row.connector_version},diagnostic_events:[],
          telemetry:{device_id:id,received_at:now,captured_at:now,v3_normalized:{...fixtureV3,capturedAt:now,
            fuel:{...fixtureV3.fuel,fuelPerLapLitres:3.1}}}}};
      }
      return {data:null,error:null};
    };
    window.refresh = () => client.invalidateQueries({queryKey:['simhub','updates']});
    createRoot(document.body.appendChild(document.createElement('div'))).render(
      <MemoryRouter initialEntries={[window.owner?'/pitwall':'/admin/pitwall-test?pitwallView='+window.mode]}>
        <QueryClientProvider client={client}><LanguageContext.Provider value={{language:window.language,t:s=>s}}>
          {window.owner?<Personal/>:window.mode==='admin'?<Admin/>:<Page/>}
        </LanguageContext.Provider></QueryClientProvider>
      </MemoryRouter>);
  `],
]);
const { output } = await build({ configFile:false, envFile:false, logLevel:'error',
  // share.ts also initializes an anonymous viewer client. Never use host credentials here.
  define:{
    'import.meta.env.VITE_SUPABASE_URL': JSON.stringify('https://offline.invalid'),
    'import.meta.env.VITE_SUPABASE_ANON_KEY': JSON.stringify('offline-only'),
  },
  plugins:[{ name:'local-fixture', enforce:'pre', resolveId(id) {
    if (modules.has(id)) return id;
    if (id.startsWith('@/')) return this.resolve(src + id.slice(1));
  }, load(id) { return modules.get(id); } }],
  build:{write:false,cssCodeSplit:false,rolldownOptions:{input}},
});
const {db,user,admin,held,sibling} = await createPolicyFixture();
const browser = await chromium.launch({args:['--disable-background-networking']});
try {
  await db.exec(`SET ROLE authenticated; SET test.uid='${admin}'; SET test.manage=true;
    SELECT public.set_simhub_update_hold('${held}','0.4.2.2')`);
  for (const width of [390,1440]) for (const language of ['nl','en']) for (const mode of ['admin','premium','classic','owner','owner-empty']) {
    const owner = mode.startsWith('owner');
    const required = language==='en' ? /Update required/i : /Update verplicht/i;
    await db.exec(`SET test.uid='${owner?user:admin}'; SET test.manage=${!owner}`);
    await db.exec('RESET ROLE; DELETE FROM public.simhub_telemetry_latest; SET ROLE authenticated');
    const page = await browser.newPage({offline:true,viewport:{width,height:width===390?844:900}});
    page.setDefaultTimeout(6000);
    page.on('pageerror', e => { throw e; });
    await page.route('**/*', route => route.abort());
    await page.exposeFunction('readStatus', async name => {
      if (owner) {
        assert.equal(name,'get_simhub_update_status');
        return (await db.query('SELECT * FROM public.get_simhub_update_status()')).rows;
      }
      if (name==='get_simhub_update_admin') return (await db.query('SELECT public.get_simhub_update_admin() AS policy')).rows[0].policy;
      assert.equal(name,'get_simhub_update_fleet');
      return (await db.query('SELECT * FROM public.get_simhub_update_fleet()')).rows;
    });
    await page.setContent('<!doctype html><html><head><base href="http://localhost/"></head><body></body></html>');
    await page.evaluate(props => Object.assign(window,props) && true,{mode,owner,language,uid:owner?user:admin,ids:[held,sibling]});
    await page.addStyleTag({content:output.find(o => o.fileName.endsWith('.css')).source});
    await page.addScriptTag({type:'module',content:output.find(o => o.isEntry).code});
    const a = page.getByRole('button',{name:/Rig A/});
    const b = page.getByRole('button',{name:/Rig B/});
    const band = page.locator('[data-pitwall-decision-band]');
    const action = band.locator('[role="status"]').filter({hasText:language==='en'?/PIT IN \d+ LAPS · Fuel · Estimate/:/PIT OVER \d+ RONDES · Brandstof · Schatting/});
    if (owner) {
      const count = page.locator('.ptp-dock-status');

      await a.getByText(required).waitFor();
      assert.doesNotMatch(await a.innerText(),/\bLIVE\b/i);
      if (mode==='owner') {
        await action.waitFor();
        assert.equal(await b.getAttribute('aria-pressed'),'true');
        assert.match(await count.innerText(),/1 live/i);
        await a.click();
      } else assert.match(await count.innerText(),/0 live/i);
      const notice = page.locator('.pp-waiting');
      await notice.getByText(/Minimum: 0.4.2.2/).waitFor();
      assert.match(await notice.innerText(),required);
      assert.match(await notice.innerText(),language==='en'?/restart SimHub/i:/herstart SimHub/i);
      assert.doesNotMatch(await notice.innerText(),/Wachten op live telemetrie/i);
      assert.equal(await band.count(),0);
      if (mode==='owner') {
        await b.click();
        await action.waitFor();
        await a.click();
        await notice.waitFor();
        await db.exec(`RESET ROLE; INSERT INTO public.simhub_telemetry_latest(device_id,connector_version)
          VALUES ('${held}','0.4.2.3'); SET ROLE authenticated`);
        await page.evaluate(() => window.refresh());
        await action.waitFor();
        assert.equal(await a.getAttribute('aria-pressed'),'true');
        assert.match(await count.innerText(),/2 live/i);
        assert.doesNotMatch(await a.innerText(),required);
      }
      assert.equal(await page.evaluate(() => window.unexpected),undefined);
      console.log(width,language,mode,'PASS: owner-only status, hold, live count and selection');
      await page.close();
      continue;
    }
    await a.getByText(required).waitFor();
    assert.doesNotMatch(await b.innerText(),required);
    const live = mode==='admin' ? page.getByText('Live',{exact:true}) : page.locator('[data-pitwall-slot="standings"]');
    if (mode==='admin') {
      await b.getByText('Live',{exact:true}).waitFor();
      assert.equal(await live.count(),1);
    } else {
      await b.click();
      await live.waitFor();
      await action.waitFor();
    }
    await a.click();
    await page.locator('section').filter({hasText:'Minimum: 0.4.2.2'}).first().waitFor();
    assert.equal(await live.count(),0);
    assert.equal(await page.locator('[data-pitwall-decision-band]').count(),0);
    await db.exec(`RESET ROLE; INSERT INTO public.simhub_telemetry_latest(device_id,connector_version)
      VALUES ('${held}','0.4.2.3'); SET ROLE authenticated`);
    await page.evaluate(() => window.refresh());
    await live.waitFor();
    if (mode!=='admin') await action.waitFor();
    assert.doesNotMatch(await page.locator('body').innerText(),required);
    await page.getByText('0.4.2.3',{exact:true}).first().waitFor();
    console.log(width,language,mode,'PASS: same-version sibling live, held device paused, newer SQL frame released');
    await page.close();
  }
} finally { await browser.close(); await db.close(); }
