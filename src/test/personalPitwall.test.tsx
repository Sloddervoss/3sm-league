import { checkDeviceHealth } from "./deviceHealthTransitions";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import PersonalPitwallPage from "@/pages/PersonalPitwallPage";
import { WheelReports } from "@/features/personal-pitwall/WheelReports";
import { LanguageContext } from "@/i18n/languageContextCore";
import PersonalPitwallSharePage from "@/pages/PersonalPitwallSharePage";
import type { SharedRace } from "@/features/personal-pitwall/share";

/**
 * Personal Pitwall: owner discovery/selection/share lifecycle and the public
 * read-only viewer. The shared module is mocked so these tests stay focused on
 * the browser contract (fragment URL, no persistence, fail-closed clearing).
 */

const h = vi.hoisted(() => ({
  user: { id: "user-1", email: "owner@example.test" } as { id: string; email: string } | null,
  devices: [] as Array<Record<string, unknown>>,
  detail: null as unknown,
  readSharedRace: vi.fn(),
  createPersonalShare: vi.fn(),
  revokePersonalShare: vi.fn(),
  copyText: vi.fn(async () => true),
  shareWithOs: vi.fn(async (): Promise<"shared" | "unsupported" | "cancelled"> => "shared"),
  sandboxRpc: vi.fn(),
  updates: vi.fn(),
}));

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ user: h.user, loading: false, rolesLoading: false, isSuperAdmin: false }),
}));
vi.mock("@/components/Navbar", () => ({ default: () => <nav data-testid="navbar" /> }));
vi.mock("@/components/Footer", () => ({ default: () => <footer data-testid="footer" /> }));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: { rpc: (name: string, ...args: unknown[]) => name === "get_simhub_update_status"
    ? h.updates() : h.sandboxRpc(name, ...args) },
}));
vi.mock("@/features/endurance/pitwall/useTyreModel", () => ({
  useTyreModel: () => ({
    estimate: null,
    bron: "geen",
    v2Error: null,
    modelLoading: false,
    coverage: [],
    coverageError: null,
    coverageLoading: false,
  }),
}));
vi.mock("@/features/personal-pitwall/share", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/personal-pitwall/share")>();
  return {
    ...actual,
    listMyPitwallDevices: vi.fn(async () => ({ devices: h.devices })),
    loadOwnerDeviceDetail: vi.fn(async () => h.detail),
    createPersonalShare: h.createPersonalShare,
    revokePersonalShare: h.revokePersonalShare,
    readSharedRace: h.readSharedRace,
    copyText: h.copyText,
    shareWithOs: h.shareWithOs,
  };
});

const nowIso = new Date().toISOString();
const v3 = {
  capturedAt: nowIso,
  transportSessionId: "sess-owner-1",
  identity: {
    currentDriverName: "Vincent",
    carName: "Porsche 911 GT3 R",
    trackName: "Spa-Francorchamps",
    trackConfig: "Endurance",
    trackId: 42,
  },
  session: { isInCar: true, sessionTimeSeconds: 1200, sessionTimeRemainingSeconds: 3600, sessionState: "racing", flags: [] },
  timing: { lastLapTimeSeconds: 102.4, bestLapTimeSeconds: 101.8, completedLaps: 18 },
  position: { position: 3, classPosition: 2, gapToLeaderSeconds: 12.3 },
  fuel: { fuelLitres: 55.4 },
  vehicle: {
    speedKph: 210,
    gear: "4",
    tyreDataMode: "last_available",
    temperatureUnit: "C",
    pressureUnit: "psi",
    frontLeft: { wearPercent: 88, temperature: 84, pressure: 26 },
    frontRight: { wearPercent: 86, temperature: 85, pressure: 26 },
    rearLeft: { wearPercent: 91, temperature: 80, pressure: 25 },
    rearRight: { wearPercent: 90, temperature: 81, pressure: 25 },
  },
  opponents: [
    { id: "o1", position: 1, classPosition: 1, driverName: "Leader", connected: true },
    { id: "o2", position: 3, classPosition: 2, driverName: "Vincent", connected: true, isPlayer: true },
  ],
};

const detailFor = (id: string, name: string) => ({
  device: {
    id,
    device_name: name,
    device_status: "active_binding",
    device_role: "primary",
    revoked_at: null,
    last_seen_at: nowIso,
    last_session_id: "sess-owner-1",
    last_sequence: 10,
    endurance_event_id: null,
    endurance_team_id: null,
    endurance_binding_source: null,
    paired_at: nowIso,
  },
  health: {
    connector_version: "0.8.0.0",
    simhub_version: "9.3",
    game_connected: true,
    telemetry_available: true,
    raw_data_available: true,
    raw_telemetry_available: true,
    session_time_read_ok: true,
    session_time_seconds: 1200,
    session_time_reader: "simhub",
    sequence: 10,
    client_last_telemetry_attempt_utc: nowIso,
    client_last_successful_ingest_utc: nowIso,
    client_last_ingest_http_status: 200,
    diagnostic_code: "ok",
    updater_state: "current",
    updater_current_version: "0.8.0.0",
    updater_target_version: null,
    last_update_result: "ok",
    last_update_utc: nowIso,
    client_reported_at_utc: nowIso,
    received_at: nowIso,
  },
  telemetry: {
    device_id: id,
    owner_user_id: "user-1",
    session_id: "sess-owner-1",
    sequence: 10,
    captured_at: nowIso,
    received_at: nowIso,
    connector_id: "connector-1",
    simhub_version: "9.3",
    game: "IRacing",
    telemetry: {},
    endurance_event_id: null,
    endurance_team_id: null,
    driver_id: "Vincent",
    current_driver_id: "Vincent",
    current_driver_name: "Vincent",
    car_id: "porsche",
    car_name: "Porsche 911 GT3 R",
    track_name: "Spa-Francorchamps",
    track_config: "Endurance",
    race_run_id: null,
    v3_normalized: v3,
  },
  endurance_event: null,
  endurance_team: null,
  diagnostic_events: [],
});

