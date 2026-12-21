// Local only: node src/test/pitwallDeviceLayout.mjs. No server, login or API.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chromium } from 'playwright';
import { build } from 'vite';

const src = process.cwd() + '/src';
const input = src + '/layoutProbe.tsx';
const modules = new Map([
  ['@/components/Navbar', 'export default () => null'],
  ['@/components/Footer', 'export default () => null'],
  ['@/contexts/AuthContext', 'export const useAuth = () => ({user:{id:"qa"},isSuperAdmin:true})'],
  ['@/integrations/supabase/client', 'export const supabase = {rpc: name => window.fixture(name)}'],
  [input, `
    import '@/index.css'; import '@/racing-polish.css'; import '@/apex.css'; import '@/apex-full.css';
    import { fixtureV3 } from '../docs/pitwall-look/preview/fixtures';
    import { createRoot } from 'react-dom/client';
    import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
    import { MemoryRouter } from 'react-router-dom';
    import { LanguageContext } from '@/i18n/languageContextCore';
    import Page from '@/pages/PitwallDeviceTestPage';
    const client = new QueryClient();
    const now = new Date().toISOString();
    const row = {device_id:'sim',device_name:'Fixture',health_received_at:now};
    const detail = {device:{id:'sim',device_name:'Fixture'},health:{received_at:now},
      telemetry:{device_id:'sim',received_at:now,captured_at:now,v3_normalized:{...fixtureV3,capturedAt:now}}};
    window.fixture = async name => {
      if (window.pending) await window.pending;
      if (name==='get_simhub_update_fleet') return {data:[{device_id:'sim',installed:null,minimum:null,recommended:null,required:false,available:false}],error:null};
      return {data:name==='get_simhub_fleet'?[row]:name==='get_simhub_device_details'?detail:null,error:null};
    };
    window.refresh = () => {
      window.pending = new Promise(resolve => window.resume = resolve);
      void client.refetchQueries({queryKey:['pitwall-test']});
    };
    window.change = age => {
      const iso = new Date(Date.now()-age).toISOString();
      client.setQueryData(['pitwall-test','device','sim','qa'],{...detail,health:{received_at:iso},
        telemetry:{...detail.telemetry,received_at:iso,captured_at:iso,v3_normalized:{...fixtureV3,capturedAt:iso}}});
    };
    createRoot(document.body.appendChild(document.createElement('div'))).render(
      <MemoryRouter><QueryClientProvider client={client}><LanguageContext.Provider value={{language:window.locale,t:s=>s}}><Page/></LanguageContext.Provider></QueryClientProvider></MemoryRouter>);
  `],
]);
const { output } = await build({ configFile:false, envFile:false, logLevel:'error',
  plugins:[{ name:'local-fixture', enforce:'pre', resolveId(id) {
    if (modules.has(id)) return id;
    if (id.startsWith('@/')) return this.resolve(src + id.slice(1));
  }, load(id) { return modules.get(id); } }],
  build:{write:false,cssCodeSplit:false,rolldownOptions:{input}},
});
const browser = await chromium.launch({args:['--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND']});
try {
  const css = output.find(o => o.fileName.endsWith('.css')).source.replace(
    /\/fonts\/[\w.-]+\.woff2/g, path => `data:font/woff2;base64,${readFileSync('public'+path).toString('base64')}`,
  );
  for (const focus of [false,true]) for (const locale of ['nl','en']) for (const width of [1920,1280,768,390,320]) {
    const page = await browser.newPage({offline:true,viewport:{width,height:1080}});
    page.setDefaultTimeout(5000);
    page.on('pageerror', e => { throw e; });
    await page.route('**/*', route => route.abort());
    await page.setContent('<!doctype html><html class=dark><head><base href="http://localhost/"></head><body></body></html>');
    await page.evaluate(lang => { window.locale = lang; }, locale);
    await page.addStyleTag({content:css});
    await page.addScriptTag({type:'module',content:output.find(o => o.isEntry).code});
    await page.locator('.ptp-device').click();
    await page.waitForSelector('.ptp-main');
    await page.evaluate(() => document.fonts.ready);
    if (focus) {
      await page.getByRole('button',{name:/Focus mode/i}).click();
      await page.waitForSelector('[data-ptp-focus-shell=true]');
    }
    const samples = await page.evaluate(async () => {
      const el = s => document.querySelector(s);
      const root = el('.ptp-root');
      const sample = async () => {
        await new Promise(resolve => setTimeout(resolve,100));
        if (el('.ptp-root') !== root) throw Error('remount');
        return [el('.ptp-mast-side').getBoundingClientRect().x,el('.ptp-dock-scroll')?.getBoundingClientRect().x ?? null,
          el('.ptp-kpi').getBoundingClientRect().y,el('.ptp-main').getBoundingClientRect().y,
          el('.ptp-masthead').dataset.pitwallConnection];
      };
      const first = await sample();
      window.refresh();
      const busy = await sample();
      window.resume();
      await sample();
      window.change(360000);
      const offline = await sample();
      const note = el('.ptp-pit-benchmark [role=status]');
      if (!note?.checkVisibility({opacityProperty:true,visibilityProperty:true}) || !note.offsetHeight || !note.offsetWidth) throw Error('hidden warning');
      const warning = note.innerText;
      if (!warning?.includes(window.locale === 'en' ? 'Waiting' : 'Wachten')) throw Error('missing warning');
      window.change(0);
      return [first,busy,offline,await sample()];
    });
    assert.equal(await page.locator('[data-ptp-focus-shell=true]').count(),Number(focus));
    console.log(locale, width, focus, samples[0].slice(0,4));
    assert.deepEqual(samples.map(s => s[4]), ['live','live','offline','live']);
    for (const row of samples) assert.deepEqual(row.slice(0,4),samples[0].slice(0,4));
    await page.close();
  }
} finally { await browser.close(); }
