import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { vi } from "vitest";
import IntelligenceDashboard from "@/features/control-room/intelligence/IntelligenceDashboard";
import { snapshot } from "@/features/control-room/intelligence/snapshot";

const rpc = vi.hoisted(() => vi.fn());
vi.mock("@/integrations/supabase/client", () => ({ supabase: { rpc } }));
let language = "en";
vi.mock("@/i18n/useLanguage", () => ({ useLanguage: () => ({ language }) }));
const row = { car: "GT 3", trackId: 7, kind: "race", blocks: 2, cleanLaps: 10, wheelSamples: 8,
  rejected: { missing_exit: 4 }, issued: 3, scored: 2, mae: 0.125, baselineMae: 0.25 };
const data = { generatedAt: new Date().toISOString(), rows: [row], pit: [{ car: "GT 3", trackId: 7, visits: 6, paired: 3 }] };
function mount(response: unknown) {
  rpc.mockResolvedValue({ data: response, error: null });
  return render(<QueryClientProvider client={new QueryClient()}><IntelligenceDashboard /></QueryClientProvider>);
}
afterEach(() => { language = "en"; rpc.mockReset(); vi.useRealTimers(); });

it("uses only the aggregate RPC, filters evidence separately from scored comparisons", async () => {
  mount({ ...data, rows: [row, { ...row, car: "Test", kind: "practice", scored: 0, mae: null, baselineMae: null }] });
  expect(screen.getByRole("status")).toHaveTextContent("Loading");
  expect(await screen.findByText("0.125")).toBeVisible();
  expect(rpc.mock.calls).toEqual([["admin_intelligence_v1"]]);
  expect(screen.getByText("0.25")).toBeVisible();
  expect(screen.getByText(/No scored predictions/)).toBeVisible();
  expect(document.body.textContent).not.toMatch(/%|missing_exit/);
  fireEvent.change(screen.getByLabelText("Session type"), { target: { value: "practice" } });
  expect(screen.queryByText("0.125")).toBeNull();
  expect(screen.getByText("Paired visits")).toBeVisible();
  fireEvent.change(screen.getByLabelText("Car"), { target: { value: "Test" } });
  expect(screen.queryByText("Paired visits")).toBeNull();
});

it("shows Dutch labels, not backend messages, and removes previous results on failure", async () => {
  language = "nl";
  mount(data);
  expect(await screen.findByText("0,125")).toBeVisible();
  expect(screen.getByText("Pituitgang ontbreekt")).toBeVisible();
  rpc.mockResolvedValue({ error: { message: "sensitive" }, data });
  fireEvent.click(screen.getByRole("button", { name: "Vernieuwen" }));
  expect(await screen.findByRole("alert")).not.toHaveTextContent("sensitive");
  expect(screen.queryByText("0,125")).toBeNull();
});

it("expires the open report without requiring an interaction", async () => {
  vi.useFakeTimers();
  mount({ ...data, generatedAt: new Date(Date.now() - 899000).toISOString() });
  await act(() => vi.advanceTimersByTimeAsync(100));
  expect(screen.getByText("0.125")).toBeVisible();
  await act(() => vi.advanceTimersByTimeAsync(1000));
  expect(screen.getByText(/older than 15 minutes/)).toBeVisible();
  expect(document.querySelector("time")).toBeTruthy();
  expect(screen.queryByText("0.125")).toBeNull();
});

it.each([[null, /No tyre report/], [data.generatedAt, /No eligible tyre/]] as const)("explains missing and empty snapshots (%s)", async (generatedAt, message) => {
  mount({ ...data, generatedAt, rows: [] });
  expect(await screen.findByText(message)).toBeVisible();
  expect(screen.getByText("Paired visits")).toBeVisible();
});

it("rejects extra fields, duplicate groups, unbounded and contradictory rows", () => {
  for (const invalid of [{ ...data, secret: true }, { ...data, rows: [row, row] }, { ...data, pit: [{ ...data.pit[0], paired: 8 }] },
    ...[{ car: "bad/" }, { car: " " }, { trackId: 0 }, { kind: "other" }, { extra: 1 }, { blocks: -1 }, { issued: 2 ** 31 },
      { scored: 4 }, { scored: 0 }, { mae: null }, { baselineMae: 6 }, { rejected: { private: 1 } }, { rejected: { ["__proto__"]: 1 } }, { rejected: { timing: -1 } }]
      .map(change => ({ ...data, rows: [{ ...row, ...change }] }))]) {
    expect(snapshot.safeParse(invalid).success).toBe(false);
  }
});