const device = (overrides: Record<string, unknown> = {}) => ({
  id: "dev-1",
  name: "Mijn PC",
  status: "active_binding",
  last_seen_at: nowIso,
  online: true,
  telemetry_received_at: nowIso,
  fresh: true,
  session_key: "sess-owner-1",
  track_name: "Spa-Francorchamps",
  track_config: "Endurance",
  driver_name: "Vincent",
  session_state: "racing",
  shareable: true,
  share_active: false,
  share_created_at: null,
  share_expires_at: null,
  ...overrides,
});

const token = "a".repeat(64);
const sectorTimes = [37.9, 41.0, 38.8];
const sectorCar = (id: string, offset = 0) => ({
  id,
  sectorCount: 3,
  sectors: sectorTimes.map((seconds, sectorIndex) => ({
    id,
    sectorIndex,
    sectorCount: 3,
    lap: 18,
    seconds: seconds + offset,
    status: "verified" as const,
    referenceSeconds: seconds + offset + 0.2,
    revision: 1,
    completedSessionTimeSeconds: 1170,
    observedSessionTimeSeconds: 1200,
  })),
  sectorBests: sectorTimes.map((seconds, sectorIndex) => ({
    sectorIndex,
    lap: 18,
    seconds: seconds + offset,
  })),
  metrics: {
    observedSessionTimeSeconds: 1200,
    lastLapSeconds: sectorTimes.reduce((a, b) => a + b, 0) + offset,
    bestLapSeconds: sectorTimes.reduce((a, b) => a + b, 0) + offset,
    sectorCount: 3,
    sectorLap: 18,
    lapValid: true,
    sectorSource: "measured" as const,
    sectorErrorSeconds: 0,
  },
});

const sharedRace = (overrides: Partial<SharedRace> = {}): SharedRace => ({
  ok: true,
  created_at: nowIso,
  expires_at: new Date(Date.now() + 3600_000).toISOString(),
  updated_at: nowIso,
  circuit: { trackId: 42, name: "Spa-Francorchamps", config: "Endurance" },
  track: { name: "Spa-Francorchamps", config: "Endurance" },
  session: { driver: "Vincent", car: "Porsche 911 GT3 R", state: "racing" },
  v3: v3 as SharedRace["v3"],
  sectors: {
    available: true,
    reason: null,
    sectorCount: 3,
    cars: [sectorCar("o1"), sectorCar("o2", 0.3)],
  },
  laps: [{ lap: 17, seconds: 102.1 }, { lap: 18, seconds: 102.4 }],
  pace: { fastest: 102.1, median: 102.3, count: 2 },
  ...overrides,
});

const renderPage = (node: React.ReactNode) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(<QueryClientProvider client={client}><MemoryRouter>{node}</MemoryRouter></QueryClientProvider>);
};

const status = (device_id: string, required = false) => ({
  device_id, installed: "0.4.2.1", minimum: required ? "0.4.2.2" : null, recommended: null, required, available: false,
});

