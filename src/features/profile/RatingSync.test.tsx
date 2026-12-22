import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { RatingSync } from "./RatingSync";

const rpc = vi.hoisted(() => vi.fn());
vi.mock("@/integrations/supabase/client", () => ({ supabase: { rpc } }));

const response = (data: unknown) => ({ data, error: null });
const toggle = () => screen.getByRole("switch", { name: /iRating/ });
const view = (savedId: string | null = "123", draftId = savedId ?? "") => (
  <RatingSync savedId={savedId} draftId={draftId} savingProfile={false} />
);

beforeEach(() => { rpc.mockReset(); });

describe("SimHub rating sync", () => {
  it("only sends explicit consent and waits for confirmation before changing the switch", async () => {
    let confirm!: (value: ReturnType<typeof response>) => void;
    rpc.mockResolvedValueOnce(response(false))
      .mockReturnValueOnce(new Promise(resolve => { confirm = resolve; }))
      .mockResolvedValueOnce(response(false));
    render(view());
    await waitFor(() => expect(toggle()).toBeEnabled());
    expect(rpc.mock.calls).toEqual([["get_my_rating_sync"]]);
    fireEvent.click(toggle());
    expect(toggle()).toBeDisabled();
    expect(toggle()).not.toBeChecked();
    fireEvent.click(toggle());
    await act(async () => confirm(response(true)));
    expect(toggle()).toBeChecked();
    fireEvent.click(toggle());
    await waitFor(() => expect(toggle()).not.toBeChecked());
    expect(rpc.mock.calls).toEqual([
      ["get_my_rating_sync"],
      ["set_my_rating_sync", { p_enabled: true }],
      ["set_my_rating_sync", { p_enabled: false }],
    ]);
  });

  it.each([[null, "123"], ["0", "0"], ["123x", "123x"], ["123", "456"]])(
    "blocks activation without a matching saved ID (%s, %s)", async (saved, draft) => {
      rpc.mockResolvedValueOnce(response(false));
      render(view(saved, draft));
      await screen.findByText(/Sla eerst/);
      expect(toggle()).toBeDisabled();
      fireEvent.click(toggle());
      expect(rpc).toHaveBeenCalledTimes(1);
    },
  );

  it("still permits revocation with a dirty ID", async () => {
    rpc.mockResolvedValueOnce(response(true)).mockResolvedValueOnce(response(false));
    render(view("123", "456"));
    await waitFor(() => expect(toggle()).toBeChecked());
    fireEvent.click(toggle());
    await waitFor(() => expect(toggle()).not.toBeChecked());
    expect(rpc).toHaveBeenLastCalledWith("set_my_rating_sync", { p_enabled: false });
  });

  it("never interprets a malformed preference as consent and retries only the read", async () => {
    rpc.mockResolvedValueOnce(response("true")).mockResolvedValueOnce(response(true));
    render(view());
    await screen.findByRole("alert");
    expect(screen.queryByRole("switch")).toBeNull();
    fireEvent.click(screen.getByText("Probeer opnieuw"));
    await waitFor(() => expect(toggle()).toBeChecked());
    expect(rpc.mock.calls).toEqual([["get_my_rating_sync"], ["get_my_rating_sync"]]);
  });

  it.each([response(false), response(null), { data: true, error: { message: "private detail" } }])(
    "does not claim activation on a denied or ambiguous write", async result => {
      rpc.mockResolvedValueOnce(response(false)).mockResolvedValueOnce(result);
      render(view());
      await waitFor(() => expect(toggle()).toBeEnabled());
      fireEvent.click(toggle());
      expect(await screen.findByRole("alert")).not.toHaveTextContent("private detail");
      expect(screen.queryByRole("switch")).toBeNull();
    },
  );
});
