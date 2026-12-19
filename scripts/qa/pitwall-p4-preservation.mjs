#!/usr/bin/env node
/**
 * Fase 4 behoudscontrole — onafhankelijke browsermeting met Playwright.
 *
 * Meet op een ONGEWIJZIGDE checkout de echte DOM van alle lokale Pitwall-routes:
 *   - /pitwall                          (persoonlijk, premium)
 *   - /admin/pitwall-test?pitwallView=premium
 *   - /admin/pitwall-test?pitwallView=classic
 *   - /endurance/races/:id?tab=pitwall
 *   - /pitwall/shared#t=<token>         (publieke meekijkstand, read-only)
 *
 * Dezelfde synthetische Supabase-antwoorden worden alleen in de browser
 * onderschept. De fixture bevat drie auto's met positie en drie bewezen
 * sectoren per auto (verified/provisional), zodat kaartmarkers, kleuren,
 * sectortijden/statussen en timing echt in de DOM staan en meetbaar zijn.
 *
 * Output: reproduceerbare JSON + Markdown + screenshots buiten de repo.
 * Geen build, geen appwijziging, geen productie, geen secrets.
 *
 * Gebruik (vanaf de repo-root):
 *   LD_LIBRARY_PATH=$HOME/blibs/x/usr/lib/x86_64-linux-gnu \
 *   node scripts/qa/pitwall-p4-preservation.mjs --phase before --port 5342
 *
 * Later identiek hermeten:
 *   ... --phase after --port 5342 --compare /pad/naar/before/pitwall-p4-before-<sha>.json
 */
import { chromium } from "playwright";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { execSync } from "node:child_process";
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

const PHASE = args.get("phase") || "before";
const OUT = path.resolve(args.get("out") || path.join("/home/hermes/.hermes/plans/pitwall-fd89/p4", PHASE));
const ONLY = new Set((args.get("routes") || "personal,admin,classic,endurance,share").split(",").filter(Boolean));
const PORT = Number(args.get("port") || 5342);
const BASE = `http://127.0.0.1:${PORT}`;
const SUPABASE_URL = "http://127.0.0.1:54321";
const SUPABASE_ANON_KEY = "local-qa-anon-key-not-a-secret";
const USER_ID = "11111111-1111-4111-8111-111111111111";
const DEVICE_ID = "device-qa-0001";
const EVENT_ID = "event-qa-0001";
const TEAM_ID = "team-qa-0001";
const SHARE_TOKEN = "a".repeat(64);
const CHROME =
  process.env.PITWALL_CHROME ||
  path.join(
    process.env.HOME ?? "",
    ".cache/ms-playwright/chromium_headless_shell-1248/chrome-headless-shell-linux64/chrome-headless-shell",
  );

const nowIso = () => new Date().toISOString();
const laterIso = (seconds) => new Date(Date.now() + seconds * 1000).toISOString();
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

// Bewezen fixture: drie auto's, drie sectoren, som van sectoren == rondetijd.
const SECTOR_CARS = [
  {
    id: "car-111111111111",
    driverName: "Leader QA",
    carNumber: "1",
    position: 1,
    classPosition: 1,
    lap: 19,
    lapDistancePct: 0.6,
    lastLapSeconds: 117.0,
    bestLapSeconds: 116.8,
    sectors: [31.1, 42.4, 43.5],
    bestSectors: [31.1, 42.4, 43.5],
    bestLapSectors: [31.0, 42.3, 43.5],
    references: [31.2, 42.5, 43.6],
    statuses: ["verified", "verified", "verified"],
  },
  {
    id: "car-222222222222",
    driverName: "Vincent QA",
    carNumber: "3",
    position: 2,
    classPosition: 2,
    lap: 18,
    lapDistancePct: 0.42,
    lastLapSeconds: 117.7,
    bestLapSeconds: 117.2,
    sectors: [31.482, 42.763, 43.455],
    bestSectors: [31.482, 42.763, 43.455],
    bestLapSectors: [31.3, 42.6, 43.3],
    references: [31.5, 42.8, 43.5],
    statuses: ["verified", "verified", "verified"],
    isPlayer: true,
  },
  {
    id: "car-333333333333",
    driverName: "Rival QA",
    carNumber: "4",
    position: 3,
    classPosition: 3,
    lap: 18,
    lapDistancePct: 0.2,
    lastLapSeconds: 118.4,
    bestLapSeconds: 118.1,
    sectors: [31.6, 42.9, 43.9],
    bestSectors: [31.6, 42.9, 43.9],
    bestLapSectors: [31.5, 42.8, 43.8],
    references: [31.7, 43.0, 44.0],
    statuses: ["verified", "provisional", "verified"],
  },
];

const sectorUpdates = (car) => car.sectors.map((seconds, index) => ({
  id: car.id,
  lap: car.lap,
  sectorIndex: index,
  sectorCount: 3,
  seconds: car.statuses[index] === "invalidated" ? null : seconds,
  completedSessionTimeSeconds: 1040 + index * 40,
  observedSessionTimeSeconds: 1199,
  revision: car.lap * 10 + index + 1,
  status: car.statuses[index],
  referenceSeconds: car.references[index],
}));

const paceCar = (car) => ({
  id: car.id,
  metrics: {
    id: car.id,
    observedSessionTimeSeconds: 1199,
    lastLapSeconds: car.lastLapSeconds,
    bestLapSeconds: car.bestLapSeconds,
    lastLapSectorSeconds: car.sectors,
    bestLapSectorSeconds: car.bestLapSectors,
    bestSectorSeconds: car.bestSectors,
    bestLapDeltaToFieldBestSeconds: 0,
    bestLapDeltaToPlayerSeconds: 0,
    lapValid: true,
    lapHighPrecision: 1,
    trackPositionPercentRaw: car.lapDistancePct * 100,
    sectorMismatchCount: 0,
    sectorCount: 3,
    sectorLap: car.lap,
    sectorSource: "measured",
    sectorErrorSeconds: 0.001,
    bestSectorSource: "measured",
    bestSectorErrorSeconds: 0.001,
    sectorDiagnostic: {
      source: "measured",
      count: 3,
      sumSeconds: car.lastLapSeconds,
      reportedSeconds: car.lastLapSeconds,
      errorSeconds: 0,
      reason: "valid",
    },
  },
  laps: Array.from({ length: 6 }, (_, index) => ({
    id: car.id,
    lap: car.lap - 5 + index,
    seconds: car.lastLapSeconds + (index % 3) * 0.2,
    observedSessionTimeSeconds: 1100 + index * 20,
    quality: "sampled",
    observationId: `qa-obs-${car.carNumber}-${index}`,
  })),
  traces: [],
  sectors: sectorUpdates(car),
  sectorBests: car.bestSectors.map((seconds, sectorIndex) => ({
    sectorIndex,
    lap: car.lap,
    seconds,
  })),
});

