#!/usr/bin/env node
/**
 * Lokale browsernulmeting voor de drie Pitwall-routes (fase 0.1/4.3-voorbereiding).
 *
 * Meet op een ONGEWIJZIGDE checkout, met een lokale Vite-devserver op een eigen
 * poort en synthetische Supabase-antwoorden die alleen in de browser worden
 * onderschept:
 *   - /pitwall                     (Mijn Pitwall, lid-eigen device)
 *   - /admin/pitwall-test          (premium testweergave, super-admin)
 *   - /endurance/races/:id?tab=pitwall (+ ?pitwallFocus=1)
 *
 * Per route x taal (NL/EN) x breedte (desktop/smal) wordt vastgelegd:
 *   - aantal dataverzoeken (/rest/v1, /auth/v1) en alle HTTP-verzoeken;
 *   - tijd tot eerste zichtbare Pitwall-paneel NA navigatiestart. Dit is een
 *     expliciet benoemde proxy voor renderduur; de app exposeert geen eigen
 *     render-timing en de devserver compilatie zit erin;
 *   - eerste zichtbare tekst, paneelaantal, documentbreedte/overloop;
 *   - focusmodus: dezelfde meting na de bestaande focusknop/URL.
 *
 * Geen build, geen externe requests, geen secrets, geen writes. Bewijs gaat
 * buiten de repo naar --out (default /home/hermes/.hermes/plans/pitwall-fd89/browser).
 *
 * Gebruik:
 *   LD_LIBRARY_PATH=$HOME/blibs/x/usr/lib/x86_64-linux-gnu \
 *   node scripts/qa/pitwall-release.mjs [--out DIR] [--routes personal,admin,endurance]
 */
import { chromium } from "playwright";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");

const args = new Map();
for (let i = 2; i < process.argv.length; i += 1) {
  const arg = process.argv[i];
  if (!arg.startsWith("--")) continue;
  const next = process.argv[i + 1];
  if (next && !next.startsWith("--")) {
    args.set(arg.slice(2), next);
    i += 1;
  } else {
    args.set(arg.slice(2), "true");
  }
}

const OUT = path.resolve(args.get("out") || "/home/hermes/.hermes/plans/pitwall-fd89/browser");
const ONLY = new Set((args.get("routes") || "personal,admin,classic,endurance").split(",").filter(Boolean));
const PORT = Number(args.get("port") || 5287);
const BASE = `http://127.0.0.1:${PORT}`;
const SUPABASE_URL = "http://127.0.0.1:54321";
const SUPABASE_ANON_KEY = "local-qa-anon-key-not-a-secret";
const USER_ID = "11111111-1111-4111-8111-111111111111";
const DEVICE_ID = "device-qa-0001";
const EVENT_ID = "event-qa-0001";
const TEAM_ID = "team-qa-0001";
const CHROME =
  process.env.PITWALL_CHROME ||
  path.join(
    process.env.HOME ?? "",
    ".cache/ms-playwright/chromium_headless_shell-1248/chrome-headless-shell-linux64/chrome-headless-shell",
  );

