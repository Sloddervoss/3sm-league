import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import DriverModal from "@/components/preview/DriverModal";

const mocks = vi.hoisted(() => ({ rpc: vi.fn(), language: "nl" }));
vi.mock("@/integrations/supabase/client", () => ({ supabase: { rpc: mocks.rpc } }));
vi.mock("@/hooks/data/useSharedQueries", () => ({ useTeams: () => ({ data: [] }) }));
vi.mock("@/i18n/useLanguage", () => ({ useLanguage: () => ({ language: mocks.language }) }));

const driver = { user_id: "one", irating: 878, safety_rating: "C 2.56" };
const formula = { category: "formula_car", irating: 4200, safety_rating: "A 4.12" };
const tab = (name: string) => screen.getByRole("tab", { name });
const panel = () => screen.getByRole("tabpanel");

function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  for (const id of ["one", "two"]) {
    client.setQueryData(["driver-3sr", id], { is_ranked: true, rank_label: "Pro Stripe" });
    client.setQueryData(["driver-modal-results", id], [{ id, position: 1, races: { name: "Race 8" } }]);
  }
  const view = (user_id: string) => <QueryClientProvider client={client}>
    <DriverModal driver={{ ...driver, user_id }} />
  </QueryClientProvider>;
  const { rerender } = render(view("one"));
  return () => rerender(view("two"));
}

beforeEach(() => {
  mocks.language = "nl";
  mocks.rpc.mockReset();
});

it("uses only profile ratings for Sports Car and isolates all four RPC categories", async () => {
  mocks.rpc.mockResolvedValue({ data: [
    { ...formula, category: "sports_car" },
    { ...formula, category: "dirt_road", irating: 713 },
    { ...formula, category: "oval", irating: 714 },
    formula,
    { ...formula, category: "dirt_oval", irating: 715 },
  ] });
  mount();
  expect(screen.getAllByRole("tab").map(t => t.textContent)).toEqual([
    "Sports Car", "Formula Car", "Oval", "Dirt Oval", "Dirt Road",
  ]);
  expect(tab("Sports Car")).toHaveAttribute("aria-selected", "true");
  expect(panel()).toHaveTextContent("C 2.56");
  fireEvent.click(tab("Formula Car"));
  await within(panel()).findByText("A 4.12");
  expect(panel()).toHaveTextContent("Expert");
  expect(panel().querySelector(".ad-bar i")).toHaveStyle({ width: "52.5%" });
  const select = screen.getByRole("combobox", { name: "iRacing-categorie" });
  expect(select).toHaveValue("formula_car");
  for (const [category, rating] of [["oval", "714"], ["dirt_oval", "715"], ["dirt_road", "713"]]) {
    fireEvent.change(select, { target: { value: category } });
    expect(panel()).toHaveTextContent(rating);
    expect(panel()).not.toHaveTextContent("Expert");
  }
  expect(tab("Dirt Road")).toHaveAttribute("aria-selected", "true");
  fireEvent.keyDown(tab("Dirt Road"), { key: "ArrowRight" });
  expect(tab("Sports Car")).toHaveFocus();
  expect(panel()).toHaveTextContent("878");
  expect(panel()).toHaveTextContent("C 2.56");
  expect(mocks.rpc).toHaveBeenCalledExactlyOnceWith("get_driver_category_ratings", { p_user_id: "one" });
});

it("clears missing ratings and the bar without changing league stats", async () => {
  mocks.rpc.mockResolvedValue({ data: [formula] });
  mount();
  fireEvent.click(tab("Formula Car"));
  await within(panel()).findByText("Expert");
  fireEvent.click(tab("Oval"));
  expect(panel()).not.toHaveTextContent(/Expert|A 4.12|878|C 2.56/);
  expect(panel()).toHaveTextContent("Geen gegevens");
  expect(panel().querySelector(".ad-bar i")).toHaveStyle({ width: "0%" });
  expect(panel()).toHaveTextContent("100% win");
  expect(screen.getByText("Race 8")).toBeVisible();
  expect(screen.getByText("3SR · Pro Stripe")).toBeVisible();
  expect(screen.getByText("Carrière")).toBeVisible();
});

it("resets selection and ignores the previous user's late response on RPC failure", async () => {
  mocks.language = "en";
  let finish: (value: unknown) => void;
  mocks.rpc.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce({ data: [formula], error: new Error("offline") });
  const changeDriver = mount();
  fireEvent.click(tab("Formula Car"));
  expect(panel()).toHaveTextContent("Loading");
  changeDriver();
  expect(screen.getByRole("combobox", { name: "iRacing category" })).toHaveValue("sports_car");
  fireEvent.click(tab("Formula Car"));
  await within(panel()).findByText("Unavailable");
  await act(async () => finish({ data: [formula] }));
  expect(panel()).not.toHaveTextContent(/Expert|A 4.12|878|C 2.56/);
  expect(mocks.rpc).toHaveBeenLastCalledWith("get_driver_category_ratings", { p_user_id: "two" });
});