const paceHistory = (now) => ({
  schemaRevision: 1,
  observedSessionId: "qa-session-1",
  segmentId: "qa-segment-1",
  transportSessionId: "qa-session-1",
  updatedAt: now,
  cars: SECTOR_CARS.map(paceCar),
});

const v3 = (now) => ({
  capturedAt: now,
  transportSessionId: "qa-session-1",
  paceHistory: paceHistory(now),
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
    sector3Seconds: 43.455,
    tyreDataMode: "last_available",
    pressureUnit: "psi",
    temperatureUnit: "C",
    frontLeft: { wearPercent: 88, temperature: 84, pressure: 26 },
    frontRight: { wearPercent: 86, temperature: 85, pressure: 26 },
    rearLeft: { wearPercent: 91, temperature: 80, pressure: 25 },
    rearRight: { wearPercent: 90, temperature: 81, pressure: 25 },
  },
  opponents: SECTOR_CARS.map((car) => ({
    id: car.id,
    driverName: car.driverName,
    teamName: car.isPlayer ? "3SM QA Team" : `Team ${car.carNumber}`,
    carName: car.isPlayer ? "Porsche 911 GT3 R" : car.carNumber === "1" ? "Porsche 911 GT3 R" : "Ferrari 296 GT3",
    carNumber: car.carNumber,
    position: car.position,
    classPosition: car.classPosition,
    carClass: "GT3",
    irating: 2200 - car.position * 100,
    safetyRating: 3.5,
    licenseClass: "A",
    lap: car.lap,
    lapDistancePct: car.lapDistancePct,
    connected: true,
    isPlayer: Boolean(car.isPlayer),
    lastLapSeconds: car.lastLapSeconds,
    bestLapSeconds: car.bestLapSeconds,
    gapToLeaderSeconds: car.position === 1 ? 0 : car.position * 2.1,
    gapToPlayerSeconds: (car.position - 2) * 2.1,
    inPit: false,
  })),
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

const sharedSnapshot = (now) => {
  const base = v3(now);
  const { paceHistory: _drop, transportSessionId: _dropSession, ...publicV3 } = base;
  return {
    ok: true,
    created_at: now,
    expires_at: laterIso(4 * 3600),
    updated_at: now,
    circuit: { trackId: 42, name: "Circuit de Spa-Francorchamps", config: "Endurance" },
    track: { name: "Circuit de Spa-Francorchamps", config: "Endurance" },
    session: { driver: "Vincent QA", car: "Porsche 911 GT3 R", state: "racing" },
    v3: publicV3,
    sectors: {
      available: true,
      reason: null,
      sectorCount: 3,
      cars: SECTOR_CARS.map((car) => ({
        id: car.id,
        sectorCount: 3,
        sectors: sectorUpdates(car).map(({ id: _dropId, ...entry }) => entry),
        sectorBests: car.bestSectors.map((seconds, sectorIndex) => ({ sectorIndex, lap: car.lap, seconds })),
        metrics: paceCar(car).metrics,
      })),
    },
    laps: Array.from({ length: 20 }, (_, index) => ({ lap: index + 1, seconds: 117.2 + (index % 5) * 0.3 })),
    pace: { fastest: 117.2, median: 117.7, count: 20 },
  };
};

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
    case "pitwall_shared_snapshot_v2":
      return sharedSnapshot(now);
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

const selectClassic = async (page) => {
  const row = page.getByRole("button", { name: /QA SimHub Rig/ }).first();
  await row.waitFor({ state: "attached", timeout: 60_000 });
  const clicked = await page.evaluate(() => {
    const candidates = [...document.querySelectorAll('button.ptp-device, button')].filter((el) =>
      /QA SimHub Rig/.test(el.getAttribute("title") || "") || /QA SimHub Rig/.test(el.textContent || ""),
    );
    const target = candidates.find((el) => !el.disabled) || null;
    if (!target) return false;
    target.click();
    return true;
  });
  if (!clicked) throw new Error("apparaatrij QA SimHub Rig niet gevonden");
};

const selectEndurancePitwall = async (page) => {
  const menu = page.locator("#race-workspace-menu");
  const tabButton = page.getByRole("button", { name: "Pitwall", exact: true }).first();
  await Promise.race([
    menu.waitFor({ state: "visible", timeout: 30_000 }),
    tabButton.waitFor({ state: "visible", timeout: 30_000 }),
  ]);
  if (await menu.isVisible().catch(() => false)) await menu.selectOption("pitwall");
  else await tabButton.click();
};

const ROUTES = {
  personal: {
    id: "personal",
    label: "Mijn Pitwall",
    path: "/pitwall",
    marker: '[data-pitwall-personal="true"] .ptp-root[data-pitwall-test-premium="true"]',
    focusKind: "click",
    focusMarker: '[data-ptp-focus="true"]',
    expectedPanels: 5,
    expectedExtra: true,
  },
  admin: {
    id: "admin",
    label: "Test-Pitwall (premium)",
    path: "/admin/pitwall-test?pitwallView=premium",
    marker: '.ptp-root[data-pitwall-test-premium="true"]',
    focusKind: "click",
    focusMarker: '[data-ptp-focus="true"]',
    beforeMarker: selectClassic,
    expectedPanels: 5,
    expectedExtra: true,
  },
  classic: {
    id: "classic",
    label: "Test-Pitwall (klassiek)",
    path: "/admin/pitwall-test?pitwallView=classic",
    marker: '[data-pitwall-look="true"]',
    beforeMarker: selectClassic,
    focusKind: "unsupported",
    expectedPanels: 4,
    expectedExtra: true,
  },
  endurance: {
    id: "endurance",
    label: "Endurance → race → Pitwall",
    path: `/endurance/races/${EVENT_ID}`,
    focusPath: `/endurance/races/${EVENT_ID}?tab=pitwall&pitwallFocus=1`,
    marker: '[data-pitwall="true"]',
    focusKind: "url",
    focusMarker: '[data-pitwall-focus="true"]',
    beforeMarker: selectEndurancePitwall,
    expectedPanels: 4,
    expectedExtra: true,
  },
  share: {
    id: "share",
    label: "Gedeelde Pitwall (read-only)",
    path: `/pitwall/shared#t=${SHARE_TOKEN}`,
    marker: '[data-pitwall-personal="true"] .ptp-root[data-pitwall-test-premium="true"]',
    focusKind: "click",
    focusMarker: '[data-ptp-focus="true"]',
    expectedPanels: 4,
    expectedExtra: false,
  },
};

const ALL_VIEWPORTS = [
  { id: "768", width: 768, height: 900, deviceScaleFactor: 1 },
  { id: "1280", width: 1280, height: 900, deviceScaleFactor: 1 },
  { id: "1920", width: 1920, height: 1080, deviceScaleFactor: 1 },
  { id: "1280-zoom125", width: 1024, height: 720, deviceScaleFactor: 1.25, note: "1280 fysiek @125% browserzoom (CSS-viewport 1024x720)" },
];
const VIEWPORTS = ALL_VIEWPORTS.filter((viewport) => !args.get("viewports") || args.get("viewports").split(",").includes(viewport.id));
const LANGS = ["nl"].filter((lang) => !args.get("langs") || args.get("langs").split(",").includes(lang));

const EXPECTED = {
  trackId: 42,
  trackName: "Circuit de Spa-Francorchamps",
  sectorCount: 3,
  carNumbers: SECTOR_CARS.map((car) => car.carNumber),
  drivers: SECTOR_CARS.map((car) => car.driverName),
  markerFills: { "1": "#38bdf8", "3": "#fb923c", "4": "#38bdf8" },
  sectors: SECTOR_CARS.map((car) => ({
    carNumber: car.carNumber,
    lap: car.lap,
    seconds: car.sectors,
    statuses: car.statuses,
    lastLapSeconds: car.lastLapSeconds,
    bestLapSeconds: car.bestLapSeconds,
  })),
};

async function startVite() {
  process.env.VITE_SUPABASE_URL = SUPABASE_URL;
  process.env.VITE_SUPABASE_ANON_KEY = SUPABASE_ANON_KEY;
  const { createServer } = await import("vite");
  const react = (await import("@vitejs/plugin-react")).default;
  const { dropColorMixFallback } = await import(path.join(ROOT, "vite-plugin-drop-colormix-fallback.mjs"));
  const server = await createServer({
    root: ROOT,
    cacheDir: path.join(process.env.TMPDIR || ROOT, "pitwall-preservation-vite"),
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

async function collectDom(page, markerSelector) {
  return page.evaluate(({ markerSelector }) => {
    const root = document.querySelector(markerSelector) || document.body;
    const norm = (value) => (value || "").replace(/\s+/g, " ").trim();
    const r2 = (value) => Math.round(value * 10) / 10;
    const box = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r2(r.x), y: r2(r.y), width: r2(r.width), height: r2(r.height) };
    };
    const inViewport = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      return cs.display !== "none" && cs.visibility !== "hidden" && r.width > 0 && r.height > 0 &&
        r.bottom > 0 && r.top < window.innerHeight && r.right > 0 && r.left < window.innerWidth;
    };
    const color = (el, prop = "color") => (el ? getComputedStyle(el)[prop] : null);
    const mark = (el) => (el ? { ...box(el), inViewport: inViewport(el) } : null);

    const mapPanel = root.querySelector('[data-pitwall-slot="trackmap"]');
    const svgCandidates = [...root.querySelectorAll('[data-ptp-circuit] svg, [data-pitwall-slot="trackmap"] svg')];
    const svg = svgCandidates.find((node) => node.querySelector("image")) ||
      svgCandidates.find((node) => node.getAttribute("data-track-presentation")) ||
      svgCandidates.sort((a, b) => b.getBoundingClientRect().width - a.getBoundingClientRect().width)[0] ||
      null;
    const mapImage = svg?.querySelector("image");
    const rendered = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      return cs.display !== "none" && cs.visibility !== "hidden" && r.width > 0 && r.height > 0;
    };
    const markers = svg
      ? [...svg.querySelectorAll("g")].filter((g) => g.querySelector("circle")).map((g) => {
          const circle = g.querySelector("circle");
          const text = g.querySelector("text");
          const r = g.getBoundingClientRect();
          return {
            title: norm(g.querySelector("title")?.textContent),
            text: norm(text?.textContent),
            fillAttr: circle.getAttribute("fill"),
            fill: color(circle, "fill"),
            strokeAttr: circle.getAttribute("stroke"),
            radiusAttr: circle.getAttribute("r"),
            transform: g.getAttribute("transform"),
            box: { x: r2(r.x), y: r2(r.y), width: r2(r.width), height: r2(r.height) },
            rendered: rendered(g),
            visible: inViewport(g),
          };
        }).sort((a, b) => a.title.localeCompare(b.title))
      : [];
    const lapBadges = [...root.querySelectorAll("[data-ptp-lap-badge]")].map((el) => ({
      text: norm(el.textContent),
      title: el.getAttribute("title"),
      background: color(el, "backgroundColor"),
      color: color(el, "color"),
      left: el.style.left,
      rendered: rendered(el),
      visible: inViewport(el),
    }));
    const map = {
      panel: mark(mapPanel),
      svg: mark(svg),
      presentation: svg?.getAttribute("data-track-presentation") ?? null,
      viewBox: svg?.getAttribute("viewBox") ?? null,
      image: mapImage ? {
        href: mapImage.getAttribute("href"),
        width: mapImage.getAttribute("width"),
        height: mapImage.getAttribute("height"),
        complete: Boolean(mapImage.complete),
      } : null,
      markers,
      markerCount: markers.length,
      renderedMarkers: markers.filter((marker) => marker.rendered).length,
      visibleMarkers: markers.filter((marker) => marker.visible).length,
      lapBadges,
      lapBadgeCount: lapBadges.length,
      renderedLapBadges: lapBadges.filter((badge) => badge.rendered).length,
      lapBadgesVisible: lapBadges.filter((badge) => badge.visible).length,
      lapProgress: root.querySelector("[data-ptp-lap-progress]")?.getAttribute("data-ptp-lap-progress") ?? null,
      text: norm(mapPanel?.innerText).slice(0, 700),
    };

    const kpi = root.querySelector("[data-pitwall-kpi]");
    const kpiGroup = kpi?.querySelector('[data-pitwall-kpi-group="sectoren"]') ?? null;
    const heading = kpiGroup?.querySelector("p");
    const shortcut = heading?.querySelector(".pitwall-jump-call");
    const jumpVisible = Boolean(shortcut && rendered(shortcut));
    const jumpFits = jumpVisible === (innerWidth <= 900 && !!root.querySelector('[data-pitwall-decision-band]')) &&
      heading && heading.scrollWidth <= heading.clientWidth + 1 && heading.scrollHeight <= heading.clientHeight + 1;
    const kpiSectorCells = kpiGroup
      ? [...kpiGroup.querySelectorAll(":scope > div > div")].map((el) => {
          const ps = el.querySelectorAll("p");
          const rawValue = norm(ps[1]?.textContent);
          return {
            label: norm(ps[0]?.textContent),
            valueText: (rawValue.match(/\d+\.\d{3}/) || ["—"])[0],
            rawValueText: rawValue,
            text: norm(el.innerText),
            status: el.getAttribute("data-sector-status"),
            lap: el.getAttribute("data-sector-lap"),
            previous: el.getAttribute("data-sector-previous") === "true",
            sessionBest: el.getAttribute("data-sector-session-best") === "true",
            title: el.getAttribute("title"),
            valueColor: color(ps[1]),
            rendered: rendered(el),
            visible: inViewport(el),
          };
        })
      : [];
    const kpiBlock = {
      present: Boolean(kpi),
      sectorCount: Number(kpi?.getAttribute("data-sector-count") ?? 0),
      sectorSource: kpi?.getAttribute("data-sector-source") ?? null,
      jumpFits,
      sectorGroupLabel: norm(heading?.textContent),
      sectorCells: kpiSectorCells,
      cells: kpi ? [...kpi.querySelectorAll(":scope > div > div")].map((group) => ({
        group: group.getAttribute("data-pitwall-kpi-group"),
        label: norm(group.querySelector("p")?.textContent),
        text: norm(group.innerText).slice(0, 300),
      })) : [],
      text: norm(kpi?.innerText).slice(0, 900),
      visible: inViewport(kpi),
    };

    const table = root.querySelector("table[data-pitwall-timing-table], table.ptp-timing-table") ||
      root.querySelector('[data-pitwall-slot="standings"] table');
    const rows = table
      ? [...table.querySelectorAll("tbody tr")].filter((tr) => tr.querySelector('td[data-timing="car-number"]')).map((tr) => {
          const sectorCells = [...tr.querySelectorAll("td[data-sector-index]")].map((td) => {
            const span = td.querySelector('[data-sector-status], [data-sector-source], [data-sector-value="true"]');
            const valueEl = td.querySelector('[data-sector-value="true"]') || span?.querySelector("span > span:first-child");
            const statusEl = span?.querySelector("[aria-label]");
            const deltaEl = td.querySelector("[data-sector-delta]");
            const text = norm(td.innerText);
            const rawValue = norm(valueEl?.textContent ?? text);
            return {
              index: Number(td.getAttribute("data-sector-index")),
              status: span?.getAttribute("data-sector-status") ?? (span?.getAttribute("data-sector-source") ? "verified-lap" : "missing"),
              statusLabel: statusEl?.getAttribute("aria-label") ?? null,
              statusGlyph: norm(statusEl?.textContent),
              valueText: (rawValue.match(/\d+\.\d{3}/) || ["—"])[0],
              rawValueText: rawValue,
              delta: deltaEl?.getAttribute("data-sector-delta") ?? null,
              deltaText: norm(deltaEl?.textContent),
              deltaColor: color(deltaEl),
              valueColor: color(valueEl),
              statusColor: color(statusEl),
              lap: span?.getAttribute("data-sector-lap") ?? null,
              previous: span?.getAttribute("data-sector-previous") === "true",
              sessionBest: span?.getAttribute("data-sector-session-best") === "true",
              retainedStale: span?.getAttribute("data-retained-stale") === "true",
              title: span?.getAttribute("title") ?? td.getAttribute("title"),
              text,
              visible: inViewport(td),
            };
          }).sort((a, b) => a.index - b.index);
          return {
            id: tr.getAttribute("data-timing-row-id") ?? null,
            own: tr.getAttribute("data-pitwall-own-row") === "true" || tr.getAttribute("data-premium-own-row") === "true" || Boolean(tr.querySelector(".ptp-you")),
            position: norm(tr.children[0]?.innerText),
            carNumber: norm(tr.querySelector('td[data-timing="car-number"]')?.textContent),
            driver: norm(tr.querySelector(".ptp-driver-name, td .truncate")?.textContent),
            gap: norm(tr.querySelector('td[data-timing="gap"]')?.textContent),
            lastLap: norm(tr.querySelector('td[data-timing="last-lap"]')?.textContent),
            bestLap: norm(tr.querySelector('td[data-timing="best-lap"]')?.textContent),
            cells: [...tr.children].map((cell) => norm(cell.innerText)),
            text: norm(tr.innerText).slice(0, 500),
            sectors: sectorCells,
          };
        })
      : [];
    const timing = {
      present: Boolean(table),
      tableBox: mark(table),
      sectorCount: Number(table?.getAttribute("data-sector-count") ?? 0),
      sectorSource: table?.getAttribute("data-pitwall-sector-source") ?? null,
      rowCount: rows.length,
      rows,
      text: norm(root.querySelector('[data-pitwall-slot="standings"]')?.innerText).slice(0, 1400),
    };

    const premiumPanels = [...root.querySelectorAll("[data-ptp-panel]")];
    const panelEls = premiumPanels.length
      ? premiumPanels
      : [...root.querySelectorAll('[data-pitwall-row="panels"] > *')];
    const panels = panelEls.map((el, index) => ({
      slot: el.getAttribute("data-ptp-panel") || el.querySelector("[data-pitwall-slot]")?.getAttribute("data-pitwall-slot") || `panel-${index}`,
      text: norm(el.innerText).slice(0, 260),
      box: box(el),
      rendered: rendered(el),
      visible: inViewport(el),
    }));
    const panelCountAttr = root.querySelector("[data-ptp-panel-count]")?.getAttribute("data-ptp-panel-count") ?? null;
    const slots = [...new Set([...root.querySelectorAll("[data-pitwall-slot]")].map((el) => el.getAttribute("data-pitwall-slot")).filter(Boolean))].sort();

    const overflowCandidates = root.querySelectorAll(
      '[data-ptp-panel], [data-ptp-panel-wrap], [data-pitwall-row], [data-pitwall-col], [data-pitwall-slot], [data-pitwall-kpi], [data-pitwall-decision-band], [data-ptp-circuit], table',
    );
    const hasScrollableAncestor = (el) => {
      for (let node = el; node && node !== document.documentElement; node = node.parentElement) {
        const overflowX = getComputedStyle(node).overflowX;
        if (overflowX === "auto" || overflowX === "scroll") return true;
      }
      return false;
    };
    const overflows = [...overflowCandidates]
      .filter((el) => el.scrollWidth > el.clientWidth + 2)
      .map((el) => ({
        tag: el.tagName.toLowerCase(),
        slot: el.getAttribute("data-pitwall-slot") || el.getAttribute("data-ptp-panel") || el.getAttribute("data-pitwall-row") || null,
        className: String(el.className || "").slice(0, 100),
        delta: el.scrollWidth - el.clientWidth,
        clientWidth: el.clientWidth,
        scrollWidth: el.scrollWidth,
        contained: hasScrollableAncestor(el),
        visible: inViewport(el),
      }))
      .sort((a, b) => b.delta - a.delta)
      .slice(0, 16);

    const decision = root.querySelector("[data-pitwall-decision-band]");
    const nav = performance.getEntriesByType("navigation")[0];
    return {
      root: { selector: markerSelector, box: box(root), visible: inViewport(root) },
      markers,
      map,
      kpi: kpiBlock,
      timing,
      panels: {
        count: panels.length,
        countAttr: panelCountAttr,
        items: panels,
        slots,
        row: mark(root.querySelector('[data-pitwall-row="panels"]')),
      },
      extra: {
        present: Boolean(root.querySelector('[data-pitwall-more="true"], details.ptp-more, details.pitwall-more')),
      },
      overflow: overflows,
      page: {
        docScrollWidth: document.documentElement.scrollWidth,
        bodyScrollWidth: document.body.scrollWidth,
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
        horizontalOverflow: document.documentElement.scrollWidth - window.innerWidth,
      },
      decision: {
        present: Boolean(decision),
        text: norm(decision?.innerText).slice(0, 500),
        box: mark(decision),
        clipped: Boolean(decision && decision.scrollWidth > decision.clientWidth + 2),
      },
      text: norm(root.innerText).slice(0, 1600),
      perf: {
        nowMs: performance.now(),
        domContentLoadedMs: nav?.domContentLoadedEventEnd ?? null,
        loadEventMs: nav?.loadEventEnd ?? null,
      },
    };
  }, { markerSelector });
}

