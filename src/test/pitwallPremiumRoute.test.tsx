import { checkDeviceHealth } from "./deviceHealthTransitions";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import PitwallDeviceTestPage from "@/pages/PitwallDeviceTestPage";

/**
 * Route-isolatie en bediening van de premium testweergave. De klassieke
 * weergave moet exact hetzelfde blijven; de nieuwe weergave is alleen op deze
 * testroute de standaard en kent een blijvende lokale keuze plus URL-noodrem.
 */

vi.mock("@/components/Navbar", () => ({ default: () => <nav data-testid="navbar" /> }));
vi.mock("@/components/Footer", () => ({ default: () => <footer data-testid="footer" /> }));
vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ user: { id: "user-1" }, isSuperAdmin: true, loading: false, rolesLoading: false }),
}));

const nowIso = new Date().toISOString();

const v3 = {
  capturedAt: nowIso,
  identity: {
    currentDriverName: "Vincent",
    carName: "Porsche 911 GT3 R",
    trackName: "Fuji GP",
    trackConfig: "Grand Prix",
  },
  session: { isInCar: true, sessionTimeRemainingSeconds: 4200, sessionTimeSeconds: 1800 },
  timing: { lastLapTimeSeconds: 102.4, bestLapTimeSeconds: 101.8, completedLaps: 18 },
  position: { position: 3, classPosition: 3, gapToLeaderSeconds: 12.3 },
  vehicle: {
    speedKph: 210,
    rpm: 7000,
    gear: "4",
    tyreDataMode: "last_available",
    temperatureUnit: "C",
    pressureUnit: "psi",
    frontLeft: { wearPercent: 88, temperature: 84, pressure: 26 },
    frontRight: { wearPercent: 86, temperature: 85, pressure: 26 },
    rearLeft: { wearPercent: 91, temperature: 80, pressure: 25 },
    rearRight: { wearPercent: 90, temperature: 81, pressure: 25 },
  },
  fuel: { fuelLitres: 55.4 },
  opponents: [
    { id: "p1", position: 1, classPosition: 1, carClass: "GT3", carNumber: "11", driverName: "A. Leader", teamName: "Apex", lastLapSeconds: 101.2, bestLapSeconds: 100.9, gapToPlayerSeconds: -12.3, connected: true },
    { id: "p2", position: 2, classPosition: 2, carClass: "GT3", carNumber: "12", driverName: "B. Chase", teamName: "Chase Racing", lastLapSeconds: 101.8, bestLapSeconds: 101.4, gapToPlayerSeconds: -4.2, connected: true },
    { id: "me", position: 3, classPosition: 3, carClass: "GT3", carNumber: "17", driverName: "Vincent", teamName: "3SM Endurance", lastLapSeconds: 102.4, bestLapSeconds: 101.8, gapToPlayerSeconds: 0, connected: true, isPlayer: true },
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
    last_session_id: "s1",
    last_sequence: 9,
    endurance_event_id: null,
    endurance_team_id: null,
    endurance_binding_source: null,
    paired_at: nowIso,
  },
  health: {
    connector_version: "0.7.6.1",
    simhub_version: "9.0",
    game_connected: true,
    telemetry_available: true,
    raw_data_available: true,
    raw_telemetry_available: true,
    session_time_read_ok: true,
    session_time_seconds: 1,
    session_time_reader: "simhub",
    sequence: 9,
    client_last_telemetry_attempt_utc: nowIso,
    client_last_successful_ingest_utc: nowIso,
    client_last_ingest_http_status: 200,
    diagnostic_code: "ok",
    updater_state: "current",
    updater_current_version: "0.7.6.1",
    updater_target_version: null,
    last_update_result: "ok",
    last_update_utc: nowIso,
    client_reported_at_utc: nowIso,
    received_at: nowIso,
  },
  telemetry: {
    device_id: id,
    owner_user_id: "user-1",
    session_id: `session-${id}`,
    sequence: 9,
    captured_at: nowIso,
    received_at: nowIso,
    connector_id: "connector-1",
    simhub_version: "9.0",
    game: "iRacing",
    telemetry: {},
    endurance_event_id: null,
    endurance_team_id: null,
    driver_id: "Vincent",
    current_driver_id: "Vincent",
    current_driver_name: "Vincent",
    car_id: "porsche",
    car_name: "Porsche 911 GT3 R",
    track_name: "Fuji GP",
    track_config: "Grand Prix",
    race_run_id: null,
    v3_normalized: v3,
  },
  endurance_event: null,
  endurance_team: null,
  diagnostic_events: [],
});

