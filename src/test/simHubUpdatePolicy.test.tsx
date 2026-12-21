import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, expect, it, vi } from "vitest";
import { LanguageContext } from "@/i18n/languageContextCore";
import { ingestDenied, deviceUpdate, useOwnUpdates, validPolicy } from "@/features/control-room/connectors/updatePolicy";
import { UpdateNotice } from "@/features/control-room/connectors/ConnectorUpdates";
import SimHubConnectorsModule from "@/features/control-room/connectors/SimHubConnectorsModule";

const rpc = vi.hoisted(() => vi.fn());
vi.mock("@/integrations/supabase/client", () => ({ supabase: { rpc } }));
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: { id: "staff" }, isSuperAdmin: true }) }));
const policy = { minimum: "0.7.9.0", recommended: "0.7.10.0" };
const own = { ...policy, device_id: "pc", installed: "0.7.8.0", required: true, available: true };
const Account = ({ id }: { id?: string }) => <UpdateNotice personal update={useOwnUpdates(id)?.get("pc")} />;
const mount = (child: React.ReactNode, language: "en" | "nl" = "nl") => {
  const client = new QueryClient();
  const wrap = (node: React.ReactNode) => <QueryClientProvider client={client}>
    <LanguageContext.Provider value={{ language, setLanguage: vi.fn(), toggleLanguage: vi.fn(), t: s => s }}>{node}</LanguageContext.Provider>
  </QueryClientProvider>;
  const view = render(wrap(child));
  return (node: React.ReactNode) => view.rerender(wrap(node));
};
beforeEach(() => { rpc.mockReset(); });

it("distinguishes rejection from policy and clears it on a newer accepted sample", () => {
  expect(ingestDenied("INGEST_403", null)).toBe(true);
  expect(ingestDenied("OK", 403, "2026-01-01T10:00:00Z", "2026-01-01T10:00:01Z")).toBe(false);
  expect(deviceUpdate(policy, "0.7.10.0").state).toBe("current");
});

it("compares numeric components and does not invent an installed version", () => {
  expect(deviceUpdate(policy, "0.7.9.0").state).toBe("available");
  expect(deviceUpdate(policy, "0.7.10.0").state).toBe("current");
  expect(deviceUpdate(policy, "0.7.8.99").state).toBe("required");
  expect(deviceUpdate(policy, "unknown").state).toBe("unknown");
  expect(deviceUpdate(undefined, "0.7.10.0").state).toBe("unknown");
  expect(validPolicy({ minimum: "1.2.3", recommended: null })).toBe(false);
  expect(validPolicy({ minimum: "1.2.3.4", recommended: "1.2.3.3" })).toBe(false);
});

it("keeps mandatory notices scoped to the signed-in owner, including a higher device floor", async () => {
  rpc.mockResolvedValueOnce({ data: [{ ...own, minimum: "0.8.0.0" }] })
    .mockResolvedValueOnce({ data: [{ ...own, device_id: "another" }] });
  const change = mount(<Account />, "en");
  expect(rpc).not.toHaveBeenCalled();
  change(<Account id="one" />);
  expect(await screen.findByText("Update required · telemetry blocked")).toBeVisible();
  expect(screen.getByText(/Check for updates/)).toBeVisible();
  expect(rpc).toHaveBeenCalledWith("get_simhub_update_status");
  change(<Account id="two" />);
  expect(screen.getByText("Version status unknown")).toBeVisible();
  expect(screen.queryByText(/Update required/)).toBeNull();
});

it("shows a recommendation without a block and does not interpret HTTP 403 as an update", async () => {
  rpc.mockResolvedValueOnce({ data: [{ ...own, installed: "0.7.9.0", required: false }] })
    .mockResolvedValueOnce({ error: { status: 403 } });
  const change = mount(<Account id="one" />);
  expect(await screen.findByText("Update beschikbaar")).toBeVisible();
  change(<Account id="two" />);
  await waitFor(() => expect(rpc).toHaveBeenCalledTimes(2));
  expect(screen.getByText("Versiestatus onbekend")).toBeVisible();
  expect(screen.queryByText(/geblokkeerd/)).toBeNull();
});

it("blocks a fresh snapshot, validates thresholds, saves null explicitly and reads back before recovery", async () => {
  let saved: { minimum: string | null; recommended: string | null } = policy;
  rpc.mockImplementation(async (name, args) => {
    if (name === "get_simhub_fleet") return { data: [{ device_id: "pc", device_name: "Rig", connector_version: "0.7.8.0",
      diagnostic_code: "INGEST_403", health_received_at: new Date().toISOString(), telemetry_received_at: new Date().toISOString() }] };
    if (name === "set_simhub_update_admin") saved = { minimum: args.p_minimum, recommended: args.p_recommended };
    if (name === "get_simhub_update_fleet") return { data: [{ ...own, ...saved, required: !!saved.minimum }] };
    return { data: saved };
  });
  mount(<SimHubConnectorsModule />, "en");
  expect(await screen.findByText("Update required · telemetry blocked")).toBeVisible();
  expect(screen.queryByText("Live")).toBeNull();
  const minimum = screen.getByLabelText("Minimum version");
  const submit = screen.getByRole("button", { name: "Save version policy" });
  fireEvent.change(minimum, { target: { value: "0.7.11.0" } });
  expect(submit).toBeDisabled();
  fireEvent.change(minimum, { target: { value: "" } });
  fireEvent.click(submit);
  expect(await screen.findByText("Version policy saved")).toBeVisible();
  expect(rpc).toHaveBeenCalledWith("set_simhub_update_admin", { p_minimum: null, p_recommended: policy.recommended });
  expect(screen.getByText("Update available")).toBeVisible();
  expect(screen.queryByText(/Update required/)).toBeNull();
});