async function measureExtra(page, route) {
  const details = page.locator('[data-pitwall-more="true"], details.ptp-more, details.pitwall-more').first();
  if (!(await details.count())) return { present: false, expected: route.expectedExtra };
  const summary = details.locator("summary").first();
  const wasOpen = await details.evaluate((el) => el.open);
  if (!wasOpen) await summary.click();
  await page.waitForTimeout(250);
  const result = await page.evaluate(() => {
    const el = document.querySelector('[data-pitwall-more="true"], details.ptp-more, details.pitwall-more');
    const norm = (value) => (value || "").replace(/\s+/g, " ").trim();
    const r = el?.getBoundingClientRect();
    const body = el?.querySelector("[data-pitwall-extra], .ptp-more-body") ?? el;
    return {
      present: Boolean(el),
      open: Boolean(el?.open),
      visible: Boolean(el && r && r.height > 0),
      box: r ? { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) } : null,
      childCount: body ? body.querySelectorAll("*").length : 0,
      text: norm(el?.innerText).slice(0, 1500),
      rawTelemetry: /Ruwe telemetrie|Raw telemetry|v3|telemetrie/i.test(norm(el?.innerText)),
    };
  });
  await page.screenshot({ path: path.join(OUT, `${PHASE}-${route.id}-extra.png`), fullPage: false });
  if (!wasOpen) await summary.click();
  await page.waitForTimeout(150);
  return { ...result, expected: route.expectedExtra };
}