const fleetRow = (id: string, name: string, online = true) => ({
  device_id: id,
  device_name: name,
  device_status: "active_binding",
  device_role: "primary",
  revoked_at: null,
  last_seen_at: nowIso,
  endurance_event_id: null,
  endurance_team_id: null,
  endurance_binding_source: null,
  endurance_event_name: null,
  endurance_team_name: null,
  connector_version: "0.7.6.1",
  simhub_version: "9.0",
  game_connected: online,
  telemetry_available: online,
  diagnostic_code: "ok",
  health_received_at: online ? nowIso : "2026-01-01T00:00:00.000Z",
  updater_state: "current",
  updater_current_version: "0.7.6.1",
  updater_target_version: null,
  last_update_result: "ok",
  last_update_utc: nowIso,
  telemetry_received_at: online ? nowIso : null,
  telemetry_game: online ? "iRacing" : null,
  telemetry_car_name: online ? "Porsche 911 GT3 R" : null,
  telemetry_track_name: online ? "Fuji GP" : null,
  telemetry_driver_name: online ? "Vincent" : null,
});

const fleet = [fleetRow("device-1", "DESKTOP-GR4NN00"), fleetRow("device-2", "BEEST", false)];
const details: Record<string, ReturnType<typeof detailFor>> = {
  "device-1": detailFor("device-1", "DESKTOP-GR4NN00"),
  "device-2": detailFor("device-2", "BEEST"),
};

let minimum: string | null = null;
let upgraded = false;
let slowLap=false;
const calls = vi.fn();
const rpc = vi.fn(async (fn: string, args: Record<string, unknown> = {}) => {
  calls(fn, args);
  if (fn === "get_simhub_update_fleet") return { data: fleet.map(row => ({
    device_id: row.device_id, installed: upgraded && row.device_id === "device-1" ? minimum : row.connector_version,
    minimum: row.device_id === "device-1" ? minimum : null, recommended: null,
    required: !!minimum && !upgraded && row.device_id === "device-1", available: false,
  })), error: null };
  if (fn === "get_simhub_fleet") return { data: fleet, error: null };
  if (fn === "get_simhub_device_details") {
    const id = String(args.p_device_id ?? "");
    return { data: details[id] ?? details["device-1"], error: null };
  }
  if (fn === "pitwall_sandbox_v1" && slowLap) return {data:{device:{id:"device-1"},v3_normalized:{transportSessionId:"session-device-1"},
    lap_samples:[89,90,91,363].map((seconds,i)=>({lap:i+15,seconds,driver:"Vincent"}))},error:null};
  if (fn === "pitwall_sandbox_v1") {
    return {
      data: {
        drivers: [{ name: "Vincent" }],
        lap_samples: [
          { lap: 16, seconds: 101.8, driver: "Vincent" },
          { lap: 17, seconds: 102.1, driver: "Vincent" },
          { lap: 18, seconds: 102.4, driver: "Vincent" },
        ],
        pace: { fastest: 101.8, median: 102.1, count: 3 },
      },
      error: null,
    };
  }
  if (fn === "get_pitwall_tyre_stops") {
    return { data: { sessionKey: "session-device-1", stops: [] }, error: null };
  }
  if (fn === "tyre_coverage") return { data: [], error: null };
  if (fn === "pitwall_tyre_estimate_v2") return { data: null, error: { code: "PGRST202", message: "niet beschikbaar" } };
  if (fn === "pitwall_tyre_estimate_v1") return { data: null, error: { code: "PGRST202", message: "niet beschikbaar" } };
  return { data: null, error: { code: "PGRST202", message: "niet beschikbaar in deze test" } };
});

const channel = { on: () => channel, subscribe: () => channel };

vi.mock("@/integrations/supabase/client", () => {
  const client = {
    // Echte Supabase-clientmethoden leven op het prototype en verliezen `this`
    // zodra je ze losknipt. Deze mock doet hetzelfde, zodat de route-tests een
    // gedetacheerde `rpc` hard laten falen in plaats van hem te verbergen.
    rpc(this: unknown, ...args: unknown[]) {
      if (this !== client) throw new TypeError("supabase.rpc must be called with the client as receiver");
      return rpc(...(args as [string, Record<string, unknown>]));
    },
    channel: () => channel,
    removeChannel: () => undefined,
  };
  return { supabase: client };
});

