import { render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { vi } from "vitest";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
const id = "11111111-1111-4111-8111-111111111111";
const rpc = vi.hoisted(() => vi.fn());
const detail = vi.hoisted(() => vi.fn());
vi.mock("@/features/personal-pitwall/share", () => ({ loadOwnerDeviceDetail: detail }));

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({
    user: { id: "super-admin-test" },
    loading: false,
    rolesLoading: false,
    isSuperAdmin: true,
  }),
}));

vi.mock("@/features/endurance/repository/capabilitiesRepository", () => ({
  useEnduranceCapabilities: () => ({ capabilities: {
    can_access: true,
    can_pair_own_device: true,
    can_ingest_own_device: true,
    can_manage_events: true,
    can_manage_devices: true,
    multi_user_realtime_enabled: false,
    simhub_ingest_enabled: true,
  } }),
}));

vi.mock("@/components/Navbar", () => ({ default: () => <div>Navbar</div> }));
vi.mock("@/components/Footer", () => ({ default: () => <div>Footer</div> }));

vi.mock("@/integrations/supabase/client", () => ({ supabase: { rpc } }));
vi.mock("@/lib/centralSimHubRelay", () => ({
  createCentralSimHubPairingCode: vi.fn(), revokeCentralSimHubDevice: vi.fn(),
  listOwnCentralSimHubDevices: async () => [{ id, device_name: "SIM-PC", connector_id: "SIM-PC", revoked_at: null }],
}));

import SimHubPairingPage from "@/pages/SimHubPairingPage";

describe("SimHub device-only pairing page", () => {
  it("renders the Super-admin connection-test flow without race or team selectors", async () => {
    const client = new QueryClient();
    const old = { device_id: id, installed: "0.7.6.1", minimum: "0.7.6.2", recommended: null, required: true, available: false };
    rpc.mockResolvedValue({ data: [old] });
    detail.mockResolvedValue({ device: { id }, telemetry: { device_id: id, received_at: new Date().toISOString(), v3_normalized: {} } });
    render(<QueryClientProvider client={client}><MemoryRouter><SimHubPairingPage /></MemoryRouter></QueryClientProvider>);
    await screen.findByText("Update verplicht · telemetrie geblokkeerd");
    expect(detail).not.toHaveBeenCalled();

    expect(screen.getByRole("heading", { name: "Nieuwe installatie koppelen" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Koppeling testen" })).toBeInTheDocument();
    expect(screen.getByText(/Er wordt nog geen race of team gekozen/)).toBeInTheDocument();
    expect(screen.getByText(/pas later in de Endurance-tab toegewezen/)).toBeInTheDocument();
    expect(screen.getByText("SIM-PC")).toBeInTheDocument();
    expect(screen.getByText(/geldig tot intrekken/)).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Connection-test" })).toBeInTheDocument();
    expect(screen.queryAllByRole("combobox")).toHaveLength(0);
    expect(screen.queryByRole("button", { name: /race kiezen/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /team kiezen/i })).not.toBeInTheDocument();

    rpc.mockResolvedValue({ data: [{ ...old, installed: old.minimum, required: false }] });
    await client.invalidateQueries({ queryKey: ["simhub", "updates"] });
    await waitFor(() => expect(detail).toHaveBeenCalledWith(id));
    expect(await screen.findByText("Telemetrie live")).toBeVisible();
    expect(screen.queryByText(/Update verplicht/)).toBeNull();
  });
});