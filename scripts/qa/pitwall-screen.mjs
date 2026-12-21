// Exercise the existing preservation fixtures, adding opening-viewport gates.
// Every non-loopback request is blocked, including images, fonts and sockets.
import { readFile, writeFile, unlink } from 'node:fs/promises';
const option = key => process.argv.includes(key) ? process.argv[process.argv.indexOf(key) + 1] : undefined;
const quiet = process.argv.includes('--no-advice') || option('--phase') === 'quiet';
const file = new URL(`./.pitwall-screen-${process.pid}.mjs`, import.meta.url);
let harness = await readFile(new URL('./pitwall-p4-preservation.mjs', import.meta.url), 'utf8');
function inject(before, after) {
  if (!harness.includes(before)) throw Error(`Missing QA hook: ${before}`);
  harness = harness.replace(before, () => after);
}
if (quiet) inject('sessionState: "racing",', 'sessionState: "cool_down",');

inject('const ALL_VIEWPORTS = [', 'const ALL_VIEWPORTS = [\n  { id: "390", width: 390, height: 844, deviceScaleFactor: 1 },\n  { id: "2560", width: 2560, height: 1440, deviceScaleFactor: 1 },');
inject('const LANGS = ["nl"]', 'const LANGS = ["nl", "en"]');
inject('  const page = await context.newPage();', `
  const blockedExternal = [];
  await context.route('**/*', request => {
    const url = new URL(request.request().url());
    if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') return request.continue();
    blockedExternal.push(url.origin + url.pathname);
    return request.abort('blockedbyclient');
  });
  await context.routeWebSocket(/.*/, ws => {
    const url = new URL(ws.url());
    if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') ws.connectToServer();
    else ws.close();
  });
  const page = await context.newPage();
  await page.addInitScript(() => {
    window.__qaScrolls = [];
    for (const [owner, method] of [[window, 'scrollTo'], [window, 'scrollBy'], [Element.prototype, 'scrollIntoView']]) {
      const original = owner[method];
      owner[method] = function (...args) { window.__qaScrolls.push(method); return original.apply(this, args); };
    }
  });`);
inject('    const decision = root.querySelector("[data-pitwall-decision-band]");', `
    const decision = root.querySelector("[data-pitwall-decision-band]");
    const call = decision?.querySelector('[role="status"]');
    const fuel = decision?.querySelector('.pitwall-call-reason');
    const fixed = [...document.querySelectorAll('[data-pitwall-focus-entry], [data-ptp-focus-bar] button, [data-pitwall-test-controls] button, .ptp-dock button, [data-pitwall-mode="endurance"] button')]
      .filter(el => rendered(el) && !el.matches('.pitwall-jump-call') && (el.getBoundingClientRect().top < kpi.getBoundingClientRect().top))
      .map(box);
    const fits = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      if (!(r.width > 0 && r.height > 0 && r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth)) return false;
      for (let node = el; node; node = node.parentElement) {
        const style = getComputedStyle(node), b = node.getBoundingClientRect();
        if (style.display === 'none' || style.visibility === 'hidden') return false;
        if (/(hidden|clip|auto|scroll)/.test(style.overflowY) && (r.top < b.top - 1 || r.bottom > b.bottom + 1)) return false;
      }
      return true;
    };
    const opening = { state: decision?.dataset.pitwallCall, hasFuel: !!fuel, call: norm(call?.innerText), fuel: norm(fuel?.innerText),
      fixed: { controls: fixed, kpi: box(kpi), sectors: [...kpi.querySelectorAll('[data-sector-status]')].map(box) },
      cards: root.querySelectorAll('[data-pitwall-decision-band]').length,
      // The fuel instrument has its own status; it is not the primary action.
      placeholder: [...root.querySelectorAll('[role="status"]')].some(el => /^(NO ADVICE|GEEN ADVIES)$/i.test(norm(el.innerText))),
      jumpLabel: norm(shortcut?.textContent),
      exactLitres: !!root.querySelector('[data-pitwall-call-fuel]'),
      callBox: mark(call), fuelBox: mark(fuel), callFits: fits(call), fuelFits: fits(fuel), bandFits: fits(decision),
      scrollY, scriptedScrolls: [...window.__qaScrolls],
      textOverflows: [...root.querySelectorAll('p, dt, dd, button, h2, h3')].filter(el =>
        el.getBoundingClientRect().width > 0 && el.scrollWidth > el.clientWidth + 2 &&
        !el.closest('table, [data-pitwall-pace-graph]')).map(el => ({text: norm(el.innerText), className: el.className,
          delta: el.scrollWidth - el.clientWidth})).slice(0, 40)
    };`);