beforeEach(() => {
  h.updates.mockReset().mockImplementation(async () => ({ data: h.devices.map(d => status(String(d.id))) }));
  h.devices = [device()];
  h.detail = detailFor("dev-1", "Mijn PC");
  h.createPersonalShare.mockReset();
  h.revokePersonalShare.mockReset();
  h.readSharedRace.mockReset();
  h.copyText.mockClear();
  h.shareWithOs.mockClear();
  h.sandboxRpc.mockReset();
  h.sandboxRpc.mockResolvedValue({
    data: { lap_samples: [{ lap: 1, seconds: 103.2, driver: "Vincent" }], pace: { fastest: 103.2, median: 103.2, count: 1 } },
    error: null,
  });
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState(null, "", "/");
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("personal wheel reports", () => {
  const id = "10000000-0000-4000-8000-000000000001";
  const stop = { sessionKey: "earlier", anchorSeq: 32, lap: 12, exitAt: "2026-01-01T10:00:00+00:00", revision: 0, wheels: null };
  const read = "get_personal_wheel_stops";
  const write = "report_personal_wheel_stop";
  const response = (data: unknown) => ({ data, error: null });
  const toggle = /Banden na de rit/;
  const click = (name: RegExp) => fireEvent.click(screen.getByRole("button", { name }));
  const open = async () => {
    renderPage(<PersonalPitwallPage />);
    fireEvent.click(await screen.findByRole("button", { name: toggle }));
  };
  beforeEach(() => {
    vi.stubEnv("VITE_TYRE_WHEEL_REPORTS", "true");
    h.devices = [device({ id, fresh: false, online: false, shareable: false, session_key: null })];
    h.detail = null;
    h.sandboxRpc.mockImplementation(async name => name === read ? response({ stops: [stop] }) : response(null));
  });
  afterEach(() => vi.unstubAllEnvs());

  it.each([undefined, "false", "TRUE"])("keeps preview off for %s", async flag => {
    vi.stubEnv("VITE_TYRE_WHEEL_REPORTS", flag);
    renderPage(<PersonalPitwallPage />);
    await screen.findByText("Wachten op live telemetrie");
    expect(screen.queryByText(toggle)).toBeNull();
    expect(h.sandboxRpc).not.toHaveBeenCalledWith(read, expect.anything());
  });

  it.each(["nl", "en"] as const)("shows both Amsterdam 02:15 exits in UTC and keeps the chosen stop after reorder (%s)", async language => {
    const en = language === "en";
    const early = { ...stop, lap: null, exitAt: "2026-10-25T00:15:00Z" };
    const late = { ...early, sessionKey: "later", exitAt: "2026-10-25T01:15:00Z" };
    let saved = false;
    h.sandboxRpc.mockImplementation(async name => {
      if (name === write) {
        saved = true;
        return response({ ok: true, revision: 1 });
      }
      return response({ stops: saved ? [{ ...early, revision: 1, wheels: Array(4).fill("new") }, late] : [late, early] });
    });
    renderPage(<LanguageContext.Provider value={{ language, setLanguage: vi.fn(), toggleLanguage: vi.fn(), t: s => s }}>
      <PersonalPitwallPage /></LanguageContext.Provider>);
    fireEvent.click(await screen.findByRole("button", { name: en ? /Tyres after driving/ : toggle }));
    const visit = await screen.findByLabelText(en ? "Pit stop" : "Pitstop");
    expect(screen.getByRole("option", { name: en ? /^Pit exit .*01:15:00 UTC$/ : /^Uitrit .*01:15:00 UTC$/ })).toBeEnabled();
    const choice = screen.getByRole("option", { name: /00:15:00 UTC$/ }) as HTMLOptionElement;
    fireEvent.change(visit, { target: { value: choice.value } });
    click(en ? /Four new/ : /Vier nieuw/);
    click(en ? /^Save$/ : /^Opslaan$/);
    await screen.findByText(en ? "Saved" : "Opgeslagen");
    expect(visit).toHaveDisplayValue(/00:15:00 UTC$/);
    expect(h.sandboxRpc).toHaveBeenCalledWith(write, expect.objectContaining({ p_session_key: early.sessionKey, p_anchor_seq: early.anchorSeq }));
  });

  it.each([false, true])("blocks both indistinguishable stops before save or clear (reverse: %s)", async reverse => {
    const pair = [stop, { ...stop, sessionKey: "other", revision: 1, wheels: Array(4).fill("new") }];
    const distinct = { ...stop, anchorSeq: 33, lap: 13 };
    h.sandboxRpc.mockResolvedValue(response({ stops: [...(reverse ? pair.reverse() : pair), distinct] }));
    await open();
    const visit = await screen.findByLabelText("Pitstop") as HTMLSelectElement;
    for (const option of Array.from(visit.options).slice(1, 3)) {
      expect(option).toBeDisabled();
      fireEvent.change(visit, { target: { value: option.value } });
      expect(screen.queryByText(/^(Opslaan|Wissen)$/)).toBeNull();
    }
    expect(h.sandboxRpc).not.toHaveBeenCalledWith(write, expect.anything());
    fireEvent.change(visit, { target: { value: "2" } });
    expect(screen.getByLabelText("Linksvoor")).toBeEnabled();
  });

  it("blocks a newly indistinguishable stop after reordered readback at subsecond precision", async () => {
    let saved = false;
    h.sandboxRpc.mockImplementation(async name => {
      if (name === write) {
        saved = true;
        return response({ ok: true, revision: 1 });
      }
      return response({ stops: saved ? [{ ...stop, sessionKey: "other", exitAt: "2026-01-01T10:00:00.999Z" },
        { ...stop, revision: 1, wheels: Array(4).fill("new") }] : [stop] });
    });
    await open();
    fireEvent.change(await screen.findByLabelText("Pitstop"), { target: { value: "0" } });
    click(/Vier nieuw/);
    click(/^Opslaan$/);
    await screen.findByRole("alert");
    expect(screen.queryByText(/^(Opgeslagen|Wissen|Opslaan)$/)).toBeNull();
    expect(h.sandboxRpc.mock.calls.filter(([name]) => name === write)).toHaveLength(1);
  });

  it("does not poll wheel reports while the panel stays open", async () => {
    vi.useFakeTimers();
    try {
      render(<WheelReports deviceId={id} />);
      await act(async () => { click(toggle); });
      expect(screen.getByLabelText("Pitstop")).toBeEnabled();
      await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
      expect(h.sandboxRpc.mock.calls.filter(([name]) => name === read)).toHaveLength(1);
    } finally { vi.useRealTimers(); }
  });

  it("loads only on request offline, saves the chosen earlier visit and verifies withdrawal", async () => {
    const wheels = ["used", "new", "retained", "unknown"];
    const newer = { ...stop, sessionKey: "later", exitAt: "2026-01-01T11:00:00Z", lap: null };
    let revision = 0;
    h.sandboxRpc.mockImplementation(async name => {
      if (name === write) return response({ ok: true, revision: ++revision });
      return response({ stops: [newer, { ...stop, revision, wheels: revision === 1 ? wheels : null }] });
    });
    renderPage(<PersonalPitwallPage />);
    const button = await screen.findByRole("button", { name: toggle });
    const calls = () => h.sandboxRpc.mock.calls.filter(([name]) => name === read || name === write);
    expect(calls()).toEqual([]);
    fireEvent.click(button);
    const visit = await screen.findByLabelText("Pitstop");
    expect(screen.queryByLabelText("Linksvoor")).toBeNull();
    fireEvent.change(visit, { target: { value: "1" } });
    const values = () => ["Linksvoor", "Rechtsvoor", "Linksachter", "Rechtsachter"].map(label => (screen.getByLabelText(label) as HTMLSelectElement).value);
    expect(values()).toEqual(Array(4).fill("unknown"));
    expect(screen.getByRole("button", { name: "Opslaan" })).toBeDisabled();
    click(/Vier behouden/);
    expect(values()).toEqual(Array(4).fill("retained"));
    click(/Vier nieuw/);
    expect(values()).toEqual(Array(4).fill("new"));
    for (const [label, value] of [["Linksvoor", "used"], ["Linksachter", "retained"], ["Rechtsachter", "unknown"]]) {
      fireEvent.change(screen.getByLabelText(label), { target: { value } });
    }
    expect(calls()).toEqual([[read, { p_device_id: id }]]);
    click(/^Opslaan$/);
    await screen.findByText("Opgeslagen");
    expect(values()).toEqual(wheels);
    click(/^Wissen$/);
    await screen.findByText("Gewist");
    expect(values()).toEqual(Array(4).fill("unknown"));
    const target = { p_device_id: id, p_session_key: "earlier", p_anchor_seq: 32 };
    const get = [read, { p_device_id: id }];
    expect(calls()).toEqual([get, [write, { ...target, p_expected_revision: 0, p_wheels: wheels }], get,
      [write, { ...target, p_expected_revision: 1, p_wheels: Array(4).fill("unknown") }], get]);
    click(toggle);
    expect(button).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByLabelText("Pitstop")).toBeNull();
  });

  it.each(["denied", "revision", "identity", "values", "network"])("fails closed on %s", async mode => {
    let sent = false;
    h.sandboxRpc.mockImplementation(async name => {
      if (name === write) {
        sent = true;
        return response({ ok: mode !== "denied", revision: 1 });
      }
      if (!sent) return response({ stops: [stop] });
      if (mode === "network") throw Error("private");
      return response({ stops: [{ ...stop, revision: mode === "revision" ? 2 : 1,
        sessionKey: mode === "identity" ? "another" : stop.sessionKey,
        wheels: Array(4).fill(mode === "values" ? "used" : "new") }] });
    });
    await open();
    fireEvent.change(await screen.findByLabelText("Pitstop"), { target: { value: "0" } });
    click(/Vier nieuw/);
    click(/^Opslaan$/);
    await screen.findByRole("alert");
    expect(screen.queryByText(/Opgeslagen|private|Opslaan/)).toBeNull();
  });

  it.each([
    [stop, stop], [{ ...stop, wheels: ["new"] }], [{ ...stop, anchorSeq: Number.MAX_SAFE_INTEGER + 1 }],
    [{ ...stop, exitAt: "not a date" }], [{ ...stop, revision: -1 }],
  ].map(stops => ({ stops })))("rejects malformed or ambiguous stops %#", async payload => {
    h.sandboxRpc.mockImplementation(async name => response(name === read ? payload : null));
    await open();
    await screen.findByRole("alert");
    expect(screen.queryByLabelText("Pitstop")).toBeNull();
  });

  it("keeps the previous report on screen until explicit edits and rejects unverified clears", async () => {
    const prior = { ...stop, revision: 3, wheels: ["used", "new", "unknown", "retained"] };
    h.sandboxRpc.mockImplementation(async name => name === write ? response({ ok: true, revision: 4 }) : response({ stops: [prior] }));
    await open();
    fireEvent.change(await screen.findByLabelText("Pitstop"), { target: { value: "0" } });
    expect(screen.getByLabelText("Linksvoor")).toHaveValue("used");
    click(/^Wissen$/);
    await screen.findByRole("alert");
    expect(screen.queryByText("Gewist")).toBeNull();
  });

  it("handles an empty list without exposing an editor", async () => {
    h.sandboxRpc.mockResolvedValue(response({ stops: [] }));
    await open();
    await screen.findByText(/Geen beschikbare pitstops/);
    expect(screen.queryByLabelText("Pitstop")).toBeNull();
  });

  it("drops a delayed response on device switch and presents English controls", async () => {
    h.devices.push(device({ id: "10000000-0000-4000-8000-000000000002", name: "Other", fresh: false }));
    let release: () => void;
    h.sandboxRpc.mockImplementation(name => name === read ? new Promise(resolve => {
      release = () => resolve(response({ stops: [stop] }));
    }) : Promise.resolve(response(null)));
    renderPage(<LanguageContext.Provider value={{ language: "en", setLanguage: vi.fn(), toggleLanguage: vi.fn(), t: s => s }}>
      <PersonalPitwallPage /></LanguageContext.Provider>);
    fireEvent.click(await screen.findByRole("button", { name: /Mijn PC/ }));
    click(/Tyres after driving/);
    click(/Other/);
    await act(async () => release());
    expect(screen.getByRole("button", { name: /Tyres after driving/ })).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByLabelText("Pit stop")).toBeNull();
  });
});

