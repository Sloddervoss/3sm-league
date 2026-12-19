import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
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

it.each(["nl", "en"])("shows the full chosen context once and allows clearing it (%s)", async locale => {
  language = locale;
  const car = "W".repeat(80);
  mount({ ...data, rows: [{ ...row, car, trackId: 2147483647, kind: "offline testing" }] });
  const box = await screen.findByRole("combobox", { name: locale === "nl" ? /Vergelijk/ : /Compare/ });
  const prompt = locale === "nl" ? "Kies auto, circuit en sessie" : "Choose car, track and session";
  const name = locale === "nl" ? `${car} · Circuit 2147483647 · Offline testen` : `${car} · Track 2147483647 · Offline testing`;
  expect(box).toHaveTextContent(prompt);
  choose(box, name);
  expect(box).toHaveTextContent(name);
  expect(screen.getAllByText(car)).toHaveLength(1);
  expect(screen.getByRole("article")).toBeVisible();
  choose(box, prompt);
  expect(box).toHaveTextContent(prompt);
  expect(screen.queryByRole("article")).toBeNull();
});

function choose(box: HTMLElement, name: string) {
  fireEvent.keyDown(box, { key: "Enter" });
  fireEvent.keyDown(screen.getByRole("option", { name }), { key: "Enter" });
}

it("uses only the aggregate RPC, filters evidence separately from scored comparisons", async () => {
  mount({ ...data, rows: [row, { ...row, car: "Test", kind: "practice", scored: 0, mae: null, baselineMae: null }] });
  expect(screen.queryByRole("status")).toBeNull();
  choose(await screen.findByRole("combobox"), "GT 3 · Track 7 · Race");
  expect(await screen.findByText("0.125")).toBeVisible();
  expect(rpc.mock.calls).toEqual([["admin_intelligence_v1"]]);
  expect(screen.getByText("0.25")).toBeVisible();
  expect(screen.queryByText("Missing pit exit")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Diagnostics" }));
  expect(screen.getAllByText("Scored")).toHaveLength(2);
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
  choose(await screen.findByRole("combobox"), "GT 3 · Circuit 7 · Race");
  expect(await screen.findByText("0,125")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Diagnostiek" }));
  expect(screen.getByText("Pituitgang ontbreekt")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Diagnostiek" }));
  rpc.mockResolvedValue({ error: { message: "sensitive" }, data });
  fireEvent.click(screen.getByRole("button", { name: "Vernieuwen" }));
  expect(await screen.findByRole("alert")).not.toHaveTextContent("sensitive");
  expect(screen.queryByText("0,125")).toBeNull();
});

it("expires the open report without requiring an interaction", async () => {
  vi.useFakeTimers();
  mount({ ...data, generatedAt: new Date(Date.now() - 899000).toISOString() });
  await act(() => vi.advanceTimersByTimeAsync(100));
  choose(screen.getByRole("combobox"), "GT 3 · Track 7 · Race");
  expect(screen.getByText("0.125")).toBeVisible();
  await act(() => vi.advanceTimersByTimeAsync(1000));
  expect(screen.queryByRole("combobox")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Diagnostics" }));
  expect(document.querySelector("time")).toBeTruthy();
  expect(screen.queryByText("0.125")).toBeNull();
});

it.each([null, data.generatedAt])("keeps independent pit totals in diagnostics only (%s)", async generatedAt => {
  mount({ ...data, generatedAt, rows: [] });
  await waitFor(() => expect(screen.getByRole("button", { name: "Diagnostics" })).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name: "Diagnostics" }));
  expect(await screen.findByText("Paired visits")).toBeVisible();
  expect(screen.queryByText("Tyre wear")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Diagnostics" }));
  expect(screen.queryByText("Paired visits")).toBeNull();
});

it("rejects extra fields, duplicate groups, unbounded and contradictory rows", () => {
  for (const invalid of [{ ...data, secret: true }, { ...data, rows: [row, row] }, { ...data, pit: [{ ...data.pit[0], paired: 8 }] },
    ...[{ car: "bad/" }, { car: " " }, { trackId: 0 }, { kind: "other" }, { extra: 1 }, { blocks: -1 }, { issued: 2 ** 31 },
      { scored: 4 }, { scored: 0 }, { mae: null }, { baselineMae: 6 }, { rejected: { private: 1 } }, { rejected: { ["__proto__"]: 1 } }, { rejected: { timing: -1 } }]
      .map(change => ({ ...data, rows: [{ ...row, ...change }] }))]) {
    expect(snapshot.safeParse(invalid).success).toBe(false);
  }
});