inject('      decision: {\n        present:', '      opening,\n      decision: {\n        present:');
inject('    const normal = await collectDom(page, route.marker);', '    const normal = await collectDom(page, route.marker);\n    cell.blockedExternal = blockedExternal;');
inject('  return issues;\n}', `
  for (const [mode, view] of [['normal', normal], ['focus', focus]]) {
    if (!view) continue;
    const o = view.opening;
    if (o.jumpLabel !== (cell.lang === 'en' ? 'Pit advice ↓' : 'Pitadvies ↓')) issues.push(mode + ': wrong shortcut language');
    if (o.placeholder || o.exactLitres) issues.push(mode + ': placeholder or unsupported fill quantity');
    if (${quiet}) {
      if (o.cards || o.hasFuel) issues.push(mode + ': quiet state still shows advice');
    } else {
      const expectedCall = cell.lang === 'en' ? 'PIT IN 16 LAPS · Fuel · Estimate' : 'PIT OVER 16 RONDES · Brandstof · Schatting';
      if (o.cards !== 1 || o.state !== 'PIT_IN_LAPS' || o.call !== expectedCall) issues.push(mode + ': unexpected opening call: ' + o.call);
      if (!o.callFits || !o.fuelFits || !o.bandFits) issues.push(mode + ': full advice or fuel reason outside opening viewport');
    }
    if (view.opening.scrollY !== 0 || view.opening.scriptedScrolls.length) issues.push(mode + ': automatic scroll');
    if (view.opening.textOverflows.length) issues.push(mode + ': local text overflow');
    if (view.overflow?.some(el => !el.contained)) issues.push(mode + ': uncontained local overflow');
  }
  return issues;
}`);
inject('    cell.extra = await measureExtra(page, route);', '    if (route.focusKind === "unsupported") cell.extra = await measureExtra(page, route);');
inject('    cell.layout.focus = focus;', '    cell.layout.focus = focus;\n    cell.extra = await measureExtra(page, route);');
inject('    await page.screenshot({ path: cell.screenshots.normal, fullPage: true });', `
    await page.screenshot({ path: cell.screenshots.normal, fullPage: true });
    cell.screenshots.opening = cell.screenshots.normal.replace('-normal.png', '-opening.png');
    await page.screenshot({ path: cell.screenshots.opening, fullPage: false });`);