const nowIso = () => new Date().toISOString();
const jwt = (() => {
  const enc = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${enc({ alg: "none", typ: "JWT" })}.${enc({ sub: USER_ID, role: "authenticated", exp: 4102444800 })}.qa`;
})();

const session = {
  access_token: jwt,
  token_type: "bearer",
  expires_in: 3600,
  expires_at: Math.floor(Date.now() / 1000) + 3600,
  refresh_token: "qa-refresh-token",
  user: {
    id: USER_ID,
    aud: "authenticated",
    role: "authenticated",
    email: "qa@example.test",
    email_confirmed_at: nowIso(),
    app_metadata: { provider: "email", providers: ["email"] },
    user_metadata: { display_name: "QA Rijder" },
    created_at: nowIso(),
  },
};

const v3 = (now) => ({
  capturedAt: now,
  transportSessionId: "qa-session-1",
  identity: {
    trackId: 42,
    currentDriverId: "driver-qa-1",
    currentDriverName: "Vincent QA",
    carId: "car-qa-1",
    carName: "Porsche 911 GT3 R",
    trackName: "Circuit de Spa-Francorchamps",
    trackConfig: "Endurance",
  },
  session: {
    isInCar: true,
    sessionTimeSeconds: 1200,
    sessionTimeRemainingSeconds: 2400,
    sessionLapsRemaining: 40,
    flags: [],
    sessionState: "racing",
  },
  timing: {
    currentLapElapsedSeconds: 31,
    lastLapTimeSeconds: 117.7,
    bestLapTimeSeconds: 117.2,
    completedLaps: 18,
  },
  position: { position: 2, classPosition: 2, gapToLeaderSeconds: 4.2 },
  track: { lapDistancePct: 0.42, trackSurface: "on_track", onPitRoad: false },
  fuel: { fuelLitres: 55.4, fuelPct: 0.6, fuelCapacityLitres: 90, fuelPerLapLitres: 3.1, lapsRemaining: 17 },
  tyres: { sets: { used: 2, available: 3 } },
  vehicle: {
    speedKph: 210,
    rpm: 7000,
    gear: "4",
    sector1Seconds: 31.482,
    sector2Seconds: 42.763,
    sector3Seconds: 28.917,
    tyreDataMode: "last_available",
    pressureUnit: "psi",
    temperatureUnit: "C",
    frontLeft: { wearPercent: 88, temperature: 84, pressure: 26 },
    frontRight: { wearPercent: 86, temperature: 85, pressure: 26 },
    rearLeft: { wearPercent: 91, temperature: 80, pressure: 25 },
    rearRight: { wearPercent: 90, temperature: 81, pressure: 25 },
  },
  opponents: [
    { id: "car-111111111111", driverName: "Leader QA", carNumber: "1", position: 1, classPosition: 1, lap: 19, lapDistancePct: 0.6, connected: true },
    { id: "car-222222222222", driverName: "Vincent QA", carNumber: "3", position: 2, classPosition: 2, lap: 18, lapDistancePct: 0.42, connected: true, isPlayer: true },
    { id: "car-333333333333", driverName: "Rival QA", carNumber: "4", position: 3, classPosition: 3, lap: 18, lapDistancePct: 0.2, connected: true },
  ],
});

const strategy = (now) => ({
  race_run_id: "qa-race-run",
  event_id: EVENT_ID,
  team_id: TEAM_ID,
  fuel_per_lap_litres: 3.12,
  race_fuel_per_lap_litres: 3.08,
  fuel_laps_remaining: 17.7,
  valid_fuel_sample_count: 47,
  current_stint_valid_sample_count: 12,
  current_fuel_stint: 3,
  last_completed_laps: 18,
  current_fuel_litres: 55.4,
  session_laps_remaining: 40,
  fuel_to_finish_litres: 124.8,
  fuel_sufficient_to_finish: false,
  strategy_status: "ready",
  strategy_reason: null,
  updated_at: now,
  fuel_to_add_litres: 72,
});

const deviceDetail = (now) => ({
  device: {
    id: DEVICE_ID,
    device_name: "QA SimHub Rig",
    device_status: "active_binding",
    device_role: "primary",
    revoked_at: null,
    last_seen_at: now,
    last_session_id: "qa-session-1",
    last_sequence: 100,
    endurance_event_id: EVENT_ID,
    endurance_team_id: TEAM_ID,
    endurance_binding_source: "manual",
    paired_at: now,
  },
  health: {
    connector_version: "3.2.0-qa",
    simhub_version: "9.0.0-qa",
    game_connected: true,
    telemetry_available: true,
    raw_data_available: true,
    raw_telemetry_available: true,
    session_time_read_ok: true,
    session_time_seconds: 1200,
    session_time_reader: "qa",
    sequence: 100,
    client_last_telemetry_attempt_utc: now,
    client_last_successful_ingest_utc: now,
    client_last_ingest_http_status: 200,
    diagnostic_code: "ok",
    updater_state: "current",
    updater_current_version: "3.2.0-qa",
    updater_target_version: null,
    last_update_result: null,
    last_update_utc: null,
    client_reported_at_utc: now,
    received_at: now,
  },
  telemetry: {
    device_id: DEVICE_ID,
    owner_user_id: USER_ID,
    session_id: "qa-session-1",
    sequence: 100,
    captured_at: now,
    received_at: now,
    connector_id: "qa-connector",
    simhub_version: "9.0.0-qa",
    game: "iRacing",
    telemetry: {},
    endurance_event_id: EVENT_ID,
    endurance_team_id: TEAM_ID,
    driver_id: "driver-qa-1",
    current_driver_id: "driver-qa-1",
    current_driver_name: "Vincent QA",
    car_id: "car-qa-1",
    car_name: "Porsche 911 GT3 R",
    track_name: "Circuit de Spa-Francorchamps",
    track_config: "Endurance",
    race_run_id: "qa-race-run",
    v3_normalized: v3(now),
  },
  endurance_event: { id: EVENT_ID, name: "QA Endurance 6 uur" },
  endurance_team: { id: TEAM_ID, name: "3SM QA Team" },
  diagnostic_events: [],
});

const fleetRow = (now) => ({
  device_id: DEVICE_ID,
  device_name: "QA SimHub Rig",
  device_status: "active_binding",
  device_role: "primary",
  revoked_at: null,
  last_seen_at: now,
  endurance_event_id: EVENT_ID,
  endurance_team_id: TEAM_ID,
  endurance_binding_source: "manual",
  endurance_event_name: "QA Endurance 6 uur",
  endurance_team_name: "3SM QA Team",
  connector_version: "3.2.0-qa",
  simhub_version: "9.0.0-qa",
  game_connected: true,
  telemetry_available: true,
  diagnostic_code: "ok",
  health_received_at: now,
  updater_state: "current",
  updater_current_version: "3.2.0-qa",
  updater_target_version: null,
});

const eventRow = {
  id: EVENT_ID,
  name: "QA Endurance 6 uur",
  circuit: "Circuit de Spa-Francorchamps",
  configuration: "Endurance",
  planned_laps: 240,
  planned_duration_minutes: 360,
  image_url: null,
  start_at: "2026-12-13T09:00:00Z",
  end_at: "2026-12-13T15:00:00Z",
  briefing_start_at: null,
  expected_end_at: null,
  registration_deadline: null,
  slots: [],
  class_ids: ["gt3"],
  allowed_car_ids: [],
  selected_class_id: null,
  selected_car_id: null,
  max_drivers_per_car: 4,
  visibility: "open",
  status: "registration_open",
  source: "manual",
  invited_user_ids: [],
  manager_ids: [],
  race_id: null,
  created_at: "2026-12-01T00:00:00Z",
  updated_at: "2026-12-01T00:00:00Z",
};

const sandbox = {
  device: { id: DEVICE_ID },
  v3_normalized: { transportSessionId: "qa-session-1" },
  drivers: [{ name: "Vincent QA" }],
  lap_samples: Array.from({ length: 20 }, (_, index) => ({
    lap: index + 1,
    seconds: 117.2 + (index % 5) * 0.3,
    driver: "Vincent QA",
  })),
  pace: { fastest: 117.2, median: 117.7, count: 20 },
};

const capabilities = [{
  can_access: true,
  can_pair_own_device: true,
  can_ingest_own_device: true,
  can_manage_events: true,
  can_manage_devices: true,
  multi_user_realtime_enabled: false,
  simhub_ingest_enabled: true,
}];

function rpcFixture(name, now) {
  switch (name) {
    case "pitwall_my_devices_v2":
      return {
        devices: [{
          id: DEVICE_ID,
          name: "QA SimHub Rig",
          status: "active",
          last_seen_at: now,
          online: true,
          telemetry_received_at: now,
          fresh: true,
          session_key: "qa-session-1",
          track_name: "Circuit de Spa-Francorchamps",
          track_config: "Endurance",
          driver_name: "Vincent QA",
          session_state: "racing",
          shareable: true,
          shareable_reason: null,
          share_active: false,
          share_created_at: null,
          share_expires_at: null,
        }],
      };
    case "pitwall_owner_device_detail_v2":
    case "get_simhub_device_details":
      return deviceDetail(now);
    case "get_simhub_update_status":
    case "get_simhub_update_fleet":
      return [{ device_id: DEVICE_ID, installed: fleetRow(now).connector_version, minimum: null, recommended: null, required: false, available: false }];
    case "get_simhub_fleet":
      return [fleetRow(now)];
    case "pitwall_sandbox_v1":
      return sandbox;
    case "pitwall_personal_pit_visits_v1":
      return { available: false, reason: "no_completed_visit", sessionKey: "qa-session-1", visits: [], diagnostics: {} };
    case "endurance_current_capabilities":
      return capabilities;
    case "get_pitwall_teams":
      return [{ id: TEAM_ID, name: "3SM QA Team" }];
    case "get_pitwall_data":
      return {
        team: { id: TEAM_ID, name: "3SM QA Team", car_id: "car-qa-1", car_number: "3" },
        telemetry: {
          device_id: DEVICE_ID,
          session_id: "qa-session-1",
          sequence: 100,
          captured_at: now,
          received_at: now,
        },
        v3_normalized: v3(now),
        strategy: strategy(now),
        timeline: [],
        planned_stints: [],
        fuel_samples: Array.from({ length: 12 }, (_, index) => ({
          lap: 18 - index,
          used: 3.1 + (index % 3) * 0.02,
          lap_time: 117.5 + (index % 4) * 0.2,
          captured_at: now,
        })),
        tyre_samples: [],
        pit_loss: { pitLaneSeconds: 48.2, sampleCount: 3, source: "measured", lastStopAt: now },
        pit_lane_seconds: 48.2,
        pace_targets: [],
        context: null,
        access: "staff",
      };
    case "pitwall_fuel_learning_for_team_v1":
    case "pitwall_fuel_learning_v1":
    case "pitwall_tyre_estimate_v2":
    case "pitwall_tyre_estimate_v1":
      return null;
    case "tyre_coverage":
      return [];
    default:
      return null;
  }
}

async function fulfillJson(route, body) {
  await route.fulfill({
    status: 200,
    contentType: "application/json",
    headers: {
      "access-control-allow-origin": "*",
      "access-control-expose-headers": "content-range",
      "content-range": Array.isArray(body) ? `0-${Math.max(0, body.length - 1)}/${body.length}` : "0-0/1",
    },
    body: JSON.stringify(body),
  });
}

function tableFixture(table) {
  if (table === "endurance_events") return [eventRow];
  if (table === "user_roles") return [{ role: "super_admin" }, { role: "endurance_manager" }];
  if (table === "endurance_registrations") return [];
  if (table === "profiles") return [{ id: USER_ID, display_name: "Vincent QA", username: "Vincent QA" }];
  return [];
}

async function handleRest(route) {
  const url = new URL(route.request().url());
  const relative = url.pathname.replace(/^\/rest\/v1\//, "");
  if (relative.startsWith("rpc/")) {
    const name = relative.slice(4);
    return fulfillJson(route, rpcFixture(name, nowIso()));
  }
  return fulfillJson(route, tableFixture(relative.split("?")[0]));
}

const ROUTES = {
  personal: {
    id: "personal",
    label: "Mijn Pitwall",
    path: "/pitwall",
    marker: '[data-pitwall-personal="true"] .ptp-root[data-pitwall-test-premium="true"]',
    focusKind: "click",
    focusMarker: '[data-ptp-focus="true"]',
  },
  admin: {
    id: "admin",
    label: "Test-Pitwall (premium)",
    path: "/admin/pitwall-test?pitwallView=premium",
    marker: '.ptp-root[data-pitwall-test-premium="true"]',
    focusKind: "click",
    focusMarker: '[data-ptp-focus="true"]',
    beforeMarker: async (page) => {
      const row = page.getByRole("button", { name: /QA SimHub Rig/ }).first();
      await row.waitFor({ state: "visible", timeout: 60_000 });
      await row.click();
    },
  },
  classic: {
    id: "classic", label: "Test-Pitwall (klassiek)",
    path: "/admin/pitwall-test?pitwallView=classic",
    marker: '[data-pitwall-look="true"]',
    beforeMarker: page => ROUTES.admin.beforeMarker(page),
    focusKind: "unsupported",
  },
  endurance: {
    id: "endurance",
    label: "Endurance → race → Pitwall",
    path: `/endurance/races/${EVENT_ID}`,
    focusPath: `/endurance/races/${EVENT_ID}?tab=pitwall&pitwallFocus=1`,
    marker: '[data-pitwall="true"]',
    focusKind: "url",
    focusMarker: '[data-pitwall-focus="true"]',
    beforeMarker: async (page) => {
      const menu = page.locator("#race-workspace-menu");
      const tabButton = page.getByRole("button", { name: "Pitwall", exact: true }).first();
      await Promise.race([
        menu.waitFor({ state: "visible", timeout: 30_000 }),
        tabButton.waitFor({ state: "visible", timeout: 30_000 }),
      ]);
      if (await menu.isVisible().catch(() => false)) {
        await menu.selectOption("pitwall");
      } else {
        await tabButton.click();
      }
    },
  },
};

const VIEWPORTS = [
  { id: "desktop", width: 1440, height: 900 },
  { id: "smal", width: 390, height: 844 },
].filter((viewport) => !args.get("viewports") || args.get("viewports").split(",").includes(viewport.id));
const LANGS = ["nl", "en"].filter((lang) => !args.get("langs") || args.get("langs").split(",").includes(lang));

async function startVite() {
  process.env.VITE_SUPABASE_URL = SUPABASE_URL;
  process.env.VITE_SUPABASE_ANON_KEY = SUPABASE_ANON_KEY;
  const { createServer } = await import("vite");
  const react = (await import("@vitejs/plugin-react")).default;
  const { dropColorMixFallback } = await import(path.join(ROOT, "vite-plugin-drop-colormix-fallback.mjs"));
  const server = await createServer({
    root: ROOT,
    cacheDir: path.join(OUT, '.vite-cache'),
    envFile: false,
    configFile: false,
    logLevel: "error",
    plugins: [dropColorMixFallback(), react()],
    resolve: { alias: { "@": path.resolve(ROOT, "src") } },
    css: { postcss: path.resolve(ROOT, "postcss.config.js") },
    server: { host: "127.0.0.1", port: PORT, strictPort: true },
  });
  await server.listen();
  return server;
}

async function measureCell(browser, route, lang, viewport) {
  const context = await browser.newContext({
    serviceWorkers: 'block',
    viewport: { width: viewport.width, height: viewport.height },
    locale: lang === "en" ? "en-GB" : "nl-NL",
    deviceScaleFactor: 1,
  });
  await context.addInitScript(({ sessionValue, language }) => {
    localStorage.setItem("sb-127-auth-token", sessionValue);
    localStorage.setItem("3sm-language", language);
    localStorage.setItem("3sm.pitwall-test.view.v1", "premium");
  }, { sessionValue: JSON.stringify(session), language: lang });

  await context.route('**/*', route => new URL(route.request().url()).origin === BASE ? route.continue() : route.abort());
  await context.routeWebSocket(/.*/, ws => new URL(ws.url()).host === new URL(BASE).host ? ws.connectToServer() : ws.close());
  const page = await context.newPage();
  const dataRequests = [];
  const allRequests = [];
  const failed = [];
  const consoleErrors = [];
  page.on("request", (request) => {
    const url = request.url();
    allRequests.push(url);
    if (/\/rest\/v1\/|\/auth\/v1\//.test(url)) dataRequests.push(url);
  });
  page.on("requestfailed", (request) => {
    failed.push({ url: request.url(), error: request.failure()?.errorText ?? "unknown" });
  });
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  let mode = "live";
  let releaseTeam;
  const teamWait = new Promise(resolve => { releaseTeam = resolve; });
  let stamp = nowIso();
  await page.route("**/rest/v1/**", request => {
    const name = new URL(request.request().url()).pathname.split("/").pop();
    if (args.has("transitions") && name === "get_pitwall_teams") {
      return fulfillJson(request, [...rpcFixture(name, nowIso()),{id:"qa-second",name:"QA Tweede team"}]);
    }
    if (name === "get_pitwall_data" && request.request().postDataJSON()?.p_team_id === "qa-second") {
      return teamWait.then(() => {
        const other = rpcFixture(name, nowIso());
        other.team = {...other.team,id:"qa-second",name:"QA Tweede team",car_id:"qa-other-car"};
        other.strategy = {...other.strategy,team_id:"qa-second",strategy_status:"low_sample",valid_fuel_sample_count:1,current_fuel_litres:31};
        other.v3_normalized.identity = {...other.v3_normalized.identity,carId:"qa-other-car",currentDriverId:"driver-qa-2",currentDriverName:"QA Tweede rijder"};
        // A new team without an estimate must not inherit either prior.
        other.v3_normalized.fuel = {fuelLitres:31, fuelCapacityLitres:90};
        Object.assign(other.strategy, {fuel_per_lap_litres:null, race_fuel_per_lap_litres:null, fuel_laps_remaining:null});
        other.v3_normalized.opponents=[];
        other.v3_normalized.transportSessionId = other.telemetry.session_id = "other";
        other.fuel_samples = [];
        return fulfillJson(request,other);
      });
    }
    if (["get_pitwall_data","pitwall_owner_device_detail_v2","get_simhub_device_details"].includes(name)) {
      if (mode === "failure") return request.fulfill({status:403,headers:{"access-control-allow-origin":"*"},json:{message:"QA denied"}});
      if (mode === "live") stamp = nowIso();
      const data = rpcFixture(name, stamp);
      if (args.has("transitions") && name === "get_pitwall_data") {
        data.strategy.fuel_laps_remaining = 1.2;
      }
      return fulfillJson(request, data);
    }
    if (route.id === "personal" && new URL(request.request().url()).pathname === "/rest/v1/user_roles") return fulfillJson(request, []);
    return handleRest(request);
  });
  await page.route("**/auth/v1/**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith("/user")) return fulfillJson(route, session.user);
    return fulfillJson(route, {});
  });

  const cell = {
    route: route.id,
    label: route.label,
    lang,
    viewport: viewport.id,
    width: viewport.width,
    height: viewport.height,
    url: new URL(route.path, BASE).toString(),
    measuredAt: nowIso(),
    ok: false,
    requests: {},
    timing: {},
    layout: {},
    errors: [],
    screenshots: {},
  };

  try {
    const startedAt = Date.now();
    await page.goto(cell.url, { waitUntil: "domcontentloaded", timeout: 90_000 });
    if (route.beforeMarker) await route.beforeMarker(page);
    const marker = page.locator(route.marker).first();
    if (route.id === "classic") await page.locator("[data-pitwall-test-controls] button").first().click();
    await marker.waitFor({ state: "visible", timeout: 75_000 });
    const firstVisiblePanelMs = Math.round(await page.evaluate(() => performance.now()));
    if (route.id === "endurance") {
      await Promise.race([
        page.getByText("Pitwall laden mislukt").waitFor({ state: "visible", timeout: 15_000 }),
        page.locator('[data-pitwall-decision-band="true"]').waitFor({ state: "visible", timeout: 15_000 }),
      ]).catch(() => {});
    }
    // Synthetic scenario: first visible, actionable decision, not just the shell.
    const expectedCall = lang === "en" ? /PIT IN 16 LAPS\b/i : /PIT OVER 16 RONDES\b/i;
    const usable = page.locator("[data-pitwall-decision-band]").filter({hasText: expectedCall}).first();
    await usable.waitFor({state:"visible", timeout: 8000});
    const firstUsableMs = Math.round(await page.evaluate(() => performance.now()));
    await page.waitForTimeout(route.id === "endurance" ? 600 : 400);

    const normal = await page.evaluate(({ markerSelector }) => {
      const root = document.querySelector(markerSelector);
      const decision = document.querySelector("[data-pitwall-decision-band]");
      const nav = performance.getEntriesByType("navigation")[0];
      const rect = decision?.getBoundingClientRect() ?? null;
      const inViewport = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        return r.bottom > 0 && r.top < window.innerHeight && r.right > 0 && r.left < window.innerWidth;
      };
      const visibleText = (root?.innerText ?? "").replace(/\s+/g, " ").trim();
      return {
        docLang: document.documentElement.lang,
        markerVisible: Boolean(root && root.getBoundingClientRect().height > 0),
        markerInViewport: inViewport(root),
        decisionInViewport: inViewport(decision),
        panels: document.querySelectorAll("[data-ptp-panel], [data-pitwall-row=panels] > *").length,
        decisionText: (decision?.innerText ?? "").replace(/\s+/g, " ").trim().slice(0, 400),
        decisionRect: rect ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : null,
        decisionClipped: Boolean(decision && decision.scrollWidth > decision.clientWidth + 2),
        decisionBandPresent: Boolean(decision),
        blockedMessage: /Pitwall laden mislukt|Geen pitwall-data beschikbaar/i.test(visibleText),
        docScrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        horizontalOverflow: document.documentElement.scrollWidth - window.innerWidth,
        firstText: visibleText.slice(0, 500),
        perf: {
          nowMs: performance.now(),
          navigationStart: nav?.startTime ?? 0,
          domContentLoadedMs: nav?.domContentLoadedEventEnd ?? null,
          loadEventMs: nav?.loadEventEnd ?? null,
        },
      };
    }, { markerSelector: route.marker });

    cell.requests = {
      data: dataRequests.length,
      totalHttp: allRequests.length,
      windowMs: Date.now() - startedAt,
      dataPerSecond: Number((dataRequests.length / Math.max(0.001, (Date.now() - startedAt) / 1000)).toFixed(2)),
      dataEndpoints: [...new Set(dataRequests.map((url) => {
        const parsed = new URL(url);
        return parsed.pathname.replace(/^\/rest\/v1\//, "").startsWith("rpc/")
          ? `rpc/${parsed.pathname.split("/").pop()}`
          : parsed.pathname.replace(/^\/rest\/v1\//, "").split("?")[0];
      }))],
    };
    cell.timing = {
      proxy: "navigatiestart → eerste zichtbare Pitwall-paneel (performance.now; devserver + compilatie inbegrepen)",
      firstUsableMs,
      firstVisiblePanelMs,
      domContentLoadedMs: normal.perf.domContentLoadedMs == null ? null : Math.round(normal.perf.domContentLoadedMs),
      loadEventMs: normal.perf.loadEventMs == null ? null : Math.round(normal.perf.loadEventMs),
    };
    cell.layout.normal = normal;
    cell.blocker = normal.blockedMessage
      ? (route.id === "endurance"
        ? "Endurance-pitwall toont 'Pitwall laden mislukt'; geen get_pitwall_data/teams-verzoek waargenomen."
        : "Pitwall toont een expliciete geblokkeerde/geen-actuele-adviesstatus.")
      : null;
    cell.screenshots.normal = path.join(OUT, `${route.id}-${lang}-${viewport.id}-normal.png`);
    await page.screenshot({ path: cell.screenshots.normal, fullPage: false });

    if (args.has("transitions")) {
      const band = page.locator("[data-pitwall-decision-band]").first();
      const stale = [];
      const record = async (label, text) => {
        if (label === 'delayed') await band.waitFor({state:'detached',timeout:5000});
        await page.getByText(text).first().waitFor({state:"visible",timeout:label === 'delayed' ? 1000 : 14000});
        const decision = await band.count() ? await band.innerText() : null;
        const fuel = await page.locator('[data-pitwall-slot="fuel"]').first().innerText();
        cell.transitions.push({label,decision,fuel});
        if (decision !== null || /PIT IN \d|PIT THIS LAP|PIT OVER|PIT DEZE RONDE|55[.,]4|voldoende tot/i.test(fuel)) stale.push(label);
      };
      cell.transitions = [];
      const fuelPanel = page.locator('[data-pitwall-slot="fuel"]').first();
      cell.liveFuel = await fuelPanel.innerText();
      if (/Alleen tankinhoud|Onvoldoende data|124[.,]8|Verbruik\s+3[.,]120|Tanken/i.test(cell.liveFuel)) throw Error("Legacy fuel model");
      if (route.id === "endurance") {
        const summary = page.locator('[data-pitwall-more] summary');
        await summary.click();
        cell.analysis = await page.locator('[data-pitwall-extra]').innerText();
        await summary.click();
        if (/PIT THIS LAP|PIT IN \d|PIT DEZE RONDE|PIT OVER|\+72|Banden\s+wisselen/i.test(cell.analysis)) throw Error("Secondary instruction");
      }
      const englishStatus = route.id === 'admin' && lang === 'en';
      mode = "failure";
      await record("error", englishStatus ? /Connection interrupted/ : /Verbinding onderbroken/);
      mode = "frozen";
      await record("same capture", englishStatus ? /Waiting for a new measurement/ : /Wachten op een nieuwe meting/);
      mode = "live";
      await usable.waitFor({state:"visible",timeout:5000});
      mode = "frozen";
      // Capture expiry removes the action before receipt expiry clears lap time.
      await record("delayed", route.id === 'classic' ? /Telemetrie vertraagd/ : /1:57\.700/);
      await record("stale", englishStatus ? /No current telemetry — no advice/ : /Geen actuele telemetrie — geen advies/);
      mode = "live";
      await usable.waitFor({state:"visible",timeout:5000});
      cell.recovered = true;
      if (route.id === "endurance") {
        const dashboard = page.locator('[data-pitwall="true"]').first();
        const select = name => dashboard.getByRole("button", {name,exact:true}).click();
        await select("QA Tweede team");
        const pending = await dashboard.innerText();
        releaseTeam();
        if (/Vincent QA|PIT IN \d|PIT OVER|55[.,]4|1:57[.,]700/i.test(pending)) throw Error("Previous team during handoff");
        await dashboard.getByText(/QA Tweede rijder/i).first().waitFor({state:"visible",timeout:5000});
        if (await band.count()) throw Error('Unexpected advice without a fuel estimate');
        const current = await dashboard.innerText();
        if (!/LIVE/.test(current) || !/QA Tweede rijder/i.test(current) || /Vincent QA|55[.,]4/i.test(current)) throw Error("Wrong second team or low sample status");
        const fuel = await fuelPanel.innerText();
        if (/17[.,]7|124[.,]8|3[.,]120/.test(fuel) || !/31[.,]0L/.test(fuel)) throw Error("Stale team fuel");
        cell.handoff = {pending:pending.slice(0,350),current:current.slice(0,350),fuel};
        await select("3SM QA Team");
        await usable.waitFor({state:"visible",timeout:5000});
      }
      if (stale.length) throw Error(`Advice or fuel still displayed: ${stale.join(', ')}`);
    }
    if (route.focusKind === "unsupported") {
      cell.focusUnsupported = true; // focusActive = premium && focusOn
      cell.errors = {failed, consoleErrors};
      cell.ok = normal.markerVisible && normal.panels > 0 && normal.decisionBandPresent && Boolean(normal.decisionText) &&
        !normal.blockedMessage && cell.requests.dataEndpoints.includes("rpc/get_simhub_device_details");
      return cell;
    }
    const beforeFocusRequests = dataRequests.length;
    if (route.focusKind === "click") {
      const focusButton = page.locator('[data-pitwall-focus-entry="true"]').first();
      await focusButton.waitFor({ state: "visible", timeout: 20_000 });
      await focusButton.click();
      await page.locator(route.focusMarker).first().waitFor({ state: "visible", timeout: 20_000 });
    } else {
      await page.evaluate(({ focusUrl }) => {
        history.pushState({}, "", focusUrl);
        window.dispatchEvent(new PopStateEvent("popstate"));
      }, { focusUrl: route.focusPath });
      await page.locator(route.focusMarker).first().waitFor({ state: "visible", timeout: 30_000 });
    }
    await page.waitForTimeout(300);

    const focus = await page.evaluate(({ markerSelector }) => {
      const root = document.querySelector(markerSelector);
      const container = document.querySelector('[data-pitwall-focus="true"], [data-ptp-focus="true"]');
      const decision = document.querySelector("[data-pitwall-decision-band]");
      const visibleText = (container?.innerText ?? "").replace(/\s+/g, " ").trim();
      const rect = decision?.getBoundingClientRect() ?? null;
      return {
        markerVisible: Boolean(root && root.getBoundingClientRect().height > 0),
        focusAttrPresent: Boolean(container),
        decisionText: (decision?.innerText ?? "").replace(/\s+/g, " ").trim().slice(0, 400),
        decisionRect: rect ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : null,
        decisionClipped: Boolean(decision && decision.scrollWidth > decision.clientWidth + 2),
        decisionBandPresent: Boolean(decision),
        docScrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        horizontalOverflow: document.documentElement.scrollWidth - window.innerWidth,
        firstText: visibleText.slice(0, 500),
      };
    }, { markerSelector: route.marker });
    cell.layout.focus = focus;
    cell.requests.focusExtraData = dataRequests.length - beforeFocusRequests;
    cell.screenshots.focus = path.join(OUT, `${route.id}-${lang}-${viewport.id}-focus.png`);
    await page.screenshot({ path: cell.screenshots.focus, fullPage: false });

    cell.errors = { failed, consoleErrors };
    const endpoints = {
      personal: ["pitwall_owner_device_detail_v2"],
      admin: ["get_simhub_device_details"],
      endurance: ["get_pitwall_teams", "get_pitwall_data"],
    };
    cell.ok = !cell.blocker && focus.focusAttrPresent && normal.panels > 0 &&
      [normal, focus].every(view => view.markerVisible && view.decisionRect?.height > 0 && expectedCall.test(view.decisionText)) &&
      endpoints[route.id].every(name => cell.requests.dataEndpoints.includes(`rpc/${name}`));
  } catch (error) {
    cell.errors.push(`meting mislukt: ${error instanceof Error ? error.message : String(error)}`);
    cell.requests = {
      data: dataRequests.length,
      totalHttp: allRequests.length,
      dataEndpoints: dataRequests.map((url) => new URL(url).pathname + new URL(url).search),
    };
    try {
      cell.pageText = (await page.locator("body").innerText()).replace(/\s+/g, " ").trim().slice(0, 1200);
    } catch { /* pagina kan al gesloten zijn */ }
    cell.errors = { failed, consoleErrors, fatal: String(error), dataEndpoints: cell.requests.dataEndpoints };
    try {
      cell.screenshots.failure = path.join(OUT, `${route.id}-${lang}-${viewport.id}-failure.png`);
      await page.screenshot({ path: cell.screenshots.failure, fullPage: false });
    } catch { /* pagina kon al gesloten zijn */ }
  } finally {
    await context.close();
  }
  return cell;
}

function summarize(cells) {
  const lines = [];
  lines.push("# Pitwall fase 0 — lokale browsernulmeting");
  lines.push("");
  lines.push(`Gemeten: ${new Date().toISOString()}`);
  lines.push(`Basis-SHA: \`${process.env.PITWALL_BASE_SHA || "zie commit"}\``);
  lines.push("");
  lines.push("Proxy: **navigatiestart → eerste zichtbare Pitwall-paneel** (`performance.now()`).");
  lines.push("Dit is geen React-profilermeting; de Vite-devserver en compilatie zitten erin.");
  lines.push("Dataverzoeken = `/rest/v1/*` + `/auth/v1/*`; `totaal HTTP` bevat ook dev-modules.");
  lines.push("");
  lines.push("| route | taal | beeld | dataverzoeken | totaal HTTP | eerste paneel (ms) | overflow (px) | focus overflow | panelen | in beeld (paneel/beslissing) | status |");
  lines.push("|---|---|---|---:|---:|---:|---:|---:|---:|---|---|");
  for (const cell of cells) {
    const normal = cell.layout?.normal ?? {};
    const focus = cell.layout?.focus ?? {};
    lines.push(
      `| ${cell.route} | ${cell.lang} | ${cell.viewport} | ${cell.requests?.data ?? "—"} | ${cell.requests?.totalHttp ?? "—"} | ${cell.timing?.firstVisiblePanelMs ?? "—"} | ${normal.horizontalOverflow ?? "—"} | ${focus.horizontalOverflow ?? "—"} | ${normal.panels ?? "—"} | ${normal.markerInViewport ? "ja" : "nee"}/${normal.decisionInViewport ? "ja" : "nee"} | ${cell.ok ? (cell.blocker ? "gemeten · geblokkeerd" : "OK") : "FAIL"} |`,
    );
  }
  lines.push("");
  lines.push("‘Eerste paneel’ is de eerste render van het Pitwall-root, niet per se binnen de eerste viewport; de kolom ‘in beeld’ laat dat zien.");
  lines.push("");
  const languagePairs = [];
  for (const route of new Set(cells.map((cell) => cell.route))) {
    for (const viewport of new Set(cells.map((cell) => cell.viewport))) {
      const nl = cells.find((cell) => cell.route === route && cell.viewport === viewport && cell.lang === "nl");
      const en = cells.find((cell) => cell.route === route && cell.viewport === viewport && cell.lang === "en");
      if (nl?.layout?.normal?.firstText && en?.layout?.normal?.firstText) {
        languagePairs.push({ route, viewport, same: nl.layout.normal.firstText === en.layout.normal.firstText });
      }
    }
  }
  if (languagePairs.length) {
    lines.push("## Taalverschil NL/EN");
    lines.push("");
    for (const pair of languagePairs) {
      lines.push(`- ${pair.route} · ${pair.viewport}: ${pair.same ? "identieke zichtbare tekst (geen EN-vertaling in dit paneel)" : "tekst verschilt"}`);
    }
    lines.push("");
  }
  const blockers = [...new Set(cells.map((cell) => cell.blocker).filter(Boolean))];
  if (blockers.length) {
    lines.push("## Blokkers in de nulmeting");
    lines.push("");
    for (const blocker of blockers) lines.push(`- ${blocker}`);
    lines.push("");
    lines.push("Deze blokkade is een bestaand gedrag op de gemeten SHA, geen testfout. De route is wel gerenderd en gemeten; er is geen live advies gefabriceerd.");
    lines.push("");
  }
  lines.push("## Eerste zichtbare tekst (normaal, ingekort)");
  lines.push("");
  for (const cell of cells) {
    lines.push(`### ${cell.route} · ${cell.lang} · ${cell.viewport} — ${cell.ok ? "OK" : "FAIL"}`);
    lines.push("```text");
    lines.push((cell.layout?.normal?.firstText || cell.errors?.fatal || "geen tekst").slice(0, 380));
    lines.push("```");
    if (cell.layout?.normal?.decisionText) {
      lines.push(`Beslissingsband: \`${cell.layout.normal.decisionText.slice(0, 220)}\``);
    }
    if (cell.layout?.focus?.firstText) {
      lines.push(`Focus: \`${cell.layout.focus.firstText.slice(0, 220)}\``);
    }
    const errs = cell.errors?.fatal ? [cell.errors.fatal] : [...(cell.errors?.consoleErrors ?? [])];
    if (errs.length) lines.push(`Fouten: ${errs.slice(0, 3).join(" | ")}`);
    lines.push("");
  }
  return lines.join("\n");
}