async function measureCell(browser, route, lang, viewport) {
  const context = await browser.newContext({
    viewport: { width: viewport.width, height: viewport.height },
    locale: lang === "en" ? "en-GB" : "nl-NL",
    deviceScaleFactor: viewport.deviceScaleFactor,
  });
  await context.addInitScript(({ sessionValue, language }) => {
    localStorage.setItem("sb-127-auth-token", sessionValue);
    localStorage.setItem("3sm-language", language);
    localStorage.setItem("3sm.pitwall-test.view.v1", "premium");
  }, { sessionValue: JSON.stringify(session), language: lang });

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
  let stamp = nowIso();
  await page.route("**/rest/v1/**", (request) => {
    const name = new URL(request.request().url()).pathname.split("/").pop();
    if (["get_pitwall_data", "pitwall_owner_device_detail_v2", "get_simhub_device_details", "pitwall_shared_snapshot_v2"].includes(name)) {
      stamp = nowIso();
      return fulfillJson(request, rpcFixture(name, stamp));
    }
    return handleRest(request);
  });
  await page.route("**/auth/v1/**", async (request) => {
    const url = new URL(request.request().url());
    if (url.pathname.endsWith("/user")) return fulfillJson(request, session.user);
    return fulfillJson(request, {});
  });

  const cell = {
    route: route.id,
    label: route.label,
    lang,
    viewport: viewport.id,
    width: viewport.width,
    height: viewport.height,
    deviceScaleFactor: viewport.deviceScaleFactor,
    viewportNote: viewport.note ?? null,
    url: new URL(route.path, BASE).toString(),
    measuredAt: nowIso(),
    ok: false,
    issues: [],
    requests: {},
    timing: {},
    layout: {},
    extra: { present: false },
    screenshots: {},
  };

  try {
    const startedAt = Date.now();
    const navStart = Date.now();
    await page.goto(cell.url, { waitUntil: "domcontentloaded", timeout: 90_000 });
    // Vite kan bij de eerste lazy route eenmalig 504 Outdated Optimize Dep geven;
    // na herladen is de dep-bundel klaar en meet dezelfde route identiek.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const blank = await page.evaluate(() => (document.body.innerText || "").trim().length < 20).catch(() => true);
      if (!blank) break;
      await page.waitForTimeout(800);
      await page.goto(cell.url, { waitUntil: "domcontentloaded", timeout: 90_000 });
    }
    if (route.beforeMarker) await route.beforeMarker(page);
    if (route.id === "classic") {
      const control = page.locator("[data-pitwall-test-controls] button").first();
      if (await control.count()) await control.click();
    }
    const marker = page.locator(route.marker).first();
    await marker.waitFor({ state: "visible", timeout: 75_000 });
    const firstVisiblePanelMs = Date.now() - navStart;
    // The instruments are usable even when no actionable decision exists.
    await marker.locator('[data-pitwall-kpi][data-sector-source="live"]').waitFor({ timeout: 15_000 });
    const firstUsableMs = Date.now() - navStart;

    // Wachten tot de echte kaartmarkers en de bewezen sectoren in de DOM staan.
    const mapReady = await page.waitForFunction(
      () => document.querySelectorAll('[data-ptp-circuit] svg g circle, [data-pitwall-slot="trackmap"] svg g circle').length >= 3,
      null,
      { timeout: 20_000 },
    ).then(() => true).catch(() => false);
    const sectorsReady = await page.waitForFunction(
      () => document.querySelectorAll('[data-pitwall-kpi] [data-sector-status]:not([data-sector-status="missing"])').length >= 3,
      null,
      { timeout: 20_000 },
    ).then(() => true).catch(() => false);
    const timingReady = await page.waitForFunction(
      () => document.querySelectorAll('tr td[data-timing="car-number"]').length >= 3,
      null,
      { timeout: 20_000 },
    ).then(() => true).catch(() => false);
    await page.waitForTimeout(route.id === "endurance" ? 700 : 450);

    const normal = await collectDom(page, route.marker);
    normal.ready = { mapReady, sectorsReady, timingReady };
    cell.requests = {
      data: dataRequests.length,
      totalHttp: allRequests.length,
      windowMs: Date.now() - startedAt,
      dataEndpoints: [...new Set(dataRequests.map((url) => {
        const parsed = new URL(url);
        return parsed.pathname.replace(/^\/rest\/v1\//, "").startsWith("rpc/")
          ? `rpc/${parsed.pathname.split("/").pop()}`
          : parsed.pathname.replace(/^\/rest\/v1\//, "").split("?")[0];
      }))],
    };
    cell.timing = {
      proxy: "navigatiestart → eerste zichtbare Pitwall-root (Date.now; devserver + compilatie inbegrepen)",
      firstVisiblePanelMs,
      firstUsableMs,
      mapReady,
      sectorsReady,
      timingReady,
      domContentLoadedMs: normal.perf.domContentLoadedMs == null ? null : Math.round(normal.perf.domContentLoadedMs),
      loadEventMs: normal.perf.loadEventMs == null ? null : Math.round(normal.perf.loadEventMs),
      perfNowMs: Math.round(normal.perf.nowMs),
    };
    cell.layout.normal = normal;
    cell.screenshots.normal = path.join(OUT, `${PHASE}-${route.id}-${viewport.id}-normal.png`);
    await page.screenshot({ path: cell.screenshots.normal, fullPage: true });

    cell.extra = await measureExtra(page, route);

    if (route.focusKind === "unsupported") {
      cell.focusUnsupported = true;
      cell.issues = computeIssues(route, cell, normal);
      cell.errors = { failed, consoleErrors };
      cell.ok = cell.issues.length === 0;
      return cell;
    }

    const beforeFocusRequests = dataRequests.length;
    if (route.focusKind === "click") {
      await page.locator('[data-pitwall-focus-entry="true"]').first().waitFor({ state: "attached", timeout: 20_000 });
      const clicked = await page.evaluate(() => {
        const buttons = [...document.querySelectorAll('[data-pitwall-focus-entry="true"]')].filter((el) => !el.disabled);
        const target = buttons.find((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && r.top >= 0 && r.bottom <= window.innerHeight;
        }) || buttons[0];
        if (!target) return false;
        target.click();
        return true;
      });
      if (!clicked) throw new Error("focusknop niet gevonden");
      await page.locator(route.focusMarker).first().waitFor({ state: "visible", timeout: 20_000 });
    } else {
      await page.evaluate(({ focusUrl }) => {
        history.pushState({}, "", focusUrl);
        window.dispatchEvent(new PopStateEvent("popstate"));
      }, { focusUrl: route.focusPath });
      await page.locator(route.focusMarker).first().waitFor({ state: "visible", timeout: 30_000 });
    }
    await page.waitForTimeout(400);
    await page.waitForFunction(
      () => document.querySelectorAll('[data-ptp-circuit] svg g circle, [data-pitwall-slot="trackmap"] svg g circle').length >= 3,
      null,
      { timeout: 15_000 },
    ).catch(() => {});
    await page.waitForTimeout(250);
    const focus = await collectDom(page, route.marker);
    cell.layout.focus = focus;
    cell.requests.focusExtraData = dataRequests.length - beforeFocusRequests;
    cell.screenshots.focus = path.join(OUT, `${PHASE}-${route.id}-${viewport.id}-focus.png`);
    await page.screenshot({ path: cell.screenshots.focus, fullPage: false });

    cell.errors = { failed, consoleErrors };
    cell.issues = computeIssues(route, cell, normal, focus);
    cell.ok = cell.issues.length === 0;
  } catch (error) {
    const fatal = `meting mislukt: ${error instanceof Error ? error.message : String(error)}`;
    if (Array.isArray(cell.errors)) cell.errors.push(fatal);
    if (!Array.isArray(cell.issues)) cell.issues = [];
    cell.issues.push(fatal);
    cell.errors = { failed, consoleErrors, fatal: String(error) };
    try {
      cell.pageText = (await page.locator("body").innerText()).replace(/\s+/g, " ").trim().slice(0, 1200);
    } catch { /* pagina kan al gesloten zijn */ }
    try {
      cell.screenshots.failure = path.join(OUT, `${PHASE}-${route.id}-${viewport.id}-failure.png`);
      await page.screenshot({ path: cell.screenshots.failure, fullPage: false });
    } catch { /* pagina kon al gesloten zijn */ }
  } finally {
    await context.close();
  }
  return cell;
}

function computeIssues(route, cell, normal, focus) {
  const issues = [];
  const lapLabel = (seconds) => {
    const ms = Math.round(seconds * 1000);
    return `${Math.floor(ms / 60000)}:${((ms % 60000) / 1000).toFixed(3).padStart(6, "0")}`;
  };
  const checkNormal = (view, label) => {
    if (!view.root?.visible) issues.push(`${label}: Pitwall-root niet zichtbaar`);
    if (view.map.markerCount !== 3) issues.push(`${label}: ${view.map.markerCount}/3 kaartmarkers`);
    if (view.map.renderedMarkers !== 3) issues.push(`${label}: ${view.map.renderedMarkers}/3 kaartmarkers gerenderd`);
    if (!view.map.image?.href) issues.push(`${label}: kaartachtergrond ontbreekt`);
    for (const car of EXPECTED.sectors) {
      const marker = view.map.markers.find((entry) => entry.text === car.carNumber);
      if (!marker) issues.push(`${label}: marker #${car.carNumber} ontbreekt`);
      else if (marker.fillAttr !== EXPECTED.markerFills[car.carNumber]) {
        issues.push(`${label}: marker #${car.carNumber} kleur ${marker.fillAttr} != ${EXPECTED.markerFills[car.carNumber]}`);
      }
    }
    if (view.map.lapBadgeCount !== 3) issues.push(`${label}: ${view.map.lapBadgeCount}/3 rondebalk-badges`);
    if (view.map.renderedLapBadges !== 3) issues.push(`${label}: ${view.map.renderedLapBadges}/3 rondebalk-badges gerenderd`);
    if (!view.kpi.jumpFits) issues.push(`${label}: sector label or pit advice shortcut clipped`);
    if (view.kpi.sectorCount !== 3) issues.push(`${label}: KPI sectortelling ${view.kpi.sectorCount} != 3`);
    if (view.kpi.sectorSource !== "live") issues.push(`${label}: KPI sectorbron ${view.kpi.sectorSource} != live`);
    const kpiCells = view.kpi.sectorCells;
    if (kpiCells.length !== 3 || kpiCells.some((entry) => !entry.rendered || !entry.valueText || entry.valueText === "—" || entry.status === "missing")) {
      issues.push(`${label}: KPI-sectoren niet volledig zichtbaar (${kpiCells.map((entry) => entry.text).join(" | ")})`);
    }
    if (view.timing.rowCount !== 3) issues.push(`${label}: ${view.timing.rowCount}/3 timingrijen`);
    for (const car of EXPECTED.sectors) {
      const row = view.timing.rows.find((entry) => entry.carNumber === car.carNumber);
      if (!row) {
        issues.push(`${label}: timingrij #${car.carNumber} ontbreekt`);
        continue;
      }
      if (row.sectors.length !== 3) issues.push(`${label}: #${car.carNumber} heeft ${row.sectors.length}/3 sectorcellen`);
      for (const sector of car.seconds) {
        const index = car.seconds.indexOf(sector);
        const observed = row.sectors[index];
        if (!observed || observed.valueText !== sector.toFixed(3)) {
          issues.push(`${label}: #${car.carNumber} S${index + 1} ${observed?.valueText ?? "—"} != ${sector.toFixed(3)}`);
        }
        if (observed && observed.status !== car.statuses[index]) {
          issues.push(`${label}: #${car.carNumber} S${index + 1} status ${observed.status} != ${car.statuses[index]}`);
        }
      }
      if (row.lastLap !== lapLabel(car.lastLapSeconds)) issues.push(`${label}: #${car.carNumber} laatste ${row.lastLap} != ${lapLabel(car.lastLapSeconds)}`);
      if (row.bestLap !== lapLabel(car.bestLapSeconds)) issues.push(`${label}: #${car.carNumber} beste ${row.bestLap} != ${lapLabel(car.bestLapSeconds)}`);
    }
    if (!view.timing.rows.some((row) => row.own && row.carNumber === "3")) issues.push(`${label}: eigen auto niet als rij gemarkeerd`);
    if (view.panels.count !== route.expectedPanels) issues.push(`${label}: ${view.panels.count} panelen != ${route.expectedPanels}`);
    if (view.panels.items.some((panel) => !panel.rendered)) issues.push(`${label}: niet-gerenderd paneel in panelenrij`);
  };
  checkNormal(normal, "normaal");
  if (route.focusKind !== "unsupported") {
    if (!focus) issues.push("focus: meting ontbreekt");
    else {
      checkNormal(focus, "focus");
      if (!focus.root.visible) issues.push("focus: focuscontainer niet zichtbaar");
    }
  }
  if (cell.extra?.present !== route.expectedExtra) {
    issues.push(`extra analyse present=${cell.extra?.present} != ${route.expectedExtra}`);
  }
  if (route.expectedExtra && cell.extra?.present && !cell.extra.open) issues.push("extra analyse opent niet");
  if (normal.page.horizontalOverflow > 1) issues.push(`overloop normaal ${normal.page.horizontalOverflow}px`);
  if (focus && focus.page.horizontalOverflow > 1) issues.push(`overloop focus ${focus.page.horizontalOverflow}px`);
  if (normal.decision.clipped) issues.push("beslissingsband horizontaal afgekapt");
  if (focus?.decision.clipped) issues.push("beslissingsband focus horizontaal afgekapt");
  if (!cell.requests?.dataEndpoints?.length) issues.push("geen data-endpoints waargenomen");
  return issues;
}

function summarize(cells, meta) {
  const lines = [];
  lines.push(`# Pitwall fase 4 — behoudscontrole (${PHASE})`);
  lines.push("");
  lines.push(`Gemeten: ${meta.generatedAt}`);
  lines.push(`Commit: \`${meta.sha}\``);
  lines.push(`Fixture: ${EXPECTED.sectorCount} sectoren, auto's ${EXPECTED.carNumbers.join(", ")}; kaart TrackID ${EXPECTED.trackId} (${EXPECTED.trackName}).`);
  lines.push("");
  lines.push("Proxy-tijd: navigatiestart → eerste zichtbare Pitwall-root (`Date.now()`), devserver/compilatie inbegrepen.");
  lines.push("");
  lines.push("| route | beeld (CSS px / DPR) | kaartmarkers DOM/gerenderd | badges | KPI-sectoren | timingrijen | panelen | extra | focus | doc-overloop normaal/focus (px) | element-overloop normaal/focus | status |");
  lines.push("|---|---|---|---:|---|---:|---:|---|---|---:|---|---|");
  for (const cell of cells) {
    const n = cell.layout?.normal ?? {};
    const f = cell.layout?.focus ?? {};
    const uncontained = (view) => (view?.overflow ?? []).filter((entry) => !entry.contained).length;
    lines.push(`| ${cell.route} | ${cell.viewport} (${cell.width}x${cell.height}/${cell.deviceScaleFactor}) | ${n.map?.markerCount ?? "—"}/${n.map?.renderedMarkers ?? "—"} | ${n.map?.lapBadgeCount ?? "—"} | ${n.kpi?.sectorCount ?? "—"} | ${n.timing?.rowCount ?? "—"} | ${n.panels?.count ?? "—"} | ${cell.extra?.present ? "ja" : "nee"} | ${cell.focusUnsupported ? "n.v.t." : f.map ? `${f.map.markerCount} markers` : "—"} | ${n.page?.horizontalOverflow ?? "—"}/${f.page?.horizontalOverflow ?? "—"} | ${uncontained(n)}/${cell.focusUnsupported ? "—" : uncontained(f)} | ${cell.ok ? "OK" : "FAIL"} |`);
  }
  lines.push("");
  const fails = cells.filter((cell) => !cell.ok);
  if (fails.length) {
    lines.push("## Afwijkingen");
    lines.push("");
    for (const cell of fails) {
      lines.push(`### ${cell.route} · ${cell.viewport}`);
      for (const issue of cell.issues ?? []) lines.push(`- ${issue}`);
      lines.push("");
    }
  } else {
    lines.push("Alle metingen: kaart met 3 gerenderde markers in de juiste kleur, 3 rondebalk-badges, 3 bewezen sectoren per auto, 3 timingrijen, verwachte panelen, extra analyse waar van toepassing, focus en geen documentoverloop.");
    lines.push("");
  }
  lines.push("## Kaart- en sectorbewijs per cel");
  lines.push("");
  for (const cell of cells) {
    const n = cell.layout?.normal;
    if (!n) continue;
    lines.push(`### ${cell.route} · ${cell.viewport}`);
    lines.push(`- kaart: presentation=${n.map.presentation ?? "default"}, viewBox=\`${n.map.viewBox}\`, markers=${n.map.markers.map((m) => `#${m.text} ${m.fillAttr} @${m.transform}`).join("; ")}`);
    lines.push(`- KPI-sectoren: ${n.kpi.sectorCells.map((s) => `${s.label} ${s.valueText}`).join(" · ")} (bron ${n.kpi.sectorSource})`);
    lines.push(`- timing: ${n.timing.rows.map((r) => `#${r.carNumber} ${r.position} ${r.driver} S=[${r.sectors.map((s) => `${s.valueText}/${s.status}`).join(",")}]`).join(" | ")}`);
    lines.push(`- panelen: ${n.panels.items.map((p) => p.slot).join(", ")} · slots: ${n.panels.slots.join(", ")}`);
    lines.push(`- overflow: document=${n.page.horizontalOverflow}px; elementen=${n.overflow.filter((o) => !o.contained).map((o) => `${o.tag}:${o.delta}`).join(",") || "geen"}`);
    lines.push("");
  }
  return lines.join("\n");
}

function gitInfo() {
  try {
    const sha = execSync("git rev-parse HEAD", { cwd: ROOT, encoding: "utf8" }).trim();
    const status = execSync("git status --porcelain", { cwd: ROOT, encoding: "utf8" }).trim().split("\n").filter(Boolean);
    return { sha, dirty: status };
  } catch {
    return { sha: process.env.PITWALL_BASE_SHA ?? "unknown", dirty: [] };
  }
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
          console.log(cell.ok ? `OK (${cell.timing.firstVisiblePanelMs ?? "?"} ms)` : `FAIL${cell.issues?.length ? ` — ${cell.issues[0]}` : ""}`);
        }
      }
    }
  } finally {
    await browser.close();
    await server.close();
  }
  const git = gitInfo();
  const generatedAt = new Date().toISOString();
  const stampLabel = PHASE;
  const jsonPath = path.join(OUT, `pitwall-p4-${stampLabel}-${git.sha.slice(0, 7)}.json`);
  const latestPath = path.join(OUT, `pitwall-p4-${stampLabel}-latest.json`);
  const mdPath = path.join(OUT, `pitwall-p4-${stampLabel}-${git.sha.slice(0, 7)}.md`);
  const payload = {
    phase: PHASE,
    base: BASE,
    port: PORT,
    sha: git.sha,
    dirtyFiles: git.dirty,
    generatedAt,
    durationMs: Date.now() - started,
    chrome: CHROME,
    viewports: VIEWPORTS,
    langs: LANGS,
    expected: EXPECTED,
    cells,
  };
  await writeFile(jsonPath, JSON.stringify(payload, null, 2));
  await writeFile(latestPath, JSON.stringify(payload, null, 2));
  await writeFile(mdPath, summarize(cells, { generatedAt, sha: git.sha }));
  console.log(`\nBewijs: ${jsonPath}\nSamenvatting: ${mdPath}`);
  const failures = cells.filter((cell) => !cell.ok).length;
  console.log(`${cells.length - failures}/${cells.length} metingen geslaagd.`);

  if (args.has("compare")) {
    const baseline = JSON.parse(await readFile(path.resolve(args.get("compare")), "utf8"));
    const compare = compareWithBaseline(baseline, payload);
    if (!compare.equal || baseline.cells.length !== payload.cells.length) process.exitCode = 1;
    await writeFile(path.join(OUT, `pitwall-p4-${stampLabel}-compare.json`), JSON.stringify(compare, null, 2));
    console.log(`Vergelijking: ${compare.equal ? "GEEN VERSCHIL" : `${compare.differences.length} verschillen`}`);
  }
  if (failures) process.exitCode = 1;
}