// Measure before interacting, including on classic (no focus mode).
inject('async function measureCell(browser, route, lang, viewport) {', `
async function exerciseOffline(page, route, cell) {
    if (!${quiet} && cell.width <= 900) {
      const jump = page.locator('.pitwall-jump-call:visible').first();
      await jump.click({timeout: 3000});
      cell.jumpFocused = await page.evaluate(() => document.activeElement?.matches('[data-pitwall-decision-band]'));
      if (!cell.jumpFocused) throw Error('Shortcut did not focus decision');
    }

  if (!${quiet}) {
    const details = page.locator('[data-pitwall-decision-band] details');
    if (await details.evaluate(el => el.open)) throw Error('Advice details expanded by default');
    await details.locator('summary').click({timeout:4000});
    await details.locator('.pitwall-call-context').waitFor({state:'visible', timeout:4000});
    await details.locator('summary').click({timeout:4000});
    await details.locator('.pitwall-call-context').waitFor({state:'hidden', timeout:4000});
  }
  // Notify online-aware pollers before cutting off mocked traffic. Aborting
  // first can reject an online policy refresh (status unknown, not cached).
  await page.context().setOffline(true);
  await page.route('**/*', request => request.abort('internetdisconnected'));
  if (await page.evaluate(() => navigator.onLine)) throw Error('Browser still online');
  // The spectator route must clear its frame and leave focus on a failed
  // poll. Racing the next poll to click controls would test stale data.
  if (route.id === 'share') {
    await page.getByText('Verbinding verbroken', { exact: true }).waitFor({ timeout: 8000 });
    if (await page.locator(route.marker + ', [data-pitwall-decision-band], ' + route.focusMarker).count())
      throw Error('Shared telemetry or focus survived a failed poll');
    await page.getByRole('button', { name: /opnieuw proberen|retry/i }).waitFor({ timeout: 4000 });
    cell.offlineShareCleared = true;
    return;
  }
  const modes = page.locator('[aria-label="Pace-weergave"] button');
  if (await modes.count() !== 3) throw Error('Missing pace controls');
  cell.offlineModes = [];
  for (const index of [1, 2, 0]) {
    const mode = modes.nth(index);
    await mode.click({ timeout: 4000 });
    if (await mode.getAttribute('aria-pressed') !== 'true' ||
        await page.locator('[aria-label="Pace-weergave"] button[aria-pressed="true"]').count() !== 1)
      throw Error('Pace selection failed offline');
    cell.offlineModes.push(await mode.innerText());
  }
  if (route.focusKind !== 'unsupported') {
    await page.getByRole('button', { name: 'Focus verlaten', exact: true }).click({ timeout: 4000 });
    await page.locator(route.focusMarker).waitFor({ state: 'hidden', timeout: 4000 });
    await page.locator(route.marker).first().waitFor({ state: 'visible', timeout: 4000 });
    cell.offlineFocusExit = true;
  }
}
async function measureCell(browser, route, lang, viewport) {`);
for (const hook of ['cell.issues = computeIssues(route, cell, normal);', 'cell.issues = computeIssues(route, cell, normal, focus);']) {
  inject(hook, hook + '\n    await exerciseOffline(page, route, cell);');
}
// Do not accept an empty matrix or compare different languages.
inject('  await mkdir(OUT', `  if (!VIEWPORTS.length || !LANGS.length || [...ONLY].some(id => !Object.hasOwn(ROUTES, id)) || !ONLY.size)
    throw Error('Invalid screen selection');
  await mkdir(OUT`);
inject('cell.route === after.route && cell.viewport === after.viewport',
  'cell.route === after.route && cell.viewport === after.viewport && cell.lang === after.lang');
// Avoid NL/EN screenshot collisions in the older harness.
harness = harness.replaceAll('${viewport.id}-', '${viewport.id}-${lang}-');
inject('main().catch((error) => {', 'export { main };\nif (false) main().catch((error) => {');
inject('if (failures) process.exitCode = 1;', 'if (failures) process.exitCode = 1;\n  return payload;');
await writeFile(file, harness, { flag: 'wx' });
// Remove the transient module before Vite starts and before sampling git status.
const { main } = await import(file.href).finally(() => unlink(file));
const current = await main();
// Compare quiet against the matching active run, without comparing content
// below the optional card (which intentionally moves when it disappears).
if (process.argv.includes('--stable-against')) {
  const active = JSON.parse(await readFile(option('--stable-against'), 'utf8'));
  if (!quiet || active.cells.length !== current.cells.length) throw Error('Expected matching active and quiet matrices');
  for (const cell of current.cells) {
    const before = active.cells.find(c => c.route === cell.route && c.viewport === cell.viewport && c.lang === cell.lang);
    for (const mode of cell.focusUnsupported ? ['normal'] : ['normal','focus']) {
      const a = before?.layout[mode]?.opening, b = cell.layout[mode]?.opening;
      if (a?.cards !== 1 || b?.cards !== 0 || !a.fixed || JSON.stringify(a.fixed) !== JSON.stringify(b.fixed)) {
        console.error('Unstable or missing KPI/controls:', cell.route, cell.viewport, cell.lang, mode, a?.fixed, b?.fixed);
        process.exitCode = 1;
      }
    }
  }
}
