import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { vi } from "vitest";
import IntelligenceDashboard from "@/features/control-room/intelligence/IntelligenceDashboard";

const rpc = vi.hoisted(() => vi.fn());
vi.mock("@/integrations/supabase/client", () => ({ supabase: { rpc } }));
vi.mock("@/i18n/useLanguage", () => ({ useLanguage: () => ({ language: "en" }) }));
const row = { car: "GT 3", trackId: 7, kind: "race", blocks: 2, cleanLaps: 10, wheelSamples: 8,
  rejected: { missing_exit: 4 }, issued: 3, scored: 2, mae: 0.125, baselineMae: 0.25 };
const data = { generatedAt: new Date().toISOString(), rows: [row], pit: [{ car: "GT 3", trackId: 7, visits: 6, paired: 3 }] };
function mount(response: unknown) {
  rpc.mockResolvedValue({ data: response, error: null });
  return render(<QueryClientProvider client={new QueryClient()}><IntelligenceDashboard /></QueryClientProvider>);
}
afterEach(() => { rpc.mockReset(); vi.useRealTimers(); });

function quiet() {
  expect(document.querySelector("article, dl, h2, h3, time, [role=status]")).toBeNull();
  expect(document.body).not.toHaveTextContent(/Loading|Groups|Visits|Scored|No |0.125|MAE|predictions|—/);
}
const select = () => screen.getByRole("combobox");
function choose(name: string) {
  fireEvent.keyDown(select(), { key: "Enter" });
  fireEvent.keyDown(screen.getByRole("option", { name }), { key: "Enter" });
}
const refresh = () => fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
const advance = (ms = 20) => act(() => vi.advanceTimersByTimeAsync(ms));

it.each([null, new Date().toISOString(), new Date(Date.now() + 60000).toISOString()])("keeps empty, unscored and pit-only reports quiet (%s)", async generatedAt => {
  vi.useFakeTimers();
  mount({ ...data, generatedAt, rows: [{ ...row, scored: 0, mae: null, baselineMae: null }] });
  quiet();
  await advance();
  quiet();
  expect(screen.queryByRole("combobox")).toBeNull();
  expect(rpc.mock.calls).toEqual([["admin_intelligence_v1"]]);
});

it("compares only a chosen scored context, never substitutes another after refresh", async () => {
  vi.useFakeTimers();
  const other = { ...row, trackId: 8, kind: "practice", mae: 0 };
  mount({ ...data, rows: [row, other] });
  await advance();
  quiet();
  choose("GT 3 · Track 7 · Race");
  expect(screen.getByText("0.125")).toBeVisible();
  expect(screen.getByText("0.25")).toBeVisible();
  expect(document.body).not.toHaveTextContent(/Visits|Scored|Blocks|Missing exit|Rejected/);
  choose("GT 3 · Track 8 · Practice");
  expect(screen.getByText("0")).toBeVisible();
  expect(screen.queryByText("0.125")).toBeNull();
  rpc.mockResolvedValue({ data });
  refresh();
  await advance();
  quiet();
  expect(select()).toHaveTextContent("Choose car, track and session");
});

it("withdraws the comparison offline and until a successful retry", async () => {
  vi.useFakeTimers();
  mount(data);
  await advance();
  choose("GT 3 · Track 7 · Race");
  expect(screen.getByText("0.125")).toBeVisible();
  try {
    act(() => onlineManager.setOnline(false));
    quiet();
    rpc.mockResolvedValue({ data, error: { message: "secret" } });
    act(() => onlineManager.setOnline(true));
    quiet();
    await advance();
    quiet();
    expect(screen.getByRole("alert")).not.toHaveTextContent("secret");
    rpc.mockResolvedValue({ data });
    refresh();
    await advance();
    expect(screen.getByText("0.125")).toBeVisible();
  } finally { onlineManager.setOnline(true); }
});

it.each([null, -900000, 60000])("rejects even scored rows without a valid publication (%s)", async offset => {
  vi.useFakeTimers();
  mount({ ...data, generatedAt: offset === null ? null : new Date(Date.now() + offset).toISOString() });
  await advance();
  quiet();
  expect(screen.queryByRole("combobox")).toBeNull();
});

it("withdraws on expiry and restores only the same context after a new publication", async () => {
  vi.useFakeTimers();
  mount({ ...data, generatedAt: new Date(Date.now() - 899900).toISOString() });
  await advance();
  choose("GT 3 · Track 7 · Race");
  expect(screen.getByText("0.125")).toBeVisible();
  await advance(80);
  quiet();
  rpc.mockResolvedValue({ data: { ...data, generatedAt: new Date().toISOString(), rows: [{ ...row, mae: 0.4 }] } });
  refresh();
  await advance();
  expect(screen.getByText("0.4")).toBeVisible();
  expect(screen.queryByText("0.125")).toBeNull();
});