describe("personal Pitwall owner", () => {
  it("requires a new frame after health loss and expires fuel before lap times", async () => {
    const client = new QueryClient();
    const view = render(<QueryClientProvider client={client}><MemoryRouter><PersonalPitwallPage /></MemoryRouter></QueryClientProvider>);
    await checkDeviceHealth(view.container, client, ["personal-pitwall", "detail", "dev-1", "user-1", false]);
  });

  it("removes cached advice on hold while keeping revocation available", async () => {
    h.devices = [device({ share_active: true })];
    const detail = detailFor("dev-1", "Mijn PC");
    const capturedAt = new Date().toISOString();
    h.detail = { ...detail, telemetry: {
      ...detail.telemetry, received_at: capturedAt, captured_at: capturedAt,
      v3_normalized: { ...v3, capturedAt, fuel: { fuelLitres: 50, fuelPerLapLitres: 3, fuelCapacityLitres: 100 } },
    } };
    const client = new QueryClient();
    const view = render(<QueryClientProvider client={client}><MemoryRouter><PersonalPitwallPage /></MemoryRouter></QueryClientProvider>);
    const band = () => view.container.querySelector("[data-pitwall-decision-band]");
    const action = await screen.findByText(/^PIT OVER \d+ RONDES$/);
    expect(action).toBeVisible();
    expect(band()).toContainElement(action);
    expect(band()).toHaveAttribute("data-fuel-source", "connector");
    expect(view.container.querySelector('[data-pitwall-slot="fuel"]')).toHaveTextContent("3.000 L/ronde");
    expect(screen.getByRole("button", { name: /Nieuwe link/ })).toBeEnabled();
    h.updates.mockResolvedValue({ data: [status("dev-1", true)] });
    await client.invalidateQueries({ queryKey: ["simhub", "updates"] });
    await waitFor(() => expect(band()).toBeNull());
    expect(action).not.toBeInTheDocument();
    expect(screen.queryByText(/^PIT OVER/)).toBeNull();
    expect(screen.getByText(/Minimum: 0.4.2.2/)).toBeVisible();
    expect(screen.getByRole("button", { name: /Delen stoppen/ })).toBeEnabled();
    expect(screen.getByRole("button", { name: /Nieuwe link/ })).toBeDisabled();
    expect(screen.getByText(/0 live/i)).toBeVisible();
  });

  it("does not present a missing status as LIVE or a mandatory update", async () => {
    h.updates.mockResolvedValue({ data: [] });
    renderPage(<PersonalPitwallPage />);
    expect(await screen.findByText("Versiestatus onbekend")).toBeVisible();
    expect(screen.getByText(/0 live/i)).toBeVisible();
    expect(screen.queryByText(/Update verplicht/)).toBeNull();
    expect(h.sandboxRpc.mock.calls.some(([name]) => name === "pitwall_sandbox_v1")).toBe(false);
  });

  it("beheert pitstopdelen zonder connector en schrijft nooit vanuit een onbekende voorkeur", async () => {
    h.devices = [];
    let readable = false;
    h.sandboxRpc.mockImplementation(async () => ({
      data: readable ? { source: "policy", poolingEnabled: false } : { source: "unauthenticated", poolingEnabled: false },
      error: null,
    }));
    renderPage(<LanguageContext.Provider value={{ language: "en", setLanguage: vi.fn(), toggleLanguage: vi.fn(), t: s => s }}>
      <PersonalPitwallPage />
    </LanguageContext.Provider>);
    await screen.findByText("Nog geen connector gevonden");
    const button = await screen.findByRole("button", { name: "Share my pit stops · retry" });
    expect(button).not.toHaveAttribute("aria-pressed");
    readable = true;
    fireEvent.click(button);
    await waitFor(() => expect(button).toHaveTextContent("Share my pit stops · off"));
    expect(h.sandboxRpc).toHaveBeenCalledWith("pitwall_pooling_state");
    expect(h.sandboxRpc).not.toHaveBeenCalledWith("pitwall_set_pooling", expect.anything());
  });

  it("stuurt naar de vaste auth-return als er geen sessie is", async () => {
    h.user = null;
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    const LocationProbe = () => {
      const location = useLocation();
      return <div data-testid="auth-location">{location.pathname}{location.search}</div>;
    };
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={["/pitwall"]}>
          <Routes>
            <Route path="/pitwall" element={<PersonalPitwallPage />} />
            <Route path="/auth" element={<LocationProbe />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(await screen.findByTestId("auth-location")).toHaveTextContent("/auth?redirect=/pitwall/");
    h.user = { id: "user-1", email: "owner@example.test" };
  });

  it("toont zonder connector de koppelroute en geen premium dashboard", async () => {
    h.devices = [];
    renderPage(<PersonalPitwallPage />);
    expect(await screen.findByText("Nog geen connector gevonden")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /SimHub koppelen/i })).toHaveAttribute("href", "/simhub-koppelen");
    expect(screen.queryByText("Deel deze race")).not.toBeInTheDocument();
  });

  it("toont op het eigen dashboard dezelfde kaart en gecontroleerde sectoren", async () => {
    const d = detailFor("dev-1", "Mijn PC");
    d.telemetry.v3_normalized = {
      ...v3,
      identity: { ...v3.identity, trackId: 42 },
      paceHistory: {
        schemaRevision: 1,
        observedSessionId: "sim-s5",
        segmentId: "segment-owner",
        transportSessionId: "sess-owner-1",
        updatedAt: nowIso,
        cars: [sectorCar("o1"), sectorCar("o2", 0.3)],
      },
    } as unknown as typeof d.telemetry.v3_normalized;
    h.detail = d;
    renderPage(<PersonalPitwallPage />);
    expect(await screen.findByText("MIJN PITWALL")).toBeInTheDocument();
    expect(document.querySelector('[data-ptp-sectors="known"]')).not.toBeNull();
    expect(document.querySelectorAll('[data-sector-status="verified"]').length).toBeGreaterThanOrEqual(3);
    expect(document.querySelector('[data-ptp-circuit="true"]')).not.toBeNull();
  });

  it("legt uit waarom een sessie niet deelbaar is", async () => {
    h.devices = [device({ shareable: false, shareable_reason: "session_unproven" })];
    renderPage(<PersonalPitwallPage />);
    expect(await screen.findByRole("heading", { name: "Deel deze race" })).toBeInTheDocument();
    expect(screen.getByText(/simulatorsessie kan niet met zekerheid/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Deel deze race/i })).toBeDisabled();
  });

  it("kiest één verse connector automatisch en toont dezelfde premiumweergave", async () => {
    renderPage(<PersonalPitwallPage />);
    expect(await screen.findByRole("heading", { name: "Deel deze race" })).toBeInTheDocument();
    expect(screen.getByText("MIJN PITWALL")).toBeInTheDocument();
    expect(screen.getAllByText(/Spa-Francorchamps/).length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: /Focus mode/i })).toBeInTheDocument();
    // No admin fleet/detail RPC: only the owner sandbox read is allowed here.
    expect(h.sandboxRpc).toHaveBeenCalledWith("pitwall_sandbox_v1", { p_device_id: "dev-1" });
    expect(h.sandboxRpc).not.toHaveBeenCalledWith("get_simhub_fleet", expect.anything());
    expect(h.sandboxRpc).not.toHaveBeenCalledWith("get_simhub_device_details", expect.anything());
  });

  it("laat bij meerdere verse connectors bewust kiezen", async () => {
    h.devices = [device(), device({ id: "dev-2", name: "Laptop", track_name: "Monza" })];
    h.detail = detailFor("dev-2", "Laptop");
    renderPage(<PersonalPitwallPage />);
    expect(await screen.findByText("Welke race bekijk je?")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Deel deze race" })).not.toBeInTheDocument();
    fireEvent.click(screen.getAllByRole("button", { name: /Laptop/ })[0]);
    expect(await screen.findByRole("heading", { name: "Deel deze race" })).toBeInTheDocument();
    expect(screen.getByText("MIJN PITWALL")).toBeInTheDocument();
  });

  it("wacht eerlijk wanneer de gekoppelde connector offline is", async () => {
    h.devices = [device({ fresh: false, online: false, telemetry_received_at: null })];
    renderPage(<PersonalPitwallPage />);
    expect(await screen.findByText("Wachten op live telemetrie")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Deel deze race" })).not.toBeInTheDocument();
  });

  it("maakt een verse fragmentlink, kopieert die en wist hem bij stoppen", async () => {
    h.createPersonalShare.mockResolvedValue({
      ok: true,
      token,
      expires_at: new Date(Date.now() + 3600_000).toISOString(),
      created_at: nowIso,
      session_key: "sess-owner-1",
      track_name: "Spa-Francorchamps",
      track_config: "Endurance",
    });
    h.revokePersonalShare.mockResolvedValue({ ok: true, revoked: 1 });
    renderPage(<PersonalPitwallPage />);
    fireEvent.click(await screen.findByRole("button", { name: /Deel deze race/i }));
    const input = await screen.findByLabelText("Deelbare link") as HTMLInputElement;
    expect(input.value).toBe(`http://localhost:3000/pitwall/shared#t=${token}`);
    expect(window.location.hash).toBe("");
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
    fireEvent.click(screen.getByRole("button", { name: /Kopiëren/i }));
    await waitFor(() => expect(h.copyText).toHaveBeenCalledWith(`http://localhost:3000/pitwall/shared#t=${token}`));
    expect(await screen.findByText("Gekopieerd")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Delen stoppen/i }));
    await waitFor(() => expect(h.revokePersonalShare).toHaveBeenCalledWith("dev-1"));
    await waitFor(() => expect(screen.queryByLabelText("Deelbare link")).not.toBeInTheDocument());
    expect(screen.getByText("niet gedeeld")).toBeInTheDocument();
  });

  it("valt bij OS-delen terug op kopiëren als de share-API ontbreekt", async () => {
    h.createPersonalShare.mockResolvedValue({
      ok: true, token, expires_at: new Date(Date.now() + 3600_000).toISOString(), created_at: nowIso,
      session_key: "sess-owner-1", track_name: "Spa-Francorchamps", track_config: "Endurance",
    });
    h.shareWithOs.mockResolvedValueOnce("unsupported");
    renderPage(<PersonalPitwallPage />);
    fireEvent.click(await screen.findByRole("button", { name: /Deel deze race/i }));
    await screen.findByLabelText("Deelbare link");
    fireEvent.click(screen.getByRole("button", { name: /^Delen$/ }));
    await waitFor(() => expect(h.copyText).toHaveBeenCalled());
  });

  it("opent focus in dezelfde boom en houdt de deelbediening bereikbaar", async () => {
    renderPage(<PersonalPitwallPage />);
    fireEvent.click(await screen.findByRole("button", { name: /Focus mode/i }));
    expect(await screen.findByText("Focus verlaten")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Deel deze race" })).toBeInTheDocument();
    expect(document.querySelector("[data-ptp-focus='true']")).not.toBeNull();
  });
});

