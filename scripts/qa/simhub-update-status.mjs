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
  ['@/contexts/AuthContext', 'export const useAuth = () => ({user:{id:"qa"},isSuperAdmin:true})'],
  ['@/integrations/supabase/client', 'export const supabase = {rpc: (...args) => window.fixture(...args)}'],
  [input, `
    import '@/index.css';
    import { fixtureV3 } from '../docs/pitwall-look/preview/fixtures';
    import { createRoot } from 'react-dom/client';
    import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
    import { MemoryRouter } from 'react-router-dom';
    import { LanguageContext } from '@/i18n/languageContextCore';
    import Page from '@/pages/PitwallDeviceTestPage';
    import Admin from '@/features/control-room/connectors/SimHubConnectorsModule';
    const client = new QueryClient();
    const rows = window.ids.map((device_id,i) => ({device_id, device_name:i?'Rig B':'Rig A',
      device_status:'inactive', diagnostic_code:'OK', connector_version:'0.4.2.1'}));
    window.fixture = async (name,args) => {
      const now = new Date().toISOString();
      if (name.startsWith('get_simhub_update_')) return {data:await window.readStatus(name)};
      if (name==='get_simhub_fleet') return {data:rows.map(row => ({...row,health_received_at:now,telemetry_received_at:now}))};
      if (name==='get_simhub_device_details') {
        const id = args.p_device_id;
        const row = rows.find(r => r.device_id===id);
        return {data:{device:{id,...row},health:{received_at:now,connector_version:row.connector_version},diagnostic_events:[],
          telemetry:{device_id:id,received_at:now,captured_at:now,v3_normalized:{...fixtureV3,capturedAt:now}}}};
      }
      return {data:null,error:null};
    };
    window.refresh = () => client.invalidateQueries({queryKey:['simhub','updates']});
    createRoot(document.body.appendChild(document.createElement('div'))).render(
      <MemoryRouter initialEntries={['/admin/pitwall-test?pitwallView='+window.mode]}>
        <QueryClientProvider client={client}><LanguageContext.Provider value={{language:'nl',t:s=>s}}>
          {window.mode==='admin'?<Admin/>:<Page/>}
        </LanguageContext.Provider></QueryClientProvider>
      </MemoryRouter>);
  `],
]);
const { output } = await build({ configFile:false, envFile:false, logLevel:'error',
  plugins:[{ name:'local-fixture', enforce:'pre', resolveId(id) {
    if (modules.has(id)) return id;
    if (id.startsWith('@/')) return this.resolve(src + id.slice(1));
  }, load(id) { return modules.get(id); } }],
  build:{write:false,cssCodeSplit:false,rolldownOptions:{input}},
});
const {db,admin,held,sibling} = await createPolicyFixture();
const browser = await chromium.launch({args:['--disable-background-networking']});
try {
  await db.exec(`SET ROLE authenticated; SET test.uid='${admin}'; SET test.manage=true;
    SELECT public.set_simhub_update_hold('${held}','0.4.2.2')`);
  for (const mode of ['admin','premium','classic']) {
    await db.exec('RESET ROLE; DELETE FROM public.simhub_telemetry_latest; SET ROLE authenticated');
    const page = await browser.newPage({offline:true,viewport:{width:1440,height:900}});
    page.setDefaultTimeout(6000);
    page.on('pageerror', e => { throw e; });
    await page.route('**/*', route => route.abort());
    await page.exposeFunction('readStatus', async name => {
      if (name==='get_simhub_update_admin') return (await db.query('SELECT public.get_simhub_update_admin() AS policy')).rows[0].policy;
      assert.equal(name,'get_simhub_update_fleet');
      return (await db.query('SELECT * FROM public.get_simhub_update_fleet()')).rows;
    });
    await page.setContent('<!doctype html><html><head><base href="http://localhost/"></head><body></body></html>');
    await page.evaluate(props => Object.assign(window,props) && true,{mode,ids:[held,sibling]});
    await page.addStyleTag({content:output.find(o => o.fileName.endsWith('.css')).source});
    await page.addScriptTag({type:'module',content:output.find(o => o.isEntry).code});
    const a = page.getByRole('button',{name:/Rig A/});
    const b = page.getByRole('button',{name:/Rig B/});
    await a.getByText(/Update verplicht/).waitFor();
    assert.doesNotMatch(await b.innerText(),/Update verplicht/);
    const live = mode==='admin' ? page.getByText('Live',{exact:true}) : page.locator('[data-pitwall-slot="standings"]');
    if (mode==='admin') {
      await b.getByText('Live',{exact:true}).waitFor();
      assert.equal(await live.count(),1);
    } else {
      await b.click();
      await live.waitFor();
    }
    await a.click();
    await page.locator('section').filter({hasText:'Minimum: 0.4.2.2'}).first().waitFor();
    assert.equal(await live.count(),0);
    assert.equal(await page.locator('[data-pitwall-decision-band]').count(),0);
    await db.exec(`RESET ROLE; INSERT INTO public.simhub_telemetry_latest(device_id,connector_version)
      VALUES ('${held}','0.4.2.3'); SET ROLE authenticated`);
    await page.evaluate(() => window.refresh());
    await live.waitFor();
    assert.doesNotMatch(await page.locator('body').innerText(),/Update verplicht/);
    await page.getByText('0.4.2.3',{exact:true}).first().waitFor();
    console.log(mode,'PASS: same-version sibling live, held device paused, newer SQL frame released');
    await page.close();
  }
} finally { await browser.close(); await db.close(); }
