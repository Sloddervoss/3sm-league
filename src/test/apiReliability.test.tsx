import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { vi } from "vitest";
import IntelligenceDashboard from "@/features/control-room/intelligence/IntelligenceDashboard";

const rpc = vi.hoisted(() => vi.fn());
vi.mock("@/integrations/supabase/client", () => ({ supabase: { rpc } }));
vi.mock("@/i18n/useLanguage", () => ({ useLanguage: () => ({ language: "nl" }) }));
const at = "2026-12-17T10:00:00+00:00";
const check = { ok: true, ms: 14, dnsMs: 0, tlsMs: 7, status: 200, error: null };
const report = { at, lan: check, public: { ...check, ok: false, error: "http", status: 503 },
  external: null, tunnel: 0, replica: null,
  windows: [{ source: "public", days: 1, samples: 4, ok: 3, p95Ms: 91 },
    { source: "external", days: 7, samples: 0, ok: 0, p95Ms: null }],
  incidents: [{ source: "public", start: at, end: null, cause: "timeout" },
    { source: "replica", start: at, end: at, cause: "connect" }],
  simhubSince: at, simhub: [{ endpoint: "simhub-ingest", status: 422, count: 16 }] };
const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
async function openReport(data: unknown = report) {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(at));
  rpc.mockResolvedValueOnce({ data: { generatedAt: null, rows: [], pit: [] } }).mockResolvedValue({ data });
  render(<QueryClientProvider client={new QueryClient()}><IntelligenceDashboard /></QueryClientProvider>);
  fireEvent.click(screen.getByRole("button", { name: "API-betrouwbaarheid" }));
  await advance(10);
  return within(screen.getByRole("region", { name: "API-betrouwbaarheid" }));
}
afterEach(() => { rpc.mockReset(); vi.useRealTimers(); });

it("distinguishes failed checks, absent observations and partial coverage", async () => {
  const ui = await openReport();
  expect(ui.getByText("Bereikbaar")).toBeVisible();
  expect(ui.getByText("Mislukt")).toBeVisible();
  expect(ui.getAllByText("Onbekend").length).toBeGreaterThanOrEqual(2);
  expect(ui.getByText("75%")).toBeVisible();
  expect(ui.getByText(/4 \/ 2.880/)).toBeVisible();
  expect(ui.getByText("91 ms")).toBeVisible();
  expect(ui.getByText("Open")).toBeVisible();
  expect(ui.getByText("Hersteld")).toBeVisible();
  expect(ui.getByText("simhub-ingest").parentElement).toHaveTextContent(/422.*16/);
  expect(document.body.textContent).not.toMatch(/NaN|Infinity/);
});

it("polls only when open and expires even if the request hangs", async () => {
  const ui = await openReport();
  await advance(29989);
  expect(rpc.mock.calls).toEqual([["admin_intelligence_v1"], ["get_api_reliability"]]);
  rpc.mockReturnValue(new Promise(() => {}));
  await advance(1);
  expect(rpc.mock.calls[2]).toEqual(["get_api_reliability"]);
  await advance(90000);
  expect(ui.getByText("Bereikbaar")).toBeVisible();
  await advance(1);
  expect(ui.getByText(/Verouderd/)).toBeVisible();
  expect(ui.queryByText("Bereikbaar")).toBeNull();
});

it("handles first publication and hides results after access errors", async () => {
  const ui = await openReport(null);
  expect(ui.getByText(/Nog geen API-metingen/)).toBeVisible();
  rpc.mockResolvedValue({ data: report });
  await advance(30000);
  expect(ui.getByText("Bereikbaar")).toBeVisible();
  rpc.mockResolvedValue({ data: report, error: { message: "secret" } });
  await advance(30000);
  expect(ui.getByRole("alert")).not.toHaveTextContent("secret");
  expect(ui.queryByText("Bereikbaar")).toBeNull();
});

it("keeps independent external coverage separate and stops polling after collapse", async () => {
  const ui = await openReport({ ...report, external: check, windows: [
    { source: "external", days: 30, samples: 19, ok: 19, p95Ms: 120 },
  ] });
  expect(ui.getAllByText("Bereikbaar")).toHaveLength(2);
  expect(ui.getByText("Metingen: 19")).toBeVisible();
  expect(ui.getByText("100%")).toBeVisible();
  fireEvent.click(ui.getByRole("button", { name: "API-betrouwbaarheid" }));
  await advance(60000);
  expect(rpc).toHaveBeenCalledTimes(2);
  expect(ui.queryByText("100%")).toBeNull();
});

it("rejects contradictory aggregates", async () => {
  const ui = await openReport({ ...report, windows: [{ ...report.windows[0], ok: 5 }] });
  expect(ui.getByRole("alert")).toBeVisible();
});
