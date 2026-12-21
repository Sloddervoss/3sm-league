import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { LanguageContext } from "@/i18n/languageContextCore";
import { PersonalPitLoss } from "./PersonalPitLoss";
import type { PitLossScope } from "./strategy/learnedPitLoss";

const rpc = vi.hoisted(() => vi.fn());
vi.mock("@/integrations/supabase/client", () => ({ supabase: { rpc } }));
const scope = { owner: "owner", context: "race", car: "77", driver: "123", trackId: 42 };
const result = { data: { source: "personal", samples: 3, lossSeconds: 33, lastLaneSeconds: 44, lastStandingSeconds: 0 }, error: null };

function tree(client: QueryClient, current: PitLossScope | null) {
  return <QueryClientProvider client={client}>
    <LanguageContext.Provider value={{ language: "en", setLanguage: vi.fn(), toggleLanguage: vi.fn(), t: s => s }}>
      <PersonalPitLoss scope={current} />
    </LanguageContext.Provider>
  </QueryClientProvider>;
}

describe("persoonlijk pitverlies", () => {
  it("verbergt direct bij wissel, negeert late antwoorden en hergebruikt geen oude waarden", async () => {
    const client = new QueryClient();
    let release!: (response: typeof result) => void;
    rpc.mockReset().mockResolvedValueOnce(result)
      .mockImplementationOnce(() => new Promise(resolve => { release = resolve; }))
      .mockResolvedValueOnce({ data: { source: "insufficient", samples: 0, lastLaneSeconds: 47, lastStandingSeconds: 11 }, error: null });
    const view = render(tree(client, scope));
    expect(await screen.findByText("33.0 s")).toBeVisible();
    expect(view.container).toHaveTextContent(/^HistoryPit lane44\.0 sStationary0\.0 sNet pit loss≈ 33\.0 s$/);
    view.rerender(tree(client, { ...scope, driver: "456" }));
    expect(screen.queryByText("33.0 s")).toBeNull();
    await waitFor(() => expect(rpc).toHaveBeenCalledTimes(2));
    view.rerender(tree(client, null));
    expect(view.container).toBeEmptyDOMElement();
    view.rerender(tree(client, scope));
    expect(screen.queryByText("33.0 s")).toBeNull();
    expect(await screen.findByText("47.0 s")).toBeVisible();
    await act(async () => release(result));
    expect(view.container).toHaveTextContent(/^HistoryPit lane47\.0 sStationary11\.0 s$/);
    expect(screen.queryByText("33.0 s")).toBeNull();
    view.unmount(); client.clear();
  });

  it.each([
    [{ source: "none", samples: 0 }, ""],
    [{ source: "none", samples: 0, lastLaneSeconds: 50 }, ""],
    [{ source: "insufficient", samples: 1, lastLaneSeconds: 50, lossSeconds: 28 }, "HistoryPit lane50.0 s"],
    [{ source: "personal", samples: 3, lossSeconds: 28 }, "HistoryNet pit loss≈ 28.0 s"],
    [{ source: "insufficient", samples: 0, lastLaneSeconds: null, lastStandingSeconds: 1 }, ""],
    [{ source: "personal", samples: 3, lossSeconds: 0.02 }, "HistoryNet pit loss≈ < 0.1 s"],
  ] as const)("toont uitsluitend onderbouwde velden voor %j", async (data, expected) => {
    const client = new QueryClient();
    rpc.mockReset().mockResolvedValue({ data, error: null });
    const view = render(tree(client, scope));
    await waitFor(() => expect(client.isFetching()).toBe(0));
    if (expected) await waitFor(() => expect(view.container.textContent).toBe(expected));
    else expect(view.container).toBeEmptyDOMElement();
    view.unmount(); client.clear();
  });

  it.each([{ car: "88" }, { context: "device-b" }, { trackId: 7 }, { owner: "other" }])(
    "toont tijdens wissel %j geen oud resultaat", async change => {
      const client = new QueryClient();
      rpc.mockReset().mockResolvedValueOnce(result).mockImplementation(() => new Promise(() => {}));
      const view = render(tree(client, scope));
      expect(await screen.findByText("33.0 s")).toBeVisible();
      view.rerender(tree(client, { ...scope, ...change }));
      expect(view.container).toBeEmptyDOMElement();
      view.unmount(); client.clear();
    });

  it("herstelt ook wanneer de browser al offline opende", async () => {
    const client = new QueryClient();
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    rpc.mockReset().mockResolvedValue(result);
    const view = render(tree(client, scope));
    try {
      expect(rpc).not.toHaveBeenCalled();
      online.mockReturnValue(true);
      act(() => { window.dispatchEvent(new Event("online")); });
      expect(await screen.findByText("33.0 s")).toBeVisible();
    } finally {
      online.mockRestore(); view.unmount(); client.clear();
    }
  });

  it("trekt offline direct in en wacht na herstel op nieuw bewijs", async () => {
    const client = new QueryClient();
    let release!: (response: typeof result) => void;
    rpc.mockReset().mockResolvedValueOnce(result).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const view = render(tree(client, scope));
    try {
      expect(await screen.findByText("33.0 s")).toBeVisible();
      act(() => onlineManager.setOnline(false));
      expect(view.container).toBeEmptyDOMElement();
      act(() => onlineManager.setOnline(true));
      await waitFor(() => expect(rpc).toHaveBeenCalledTimes(2));
      expect(view.container).toBeEmptyDOMElement();
      await act(async () => release({ ...result, data: { ...result.data, lossSeconds: 29 } }));
      expect(await screen.findByText("29.0 s")).toBeVisible();
    } finally {
      view.unmount(); client.clear(); onlineManager.setOnline(true);
    }
  });

  it("verwijdert verlopen bewijs en herstelt na een vastgelopen herlezing", async () => {
    vi.useFakeTimers();
    const client = new QueryClient();
    let release!: (response: typeof result) => void;
    rpc.mockReset().mockResolvedValueOnce(result).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }))
      .mockResolvedValue({ ...result, data: { ...result.data, lossSeconds: 31 } });
    const view = render(tree(client, scope));
    try {
      await act(async () => vi.advanceTimersByTimeAsync(10));
      expect(screen.getByText("33.0 s")).toBeVisible();
      await act(async () => vi.advanceTimersByTimeAsync(20_001));
      expect(view.container).toBeEmptyDOMElement();
      await act(async () => vi.advanceTimersByTimeAsync(10_001));
      expect(screen.getByText("31.0 s")).toBeVisible();
      await act(async () => release(result));
      expect(screen.getByText("31.0 s")).toBeVisible();
    } finally {
      view.unmount(); client.clear(); vi.useRealTimers();
    }
  });

  it("wist getallen bij een geweigerde herlezing", async () => {
    const client = new QueryClient();
    rpc.mockReset().mockResolvedValueOnce(result).mockResolvedValueOnce({ ...result, error: { code: "42501" } });
    const view = render(tree(client, scope));
    expect(await screen.findByText("33.0 s")).toBeVisible();
    await client.invalidateQueries({ queryKey: ["pitwall", "learnedPitLoss"] });
    await waitFor(() => expect(screen.queryByText("33.0 s")).toBeNull());
    expect(screen.queryByText("44.0 s")).toBeNull();
    view.unmount(); client.clear();
  });
});