function fingerprint(cell) {
  const view = (value) => {
    if (!value) return null;
    return {
      rootVisible: value.root?.visible,
      map: {
        presentation: value.map?.presentation,
        viewBox: value.map?.viewBox,
        imageHref: value.map?.image?.href,
        markers: (value.map?.markers ?? []).map((m) => ({ text: m.text, title: m.title, fillAttr: m.fillAttr, transform: m.transform, visible: m.visible })),
        lapBadges: (value.map?.lapBadges ?? []).map((b) => ({ text: b.text, background: b.background, left: b.left })),
      },
      kpi: {
        sectorCount: value.kpi?.sectorCount,
        sectorSource: value.kpi?.sectorSource,
        sectorCells: (value.kpi?.sectorCells ?? []).map((s) => ({ label: s.label, valueText: s.valueText, status: s.status, lap: s.lap, sessionBest: s.sessionBest, valueColor: s.valueColor, visible: s.visible })),
      },
      timing: {
        sectorCount: value.timing?.sectorCount,
        rows: (value.timing?.rows ?? []).map((r) => ({
          own: r.own, position: r.position, carNumber: r.carNumber, driver: r.driver, gap: r.gap, lastLap: r.lastLap, bestLap: r.bestLap,
          sectors: (r.sectors ?? []).map((s) => ({ index: s.index, valueText: s.valueText, status: s.status, statusGlyph: s.statusGlyph, delta: s.delta, valueColor: s.valueColor, statusColor: s.statusColor, deltaColor: s.deltaColor, lap: s.lap, sessionBest: s.sessionBest, visible: s.visible })),
        })),
      },
      panels: { count: value.panels?.count, items: (value.panels?.items ?? []).map((p) => ({ slot: p.slot, visible: p.visible })), slots: value.panels?.slots },
      extra: { present: value.extra?.present },
      overflow: { horizontal: value.page?.horizontalOverflow, uncontained: (value.overflow ?? []).filter((o) => !o.contained).map((o) => ({ tag: o.tag, slot: o.slot, delta: o.delta })) },
      decisionClipped: value.decision?.clipped,
    };
  };
  return {
    route: cell.route,
    viewport: cell.viewport,
    normal: view(cell.layout?.normal),
    focus: view(cell.layout?.focus),
    extra: { present: cell.extra?.present, open: cell.extra?.open, text: cell.extra?.text?.slice(0, 300) ?? null, childCount: cell.extra?.childCount ?? null },
  };
}

function compareWithBaseline(baseline, current) {
  const differences = [];
  for (const after of current.cells) {
    const before = baseline.cells.find((cell) => cell.route === after.route && cell.viewport === after.viewport);
    if (!before) {
      differences.push({ route: after.route, viewport: after.viewport, path: "", message: "ontbreekt in baseline" });
      continue;
    }
    const a = fingerprint(before);
    const b = fingerprint(after);
    const walk = (left, right, prefix) => {
      if (JSON.stringify(left) === JSON.stringify(right)) return;
      if (left && right && typeof left === "object" && typeof right === "object" && !Array.isArray(left) && !Array.isArray(right)) {
        const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
        for (const key of keys) walk(left[key], right[key], prefix ? `${prefix}.${key}` : key);
        return;
      }
      if (Array.isArray(left) && Array.isArray(right) && left.length === right.length) {
        for (let i = 0; i < left.length; i += 1) walk(left[i], right[i], `${prefix}[${i}]`);
        return;
      }
      differences.push({ route: after.route, viewport: after.viewport, path: prefix, before: left, after: right });
    };
    walk(a, b, "");
  }
  return { generatedAt: new Date().toISOString(), baselineSha: baseline.sha, currentSha: current.sha, equal: differences.length === 0, differences };
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