const renderPage = async (entry = "/admin/pitwall-test") => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[entry]}>
        <PitwallDeviceTestPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  const device = await screen.findByRole("button", { name: /DESKTOP-GR4NN00/ });
  fireEvent.click(device);
  return { view, client };
};

const chooseClassic = async (view: ReturnType<typeof render>) => {
  const device = await screen.findByRole("button", { name: /DESKTOP-GR4NN00/ });
  fireEvent.click(device);
  await waitFor(() => expect(view.container.querySelector('[data-pitwall-look="true"]')).not.toBeNull());
};

const originalMatchMedia = window.matchMedia;

beforeEach(() => {
  localStorage.clear();
  minimum = null;
  upgraded = false;
  calls.mockClear();
  window.matchMedia = originalMatchMedia;
});

afterEach(() => {
  localStorage.clear();
  window.matchMedia = originalMatchMedia;
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

const premiumShell = (view: ReturnType<typeof render>) => view.container.querySelector(".ptp-root");

describe("pitwall-test premium — alleen op de testroute, klassiek blijft klassiek", () => {
  it("toont geen laadflits tijdens achtergrondpolls en bewaart de selectie", async () => {
    const { view, client } = await renderPage();
    await waitFor(() => expect(premiumShell(view)).not.toBeNull());
    const root = premiumShell(view);
    const selected = view.container.querySelector('.ptp-device[aria-pressed="true"]');
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    rpc.mockImplementationOnce(async () => { await pending; return { data: fleet, error: null }; });
    rpc.mockImplementationOnce(async () => { await pending; return { data: details["device-1"], error: null }; });
    const polls = Promise.all(["fleet", "device"].map((key) => client.refetchQueries({ queryKey: ["pitwall-test", key] })));
    try {
      await waitFor(() => expect(client.isFetching({ queryKey: ["pitwall-test"] })).toBeGreaterThanOrEqual(2));
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
      expect(view.container.querySelector(".ptp-dock-loading")).toBeNull();
      expect(root?.querySelector(".ptp-meta-refresh")).not.toBeVisible();
      expect(view.container.querySelector('.ptp-device[aria-pressed="true"]')).toBe(selected);
      expect(premiumShell(view)).toBe(root);
    } finally {
      release();
      await polls;
    }
  });

  it.each(["", "?pitwallView=classic"])("requires a new frame after health loss and expires fuel before lap times %s", async suffix => {
    const { view, client } = await renderPage(`/admin/pitwall-test${suffix}`);
    await checkDeviceHealth(view.container, client, ["pitwall-test", "device", "device-1", "user-1"]);
  });

  it("gebruikt bij uitval het vrijgekomen stopvak voor de melding, zonder oud advies", async () => {
    vi.stubGlobal("ResizeObserver", class {
      constructor(private callback: ResizeObserverCallback) {}
      observe(target: Element) {
        this.callback([{
          target, borderBoxSize: [{ blockSize: 123, inlineSize: 400 }],
          contentRect: target.getBoundingClientRect(), contentBoxSize: [], devicePixelContentBoxSize: [],
        }], this);
      }
      unobserve() {}
      disconnect() {}
    });
    const { view, client } = await renderPage();
    await waitFor(() => expect(premiumShell(view)).not.toBeNull());
    const root = premiumShell(view)!;
    const key = ["pitwall-test", "device", "device-1", "user-1"];
    const detail = details["device-1"];
    const frame = (iso: string, fuelLitres: number) => client.setQueryData(key, {
      ...detail, telemetry: { ...detail.telemetry, received_at: iso, captured_at: iso,
        v3_normalized: { ...v3, capturedAt: iso, fuel: { fuelLitres, fuelPerLapLitres: 3, fuelCapacityLitres: 100 } } },
    });
    const call = () => root.querySelector('[data-pitwall-decision-band]');
    frame(new Date().toISOString(), 50);
    await waitFor(() => expect(call()).toHaveTextContent(/PIT OVER \d+ RONDES/));
    expect(call()).toBeVisible();
    const kpi = root.querySelector<HTMLElement>('.ptp-kpi')!;
    expect(kpi).toHaveTextContent('1:42.400');
    expect(kpi.nextElementSibling).toBe(call());
    const summary = call()!.querySelector('summary')!;
    expect(summary).toHaveTextContent('Details');
    expect(summary.parentElement).not.toHaveAttribute('open');
    fireEvent.click(summary);
    expect(summary.parentElement).toHaveAttribute('open');
    expect(call()!.querySelector('.pitwall-call-context')).toBeVisible();
    frame(new Date(Date.now() - 20_000).toISOString(), 50);
    await waitFor(() => expect(root.querySelector('[data-pitwall-connection="stale"]')).not.toBeNull());
    expect(root.querySelector('.ptp-pit-benchmark [role="status"]')).toHaveTextContent(/meting|telemetrie/);
    expect(call()).toBeNull();
    expect(summary).not.toBeInTheDocument();
    expect(kpi.nextElementSibling).toBe(root.querySelector('.ptp-pit-benchmark'));
    expect(root).not.toHaveTextContent(/PIT OVER|GEEN ADVIES|Bijtanken/);
    expect(root.querySelector('.ptp-kpi')).toBe(kpi);
    expect(kpi).not.toHaveTextContent('1:42.400');
    expect(kpi.style.getPropertyValue("--ptp-live-height")).toBe("123px");
    fireEvent.resize(window);
    expect(kpi.style.getPropertyValue("--ptp-live-height")).toBe("");
    frame(new Date().toISOString(), 3);
    await waitFor(() => expect(call()).toHaveTextContent('PIT DEZE RONDE'));
    expect(call()).toBeVisible();
    expect(call()!.querySelector('details')).not.toHaveAttribute('open');
    expect(root.querySelector('.ptp-kpi')).toBe(kpi);
    expect(kpi).toHaveTextContent('1:42.400');
    expect(kpi.nextElementSibling).toBe(call());
    expect(root.querySelector('.ptp-pit-benchmark [role="status"]')).toBeNull();
  });

  it.each(["", "?pitwallView=classic"])("blocks fresh telemetry until the connector meets the minimum %s", async suffix => {
    minimum = "0.7.6.2";
    const { view, client } = await renderPage(`/admin/pitwall-test${suffix}`);
    await waitFor(() => expect(view.container.textContent).toContain("Update verplicht · telemetrie geblokkeerd"));
    expect(view.container.querySelector('[data-pitwall-slot="standings"]')).toBeNull();
    expect(view.container.textContent).not.toContain("LIVE TELEMETRIE");
    expect(view.container.querySelector('[data-pitwall-decision-band]')).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /BEEST/ }));
    await waitFor(() => expect(view.container.querySelector('[data-pitwall-slot="standings"]')).not.toBeNull());
    fireEvent.click(screen.getByRole("button", { name: /DESKTOP-GR4NN00/ }));
    await waitFor(() => expect(view.container.querySelector('[data-pitwall-slot="standings"]')).toBeNull());
    const detail = details["device-1"];
    const next = { ...detail, health: { ...detail.health, connector_version: minimum } };
    await act(async () => {
      client.setQueryData(["pitwall-test", "device", "device-1", "user-1"], next);
      upgraded = true;
      await client.invalidateQueries({ queryKey: ["simhub", "updates"] });
    });
    await waitFor(() => expect(view.container.querySelector('[data-pitwall-slot="standings"]')).not.toBeNull());
    expect(view.container.textContent).not.toContain("Update verplicht");
    await act(async () => {
      client.setQueryData(["pitwall-test", "device", "device-1", "user-1"], {
        ...next, health: { ...next.health, client_last_ingest_http_status: 403 },
      });
    });
    expect(await screen.findByText("Telemetrie geweigerd")).toBeVisible();
    expect(view.container.textContent).not.toContain("Update verplicht");
    expect(view.container.querySelector('[data-pitwall-slot="standings"]')).toBeNull();
  });

  it("opent standaard de nieuwe weergave met dock, timing, vier panelen, pitstops en bandenmodel", async () => {
    const { view } = await renderPage();

    await waitFor(() => expect(premiumShell(view)).not.toBeNull());
    expect(screen.queryByText("Pitwall Test — live device data")).toBeNull();
    expect(screen.getByText(/Gekoppelde profielen/)).toBeTruthy();
    expect(view.container.querySelector(".ptp-dock")?.textContent).toContain("BEEST");
    expect(view.container.querySelector("[data-premium-timing]")).not.toBeNull();
    expect(view.container.querySelectorAll("[data-premium-timing] tbody tr[data-timing-row-id]").length).toBe(3);

    const slots = ["standings", "pace", "my-session", "fuel", "tyres", "trackmap", "tyrestop"];
    expect(slots.filter((slot) => !view.container.querySelector(`[data-pitwall-slot="${slot}"]`))).toEqual([]);
    expect(view.container.querySelector("[data-pitwall-tyre-model]")).not.toBeNull();
    expect(view.container.querySelector("[data-pitwall-tyre-range]")).not.toBeNull();
    expect(view.container.textContent).toContain("Zo ziet de vraag eruit");
    expect(screen.getByText("Mijn sessie")).toBeTruthy();
    // De pitbevestiging schrijft echte antwoorden; "read-only" zou liegen.
    expect(view.container.textContent).toContain("LIVE TELEMETRIE · 1s polling");
    expect(view.container.textContent).not.toContain("READ-ONLY");
    expect(view.container.textContent).not.toContain("niets opgeslagen");
  });

  it("gebruikt een apparaatnaam nooit als automodel wanneer beide modelbronnen ontbreken", async () => {
    const original = details["device-1"];
    const missing = structuredClone(original);
    Object.assign(missing.telemetry, { car_name: null });
    Object.assign(missing.telemetry.v3_normalized.identity, { carName: null });
    details["device-1"] = missing;
    try {
      const { view } = await renderPage();
      await waitFor(() => expect(view.container.querySelector('[data-premium-own-row] .ptp-col-car')).not.toBeNull());
      expect(view.container.querySelector('[data-premium-own-row] .ptp-col-car')?.textContent).toBe("—");
    } finally {
      details["device-1"] = original;
    }
  });

  it("haalt fleet, device-detail en sandbox met de gebonden client op", async () => {
    await renderPage();

    await waitFor(() => {
      expect(calls.mock.calls.some(([fn]) => fn === "get_simhub_fleet")).toBe(true);
      expect(calls).toHaveBeenCalledWith("get_simhub_device_details", { p_device_id: "device-1" });
      expect(calls).toHaveBeenCalledWith("pitwall_sandbox_v1", { p_device_id: "device-1" });
    });
  });

  it("blijft showExample in de pitbevestiging echt bedienbaar", async () => {
    await renderPage();
    const button = await screen.findByRole("button", { name: "Banden gewisseld" });
    fireEvent.click(button);
    expect(await screen.findByText(/Voorbeeld — “Banden gewisseld” is niet opgeslagen/)).toBeTruthy();
  });

  it("blijft via ?pitwallView=classic exact de klassieke weergave tonen", async () => {
    const { view } = await renderPage("/admin/pitwall-test?pitwallView=classic");
    await chooseClassic(view);

    expect(premiumShell(view)).toBeNull();
    expect(view.container.querySelector('[data-pitwall-look="true"]')).not.toBeNull();
    expect(view.container.querySelector("[data-premium-timing]")).toBeNull();
    expect(screen.getByText("Pitwall Test — live device data")).toBeTruthy();
    // De terugschakelaar moet onder de vaste 64px-navbar bereikbaar blijven.
    expect(view.container.querySelector("[data-pitwall-test-controls]")).toHaveStyle({ marginTop: "64px" });
    expect(screen.getByText("Gekoppelde SimHub profielen")).toBeTruthy();
    expect(view.container.querySelector("[data-pitwall-slot='standings']")).not.toBeNull();
  });

  it("wisselt met de knoppen en onthoudt de keuze lokaal", async () => {
    const first = await renderPage();
    await waitFor(() => expect(premiumShell(first.view)).not.toBeNull());

    fireEvent.click(screen.getByRole("button", { name: "Klassiek" }));
    await waitFor(() => expect(premiumShell(first.view)).toBeNull());
    expect(first.view.container.querySelector('[data-pitwall-look="true"]')).not.toBeNull();
    expect(localStorage.getItem("3sm.pitwall-test.view.v1")).toBe("classic");

    first.view.unmount();

    const second = await renderPage();
    await chooseClassic(second.view);
    expect(premiumShell(second.view)).toBeNull();
    expect(screen.getByText("Pitwall Test — live device data")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Nieuw" }));
    await waitFor(() => expect(premiumShell(second.view)).not.toBeNull());
    expect(localStorage.getItem("3sm.pitwall-test.view.v1")).toBe("premium");
  });

  it("laat een URL-override zien en heft hem op bij een bewuste klik", async () => {
    localStorage.setItem("3sm.pitwall-test.view.v1", "premium");
    const { view } = await renderPage("/admin/pitwall-test?pitwallView=classic");
    await chooseClassic(view);
    expect(screen.getByText(/URL-override actief/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Nieuw" }));
    await waitFor(() => expect(premiumShell(view)).not.toBeNull());
    expect(screen.queryByText(/URL-override actief/)).toBeNull();
    expect(localStorage.getItem("3sm.pitwall-test.view.v1")).toBe("premium");
  });

  it("houdt de bewegingkeuze lokaal en respecteert prefers-reduced-motion", async () => {
    const first = await renderPage();
    await waitFor(() => expect(premiumShell(first.view)).not.toBeNull());
    const motion = screen.getByRole("button", { name: "Beweging" });
    expect(motion).toHaveAttribute("aria-pressed", "true");

    fireEvent.click(motion);
    await waitFor(() => expect(motion).toHaveAttribute("aria-pressed", "false"));
    expect(localStorage.getItem("3sm.pitwall-test.motion.v1")).toBe("off");
    expect(premiumShell(first.view)?.getAttribute("data-motion")).toBe("off");
    first.view.unmount();

    localStorage.removeItem("3sm.pitwall-test.motion.v1");

    window.matchMedia = ((query: string) => ({
      matches: query.includes("prefers-reduced-motion"),
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })) as typeof window.matchMedia;

    const reduced = await renderPage();
    await waitFor(() => expect(premiumShell(reduced.view)).not.toBeNull());
    const reducedMotion = screen.getByRole("button", { name: "Beweging" });
    expect(reducedMotion).toHaveAttribute("aria-pressed", "false");
    expect(reducedMotion).toBeDisabled();
    expect(premiumShell(reduced.view)?.getAttribute("data-motion")).toBe("off");
  });

  it("laat de apparaatdock een ander echt profiel kiezen", async () => {
    const { view } = await renderPage();
    await waitFor(() => expect(premiumShell(view)).not.toBeNull());
    expect(view.container.querySelector(".ptp-mast-title h1")?.textContent).toBe("DESKTOP-GR4NN00");

    fireEvent.click(within(view.container.querySelector(".ptp-dock") as HTMLElement).getByRole("button", { name: /BEEST/ }));
    await waitFor(() => expect(view.container.querySelector(".ptp-mast-title h1")?.textContent).toBe("BEEST"));
    expect(calls).toHaveBeenCalledWith("get_simhub_device_details", { p_device_id: "device-2" });
  });
});

describe("pitwall-test — geen klassieke regressie in dezelfde run", () => {
  it("houdt de klassieke DOM en dezelfde autorisatie/queries beschikbaar", async () => {
    const { view } = await renderPage("/admin/pitwall-test?pitwallView=classic");
    await chooseClassic(view);
    expect(view.container.querySelector("[data-pitwall-test-premium]")).toBeNull();
    expect(view.container.querySelector('[data-pitwall-slot="trackmap"]')).not.toBeNull();
    expect(view.container.querySelector('[data-pitwall-slot="my-session"]')).not.toBeNull();
    expect(calls.mock.calls.some(([fn]) => fn === "get_simhub_fleet")).toBe(true);
    expect(calls).toHaveBeenCalledWith("get_simhub_device_details", { p_device_id: "device-1" });
    expect(calls).toHaveBeenCalledWith("pitwall_sandbox_v1", { p_device_id: "device-1" });
  });
});

describe("pitwall-test premium — focusweergave is presentatie op dezelfde boom", () => {
  const enterFocus = async (view: ReturnType<typeof render>) => {
    await waitFor(() => expect(premiumShell(view)).not.toBeNull());
    const entry = screen.getByRole("button", { name: "Focus mode" });
    expect(entry).toBeInstanceOf(HTMLButtonElement);
    fireEvent.click(entry);
    await waitFor(() => expect(view.container.querySelector('[data-ptp-focus="true"]')).not.toBeNull());
    return entry;
  };


  it("houdt hetzelfde dashboard, dezelfde rijder en dezelfde telemetrie bij focus aan/uit", async () => {
    const { view } = await renderPage();
    await waitFor(() => expect(premiumShell(view)).not.toBeNull());

    const premiumNode = premiumShell(view);
    const driverRow = view.container.querySelector("tbody tr[data-timing-row-id]");
    const driverBefore = view.container.querySelector(".ptp-mast-title h1")?.textContent;
    const detailCallsBefore = calls.mock.calls.filter(([fn]) => fn === "get_simhub_device_details").length;

    await enterFocus(view);

    expect(view.container.querySelector('[data-ptp-focus="true"]')).not.toBeNull();
    expect(premiumShell(view)).toBe(premiumNode);
    expect(view.container.querySelector("tbody tr[data-timing-row-id]")).toBe(driverRow);
    expect(view.container.querySelector(".ptp-mast-title h1")?.textContent).toBe(driverBefore);
    expect(view.container.textContent).toContain("Vincent");
    expect(calls.mock.calls.filter(([fn]) => fn === "get_simhub_device_details").length).toBe(detailCallsBefore);
    // De focusweergave is een echte presentatie: navbar/footer en testdock wijken,
    // maar het apparaat en de gekozen coureur blijven exact hetzelfde.
    expect(screen.queryByTestId("navbar")).toBeNull();
    expect(screen.queryByTestId("footer")).toBeNull();
    expect(view.container.querySelector(".ptp-dock")).not.toBeVisible();
    expect(screen.getByRole("button", { name: "Focus verlaten" })).toHaveFocus();

    fireEvent.click(screen.getByRole("button", { name: "Focus verlaten" }));
    await waitFor(() => expect(view.container.querySelector('[data-ptp-focus="true"]')).toBeNull());
    expect(screen.getByTestId("navbar")).toBeTruthy();
    expect(screen.getByTestId("footer")).toBeTruthy();
    expect(premiumShell(view)).toBe(premiumNode);
    await waitFor(() => expect(screen.getByRole("button", { name: "Focus mode" })).toHaveFocus());
  });

  it("houdt profielkeuze en archief bereikbaar zonder de focus te verlaten", async () => {
    const { view } = await renderPage();
    await enterFocus(view);

    fireEvent.click(screen.getByRole("button", { name: /Profielen/ }));
    const dock = view.container.querySelector("#ptp-focus-profiles") as HTMLElement;
    expect(dock).not.toHaveAttribute("hidden");
    fireEvent.click(within(dock).getByRole("button", { name: /BEEST/ }));
    await waitFor(() => expect(view.container.querySelector(".ptp-mast-title h1")?.textContent).toBe("BEEST"));
    expect(view.container.querySelector('[data-ptp-focus="true"]')).not.toBeNull();
    expect(calls).toHaveBeenCalledWith("get_simhub_device_details", { p_device_id: "device-2" });

    const scrollIntoView = vi.fn();
    const archive = view.container.querySelector("[data-ptp-archive]") as HTMLElement;
    archive.scrollIntoView = scrollIntoView;
    fireEvent.click(screen.getByRole("button", { name: "Archief" }));
    expect(scrollIntoView).toHaveBeenCalled();
    expect(archive).toHaveFocus();
    expect(archive.textContent).toContain("Coureurs op dit apparaat");
    expect(view.container.querySelector('[data-ptp-focus="true"]')).not.toBeNull();
  });

  it("verlaat de focus met Escape en zet de focus terug op de ingang", async () => {
    const { view } = await renderPage();
    const entry = await enterFocus(view);

    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(view.container.querySelector('[data-ptp-focus="true"]')).toBeNull());
    await waitFor(() => expect(entry).toHaveFocus());
    expect(screen.getByTestId("navbar")).toBeTruthy();
  });

  it("verlaat focus en fullscreen netjes wanneer de klassieke weergave gekozen wordt", async () => {
    const shell = document.createElement("div");
    let fullscreenElement: Element | null = null;
    const requestFullscreen = vi.fn(async () => {
      fullscreenElement = document.querySelector('[data-ptp-focus-shell="true"]');
      document.dispatchEvent(new Event("fullscreenchange"));
    });
    const exitFullscreen = vi.fn(async () => {
      fullscreenElement = null;
      document.dispatchEvent(new Event("fullscreenchange"));
    });
    const requestDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "requestFullscreen");
    const exitDescriptor = Object.getOwnPropertyDescriptor(document, "exitFullscreen");
    const elementDescriptor = Object.getOwnPropertyDescriptor(document, "fullscreenElement");
    const enabledDescriptor = Object.getOwnPropertyDescriptor(document, "fullscreenEnabled");
    Object.defineProperty(HTMLElement.prototype, "requestFullscreen", { configurable: true, value: requestFullscreen });
    Object.defineProperty(document, "exitFullscreen", { configurable: true, value: exitFullscreen });
    Object.defineProperty(document, "fullscreenElement", { configurable: true, get: () => fullscreenElement });
    Object.defineProperty(document, "fullscreenEnabled", { configurable: true, value: true });
    try {
      const { view } = await renderPage();
      await enterFocus(view);
      fireEvent.click(screen.getByRole("button", { name: "Volledig scherm" }));
      await waitFor(() => expect(screen.getByRole("button", { name: "Volledig scherm" })).toHaveAttribute("aria-pressed", "true"));

      fireEvent.click(screen.getByRole("button", { name: /Profielen/ }));
      fireEvent.click(screen.getByRole("button", { name: "Klassiek" }));
      await waitFor(() => expect(premiumShell(view)).toBeNull());
      await waitFor(() => expect(view.container.querySelector('[data-ptp-focus="true"]')).toBeNull());
      expect(view.container.querySelector('[data-pitwall-look="true"]')).not.toBeNull();
      expect(screen.getByText("Pitwall Test — live device data")).toBeTruthy();
      expect(exitFullscreen).toHaveBeenCalled();
    } finally {
      if (requestDescriptor) Object.defineProperty(HTMLElement.prototype, "requestFullscreen", requestDescriptor);
      else delete (HTMLElement.prototype as { requestFullscreen?: unknown }).requestFullscreen;
      if (exitDescriptor) Object.defineProperty(document, "exitFullscreen", exitDescriptor);
      else delete (document as { exitFullscreen?: unknown }).exitFullscreen;
      if (elementDescriptor) Object.defineProperty(document, "fullscreenElement", elementDescriptor);
      else delete (document as { fullscreenElement?: unknown }).fullscreenElement;
      if (enabledDescriptor) Object.defineProperty(document, "fullscreenEnabled", enabledDescriptor);
      else delete (document as { fullscreenEnabled?: unknown }).fullscreenEnabled;
      shell.remove();
    }
  });

  it("laat de normale premiumweergave zonder focus-attributen en met alle panelen intact", async () => {
    const { view } = await renderPage();
    await waitFor(() => expect(premiumShell(view)).not.toBeNull());

    expect(view.container.querySelector('[data-ptp-focus="true"]')).toBeNull();
    expect(view.container.querySelector('[data-ptp-focus-bar="true"]')).toBeNull();
    expect(screen.getByTestId("navbar")).toBeTruthy();
    expect(screen.getByTestId("footer")).toBeTruthy();
    expect(view.container.querySelector(".ptp-dock")).toBeVisible();
    expect(view.container.querySelector('[data-pitwall-row="track-timing"]')).not.toBeNull();
    expect(view.container.querySelector('[data-pitwall-slot="trackmap"]')).not.toBeNull();
    expect(view.container.querySelector('[data-premium-timing]')).not.toBeNull();
    expect(view.container.querySelector('[data-ptp-archive]')).not.toBeNull();
  });
});
it.each(["premium","classic"])("uses session laps on the %s device page",async mode=>{
 const original=details["device-1"];
 const detail=detailFor("device-1","DESKTOP-GR4NN00");
 const capturedAt=new Date().toISOString();
 detail.telemetry.captured_at=detail.telemetry.received_at=capturedAt;
 detail.telemetry.v3_normalized={...v3,capturedAt,transportSessionId:"session-device-1",session:{...v3.session,sessionTimeRemainingSeconds:3600},
  timing:{...v3.timing,lastLapTimeSeconds:363},fuel:{fuelLitres:50,fuelPerLapLitres:3}} as typeof v3;
 details["device-1"]=detail;slowLap=true;
 try {
  const {view}=await renderPage(`/admin/pitwall-test?pitwallView=${mode}`);
  await waitFor(()=>expect(view.container.querySelector("[data-pitwall-decision-band]")).toHaveTextContent("PIT OVER"));
  expect(view.container.querySelector('[data-pitwall-slot="fuel"]')).toHaveTextContent(/Tot finish excl. reserve120[.,]0L/);
 } finally {slowLap=false;details["device-1"]=original;}
});