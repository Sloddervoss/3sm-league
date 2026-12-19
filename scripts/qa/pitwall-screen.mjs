// Exercise the existing preservation fixtures, adding opening-viewport gates.
// Every non-loopback request is blocked, including images, fonts and sockets.
import { readFile, writeFile, unlink } from 'node:fs/promises';
const quiet = process.argv.includes("--no-advice");
const file = new URL(`./.pitwall-screen-${process.pid}.mjs`, import.meta.url);
let harness = await readFile(new URL('./pitwall-p4-preservation.mjs', import.meta.url), 'utf8');
function inject(before, after) {
  if (!harness.includes(before)) throw Error(`Missing QA hook: ${before}`);
  harness = harness.replace(before, () => after);
}
if (quiet) inject('sessionState: "racing",', 'sessionState: "cool_down",');
inject('    case "get_simhub_fleet":', `    case "get_simhub_update_fleet":
      return [{ device_id: DEVICE_ID, installed: fleetRow(now).connector_version, minimum: null, recommended: null, required: false, available: false }];
    case "get_simhub_fleet":`);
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
    const fuel = decision?.querySelector('[data-pitwall-call-fuel]') || decision?.querySelector('.pitwall-call-stats > div');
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
    const expectedCall = ${quiet}
      ? (cell.lang === 'en' ? 'NO ADVICE' : 'GEEN ADVIES')
      : (cell.lang === 'en' ? 'PIT IN 16 LAPS · Fuel' : 'PIT OVER 16 RONDES · Brandstof');
    if (view.opening.call !== expectedCall) issues.push(mode + ': unexpected opening call: ' + view.opening.call);
    if (!view.opening.callFits) issues.push(mode + ': opening call not fully readable');
    if (view.opening.state === 'NO_ADVICE') {
      if (!${quiet} || view.opening.hasFuel) issues.push(mode + ': unexpected no advice or stale fuel');
    } else if (${quiet} || !view.opening.fuelFits) issues.push(mode + ': wrong state or fuel not readable');
    if (!view.opening.bandFits) issues.push(mode + ': full advice band outside opening viewport');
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
inject('    cell.requests.focusExtraData =', `
    if (viewport.width <= 900 && route.id === 'endurance') {
      const jump = page.locator('.pitwall-jump-call:visible').first();
      await jump.click({timeout: 3000});
      cell.jumpFocused = await page.evaluate(() => document.activeElement?.matches('[data-pitwall-decision-band]'));
      if (!cell.jumpFocused) throw Error('Endurance shortcut did not focus decision');
    }
    cell.requests.focusExtraData =`);
// Only disconnect after measuring opening geometry. Playwright routes can still
// fulfil mocked requests offline, so stop those responses as well.
inject('async function measureCell(browser, route, lang, viewport) {', `
async function exerciseOffline(page, route, cell) {
  await page.route('**/*', request => request.abort('internetdisconnected'));
  await page.context().setOffline(true);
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
await writeFile(file, harness, { flag: 'wx' });
// Remove the transient module before Vite starts and before sampling git status.
const { main } = await import(file.href).finally(() => unlink(file));
await main();
