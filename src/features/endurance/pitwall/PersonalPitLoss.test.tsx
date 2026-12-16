import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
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
    expect(view.container).toHaveTextContent(/gross.*44.0 s.*stationary.*0.0 s.*Learned net pit loss.*3 stops/);
    view.rerender(tree(client, { ...scope, driver: "456" }));
    expect(screen.queryByText("33.0 s")).toBeNull();
    await waitFor(() => expect(rpc).toHaveBeenCalledTimes(2));
    view.rerender(tree(client, null));
    expect(view.container).toBeEmptyDOMElement();
    view.rerender(tree(client, scope));
    expect(screen.queryByText("33.0 s")).toBeNull();
    expect(await screen.findByText("47.0 s")).toBeVisible();
    await act(async () => release(result));
    expect(view.container).toHaveTextContent(/47.0 s.*11.0 s.*Learned net pit loss—0 stops/);
    expect(screen.queryByText("33.0 s")).toBeNull();
    view.unmount(); client.clear();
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