describe("personal Pitwall public viewer", () => {
  it("leest de token uit de fragment-url en wist hem direct uit de adresbalk", async () => {
    window.history.replaceState(null, "", `/pitwall/shared#t=${token}`);
    h.readSharedRace.mockResolvedValue(sharedRace());
    renderPage(<PersonalPitwallSharePage />);
    expect(await screen.findByText("LIVE PITWALL")).toBeInTheDocument();
    expect(h.readSharedRace).toHaveBeenCalledWith(token);
    expect(window.location.hash).toBe("");
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
  });

  it("toont dezelfde premiumpanelen zonder archief, pitmutatie of ruwe telemetrie", async () => {
    window.history.replaceState(null, "", `/pitwall/shared#t=${token}`);
    h.readSharedRace.mockResolvedValue(sharedRace());
    renderPage(<PersonalPitwallSharePage />);
    expect(await screen.findByText("LIVE PITWALL")).toBeInTheDocument();
    expect(screen.getAllByText(/Spa-Francorchamps/).length).toBeGreaterThan(0);
    expect(screen.queryByText("Meer analyse")).not.toBeInTheDocument();
    expect(screen.queryByText("Delen stoppen")).not.toBeInTheDocument();
    expect(screen.queryByText("Profielen")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Deel deze race/i })).not.toBeInTheDocument();
  });

  it("toont kaart en gecontroleerde sectortijden uit de publieke projectie", async () => {
    window.history.replaceState(null, "", `/pitwall/shared#t=${token}`);
    h.readSharedRace.mockResolvedValue(sharedRace());
    renderPage(<PersonalPitwallSharePage />);
    expect(await screen.findByText("LIVE PITWALL")).toBeInTheDocument();
    expect(document.querySelector('[data-ptp-circuit-status="available"]')).not.toBeNull();
    expect(document.querySelector('[data-ptp-sectors-status="available"]')).not.toBeNull();
    expect(screen.getByText(/sectoren S1–S3/)).toBeInTheDocument();
    expect(document.querySelector('[data-ptp-sectors="known"]')).not.toBeNull();
    expect(document.querySelectorAll('[data-sector-status="verified"]').length).toBeGreaterThanOrEqual(3);
    expect(screen.getAllByText("37.900").length).toBeGreaterThan(0);
  });

  it("zegt expliciet dat sectoren ontbreken in plaats van een indeling te verzinnen", async () => {
    window.history.replaceState(null, "", `/pitwall/shared#t=${token}`);
    h.readSharedRace.mockResolvedValue(
      sharedRace({
        circuit: { trackId: null, name: "Spa-Francorchamps", config: "Endurance" },
        sectors: { available: false, reason: "no_sector_data", sectorCount: 0, cars: [] },
      }),
    );
    renderPage(<PersonalPitwallSharePage />);
    expect(await screen.findByText("LIVE PITWALL")).toBeInTheDocument();
    expect(document.querySelector('[data-ptp-circuit-status="unavailable"]')).not.toBeNull();
    expect(document.querySelector('[data-ptp-sectors-status="unavailable"]')).not.toBeNull();
    expect(screen.getByText(/sectortijden niet beschikbaar/)).toBeInTheDocument();
    expect(document.querySelector('[data-ptp-sectors="unknown"]')).not.toBeNull();
  });

  it("ondersteunt focus/fullscreen ook op de publieke pagina", async () => {
    window.history.replaceState(null, "", `/pitwall/shared#t=${token}`);
    h.readSharedRace.mockResolvedValue(sharedRace());
    renderPage(<PersonalPitwallSharePage />);
    fireEvent.click(await screen.findByRole("button", { name: /Focus mode/i }));
    expect(await screen.findByText("Focus verlaten")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Volledig scherm/i })).toBeInTheDocument();
    expect(screen.queryByText("Profielen")).not.toBeInTheDocument();
  });

  it("wist de race zichtbaar zodra de volgende poll zegt dat delen gestopt is", async () => {
    window.history.replaceState(null, "", `/pitwall/shared#t=${token}`);
    h.readSharedRace
      .mockResolvedValueOnce(sharedRace())
      .mockResolvedValue({ ok: false, code: "ended" });
    renderPage(<PersonalPitwallSharePage />);
    expect(await screen.findByText("LIVE PITWALL")).toBeInTheDocument();
    const callsAfterLive = h.readSharedRace.mock.calls.length;

    // A hidden tab does not fetch; returning to the tab fetches immediately.
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.readSharedRace.mock.calls.length).toBe(callsAfterLive);
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    document.dispatchEvent(new Event("visibilitychange"));

    expect(await screen.findByText("Delen gestopt")).toBeInTheDocument();
    expect(screen.queryByText(/Spa-Francorchamps/)).not.toBeInTheDocument();
    expect(screen.queryByText("LIVE PITWALL")).not.toBeInTheDocument();
  });

  it("wist data bij een netwerkfout en biedt opnieuw proberen", async () => {
    window.history.replaceState(null, "", `/pitwall/shared#t=${token}`);
    h.readSharedRace
      .mockResolvedValueOnce(sharedRace())
      .mockRejectedValue(new Error("netwerk"));
    renderPage(<PersonalPitwallSharePage />);
    expect(await screen.findByText("LIVE PITWALL")).toBeInTheDocument();
    document.dispatchEvent(new Event("visibilitychange"));
    expect(await screen.findByText("Verbinding verbroken")).toBeInTheDocument();
    expect(screen.queryByText(/Spa-Francorchamps/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Opnieuw proberen/i })).toBeInTheDocument();
  });

  it("weigert een ontbrekende of ongeldige fragmenttoken zonder RPC", () => {
    window.history.replaceState(null, "", "/pitwall/shared");
    renderPage(<PersonalPitwallSharePage />);
    expect(screen.getByText("Deze link is ongeldig")).toBeInTheDocument();
    expect(h.readSharedRace).not.toHaveBeenCalled();
  });
});
it("uses owner-session laps, not the last slow in-lap",async()=>{
 const detail=detailFor("dev-1","Mijn PC");
 const capturedAt=new Date().toISOString();
 detail.telemetry.captured_at=detail.telemetry.received_at=capturedAt;
 detail.telemetry.v3_normalized={...v3,capturedAt,timing:{...v3.timing,lastLapTimeSeconds:363},fuel:{fuelLitres:50,fuelPerLapLitres:3}} as typeof v3;
 h.detail=detail;
 h.sandboxRpc.mockResolvedValue({data:{device:{id:"dev-1"},v3_normalized:v3,
   lap_samples:[89,90,91,363].map((seconds,i)=>({lap:i+15,seconds,driver:"Vincent"}))},error:null});
 const view=renderPage(<PersonalPitwallPage/>);
 await waitFor(()=>expect(view.container.querySelector("[data-pitwall-decision-band]")).toHaveTextContent("PIT OVER"));
 expect(view.container.querySelector('[data-pitwall-slot="fuel"]')).toHaveTextContent(/Tot finish excl. reserve120[.,]0L/);
});it("withholds a timed finish when slow laps outnumber representative laps",async()=>{
 const detail=detailFor("dev-1","Mijn PC");
 const capturedAt=new Date().toISOString();
 detail.telemetry.captured_at=detail.telemetry.received_at=capturedAt;
 detail.telemetry.v3_normalized={...v3,capturedAt,timing:{...v3.timing,lastLapTimeSeconds:364},fuel:{fuelLitres:50,fuelPerLapLitres:3}} as typeof v3;
 h.detail=detail;
 h.sandboxRpc.mockResolvedValue({data:{device:{id:"dev-1"},v3_normalized:v3,
   lap_samples:[89,363,364].map((seconds,i)=>({lap:i+16,seconds,driver:"Vincent"}))},error:null});
 const view=renderPage(<PersonalPitwallPage/>);
 await waitFor(()=>expect(view.container.querySelector("[data-pitwall-decision-band]")).toHaveTextContent("PIT OVER"));
 expect(view.container.querySelector('[data-pitwall-slot="fuel"]')).not.toHaveTextContent("Tot finish excl. reserve");
});it("withholds a timed finish without a best and only two similar laps",async()=>{
 const detail=detailFor("dev-1","Mijn PC");
 const capturedAt=new Date().toISOString();
 detail.telemetry.captured_at=detail.telemetry.received_at=capturedAt;
 detail.telemetry.v3_normalized={...v3,capturedAt,timing:{...v3.timing,bestLapTimeSeconds:0,lastLapTimeSeconds:364},fuel:{fuelLitres:50,fuelPerLapLitres:3}} as typeof v3;
 h.detail=detail;
 h.sandboxRpc.mockResolvedValue({data:{device:{id:"dev-1"},v3_normalized:v3,
   lap_samples:[363,364].map((seconds,i)=>({lap:i+17,seconds,driver:"Vincent"}))},error:null});
 const view=renderPage(<PersonalPitwallPage/>);
 await waitFor(()=>expect(view.container.querySelector("[data-pitwall-decision-band]")).toHaveTextContent("PIT OVER"));
 expect(view.container.querySelector('[data-pitwall-slot="fuel"]')).not.toHaveTextContent("Tot finish excl. reserve");
});