async function main() {
  await mkdir(OUT, { recursive: true });
  const server = await startVite();
  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  const started = Date.now();
  const cells = [];
  try {
    for (const route of Object.values(ROUTES)) {
      if (!ONLY.has(route.id)) continue;
      for (const viewport of VIEWPORTS) {
        for (const lang of LANGS) {
          process.stdout.write(`meet ${route.id} ${lang} ${viewport.id} … `);
          const cell = await measureCell(browser, route, lang, viewport);
          cells.push(cell);
          console.log(cell.ok ? `OK (${cell.timing.firstVisiblePanelMs} ms)` : "FAIL");
        }
      }
    }
  } finally {
    await browser.close();
    await server.close();
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const jsonPath = path.join(OUT, `pitwall-nulmeting-${stamp}.json`);
  const mdPath = path.join(OUT, `pitwall-nulmeting-${stamp}.md`);
  await writeFile(jsonPath, JSON.stringify({
    base: BASE,
    sha: process.env.PITWALL_BASE_SHA ?? null,
    generatedAt: new Date().toISOString(),
    durationMs: Date.now() - started,
    chrome: CHROME,
    viewports: VIEWPORTS,
    langs: LANGS,
    cells,
  }, null, 2));
  await writeFile(mdPath, summarize(cells));
  console.log(`\nBewijs: ${jsonPath}\nSamenvatting: ${mdPath}`);
  const failures = cells.filter((cell) => !cell.ok).length;
  console.log(`${cells.length - failures}/${cells.length} metingen geslaagd.`);
  if (failures) process.exitCode = 1;
}

// Shared, local-only transport fixtures for the continuous race rehearsal.
export { main, BASE, CHROME, ROUTES, eventRow, session, startVite, rpcFixture, handleRest, fulfillJson };

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch((error) => {
  console.error(error);
  process.exit(1);
});