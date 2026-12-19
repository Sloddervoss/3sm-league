import { act, render, screen, waitFor } from "@testing-library/react";
import { onlineManager } from "@tanstack/react-query";
import { LanguageContext } from "@/i18n/languageContextCore";
import { describe, expect, it, vi } from "vitest";
import { PitDurationPanel } from "./PitDurationPanel";
import {
  EMPTY_PIT_DIAGNOSTICS,
  formatPitDuration,
  parsePersonalPitVisits,
} from "./pitVisits";

const feed = {
  available: true,
  reason: null,
  sessionKey: "sim-42-s1",
  diagnostics: EMPTY_PIT_DIAGNOSTICS,
  visits: [
    {
      visitKey: "pit-seg-abc-1",
      pitLaneSeconds: 38.125,
      entryObservedAt: "2026-11-21T12:00:00.000Z",
      exitObservedAt: "2026-11-21T12:00:38.125Z",
      entrySessionSeconds: 100,
      exitSessionSeconds: 138.125,
      source: "measurement_event_pit_edges",
    },
  ],
};

describe("personal pit visits", () => {
  it("parses only measured 5–900 s visits and keeps malformed rows out", () => {
    const parsed = parsePersonalPitVisits({
      available: true,
      sessionKey: "sim-42-s1",
      visits: [
        ...feed.visits,
        { visitKey: "too-short", pitLaneSeconds: 4.9, entrySessionSeconds: 1, exitSessionSeconds: 5.9 },
        { visitKey: "too-long", pitLaneSeconds: 901, entrySessionSeconds: 1, exitSessionSeconds: 902 },
        { visitKey: "", pitLaneSeconds: 40, entrySessionSeconds: 1, exitSessionSeconds: 41 },
        { visitKey: "no-number", pitLaneSeconds: "40", entrySessionSeconds: 1, exitSessionSeconds: 41 },
        { visitKey: "backwards", pitLaneSeconds: 40, entrySessionSeconds: 41, exitSessionSeconds: 1 },
      ],
    });
    expect(parsed.visits).toHaveLength(1);
    expect(parsed.visits[0].pitLaneSeconds).toBe(38.125);
    expect(parsed.available).toBe(true);
  });

  it("formats seconds and minutes without inventing precision", () => {
    expect(formatPitDuration(47.312)).toBe("47.312 s");
    expect(formatPitDuration(62.45)).toBe("1:02.450");
    expect(formatPitDuration(null)).toBe("—");
    expect(formatPitDuration(Number.NaN)).toBe("—");
  });

  it("shows the measured pit-in → pit-out duration as a separate gross benchmark", async () => {
    const load = vi.fn().mockResolvedValue(feed);
    render(<PitDurationPanel deviceId="device-a" enabled load={load} pollMs={60_000} />);

    const value = await screen.findByText("38.125 s");
    expect(value.closest("[data-pit-duration]")?.getAttribute("data-pit-duration")).toBe("38.125");
    const card = value.closest("[data-pit-visit]");
    expect(card?.getAttribute("data-pit-source")).toBe("measurement_event_pit_edges");
    expect(card?.getAttribute("data-pit-benchmark")).toBe("gross");
    expect(card).toHaveTextContent("Laatste stop deze sessie · pitstraat (bruto)");
    expect(screen.queryByText(/netto verlies/i)).toBeNull();
    expect(load).toHaveBeenCalledWith("device-a");
  });

  it("keeps diagnostics and incomplete stops out of the results", async () => {
    const load = vi.fn().mockResolvedValue({
      available: false,
      reason: "no_completed_visit",
      sessionKey: "sim-42-s1",
      visits: [],
      diagnostics: { pendingEdges: 1, rejectedEdges: 2, lastRejectReason: "clock_telemetry_gap" },
    });
    const view = render(<PitDurationPanel deviceId="device-a" enabled load={load} />);
    await act(async () => { await load.mock.results[0].value; });
    expect(view.container).toBeEmptyDOMElement();
  });

  it("does not run without the owner route or a device", () => {
    const load = vi.fn();
    const view = render(<PitDurationPanel deviceId={null} enabled load={load} />);
    expect(view.container.textContent).toBe("");
    expect(load).not.toHaveBeenCalled();
  });

  it("clears the old stop immediately when the device changes, and ignores its late response", async () => {
    let resolveA: ((value: typeof feed) => void) | undefined;
    let resolveB: ((value: typeof feed) => void) | undefined;
    const load = vi.fn((id: string) =>
      new Promise<typeof feed>((resolve) => {
        if (id === "device-a") resolveA = resolve;
        else resolveB = resolve;
      }),
    );
    const view = render(
      <PitDurationPanel deviceId="device-a" enabled load={load} contextKey="device-a|sim-1" pollMs={60_000} />,
    );
    await waitFor(() => expect(load).toHaveBeenCalledWith("device-a"));

    view.rerender(
      <PitDurationPanel deviceId="device-b" enabled load={load} contextKey="device-b|sim-1" pollMs={60_000} />,
    );
    expect(view.container).toBeEmptyDOMElement();

    resolveA?.(feed);
    await Promise.resolve();
    expect(screen.queryByText("38.125 s")).toBeNull();

    resolveB?.({ ...feed, sessionKey: "sim-9-s1", visits: [{ ...feed.visits[0], pitLaneSeconds: 41.25 }] });
    expect(await screen.findByText("41.250 s")).toBeTruthy();
    expect(screen.queryByText("38.125 s")).toBeNull();
  });

  it("clears the old stop on a session change even when the device stays the same", async () => {
    let resolveSecond: ((value: typeof feed) => void) | undefined;
    const load = vi
      .fn()
      .mockResolvedValueOnce(feed)
      .mockImplementationOnce(() => new Promise<typeof feed>((resolve) => { resolveSecond = resolve; }));
    const view = render(
      <PitDurationPanel deviceId="device-a" enabled load={load} contextKey="device-a|sim-1" pollMs={60_000} />,
    );
    expect(await screen.findByText("38.125 s")).toBeTruthy();

    view.rerender(
      <PitDurationPanel deviceId="device-a" enabled load={load} contextKey="device-a|sim-2" pollMs={60_000} />,
    );
    expect(screen.queryByText("38.125 s")).toBeNull();
    expect(view.container).toBeEmptyDOMElement();

    await act(async () => resolveSecond?.({
      available: false,
      reason: "no_completed_visit",
      sessionKey: "sim-2",
      visits: [],
      diagnostics: EMPTY_PIT_DIAGNOSTICS,
    }));
    expect(view.container).toBeEmptyDOMElement();
    expect(screen.queryByText("38.125 s")).toBeNull();
  });

  it("clears the previous stop on error without a placeholder", async () => {
    const load = vi
      .fn()
      .mockResolvedValueOnce(feed)
      .mockRejectedValueOnce(new Error("rpc down"));
    const view = render(
      <PitDurationPanel deviceId="device-a" enabled load={load} contextKey="device-a|sim-1" pollMs={60_000} />,
    );
    expect(await screen.findByText("38.125 s")).toBeTruthy();

    view.rerender(
      <PitDurationPanel deviceId="device-a" enabled load={load} contextKey="device-a|sim-2" pollMs={60_000} />,
    );
    await act(async () => { await expect(load.mock.results[1].value).rejects.toThrow("rpc down"); });
    expect(view.container).toBeEmptyDOMElement();
    expect(screen.queryByText("38.125 s")).toBeNull();
  });

  it.each(["empty", "error", "newer"])("ignores late polls after %s and expires a stalled refresh", async outcome => {
    vi.useFakeTimers();
    let release!: (v: typeof feed) => void;
    const load = vi.fn().mockResolvedValueOnce(feed)
      .mockImplementationOnce(() => new Promise(resolve => { release = resolve; }))
      .mockImplementationOnce(async () => {
        if (outcome === "error") throw new Error("denied");
        return outcome === "empty" ? parsePersonalPitVisits(null) : feed;
      }).mockImplementation(() => new Promise(() => {}));
    const view = render(<PitDurationPanel deviceId="a" enabled load={load} pollMs={100} />);
    try {
      await act(async () => vi.advanceTimersByTimeAsync(1));
      expect(screen.getByText("38.125 s")).toBeVisible();
      await act(async () => vi.advanceTimersByTimeAsync(200));
      await act(async () => release({ ...feed, visits: [{ ...feed.visits[0], pitLaneSeconds: 42 }] }));
      if (outcome === "newer") expect(screen.getByText("38.125 s")).toBeVisible();
      else expect(view.container).toBeEmptyDOMElement();
      await act(async () => vi.advanceTimersByTimeAsync(201));
      expect(view.container).toBeEmptyDOMElement();
    } finally { view.unmount(); vi.useRealTimers(); }
  });

  it("withdraws on disconnect and waits for a new valid result in English", async () => {
    const load = vi.fn().mockResolvedValueOnce(feed).mockResolvedValueOnce({ ...feed, available: false })
      .mockResolvedValueOnce({ ...feed, visits: [{ ...feed.visits[0], pitLaneSeconds: null }] }).mockResolvedValueOnce(feed);
    const view = render(<LanguageContext.Provider value={{ language: "en", setLanguage: vi.fn(), toggleLanguage: vi.fn(), t: s => s }}>
      <PitDurationPanel deviceId="a" enabled load={load} />
    </LanguageContext.Provider>);
    try {
      expect(await screen.findByText("38.125 s")).toBeVisible();
      expect(view.container).toHaveTextContent("Last stop this session · pit lane (gross)");
      for (let i = 0; i < 3; i++) {
        act(() => onlineManager.setOnline(false));
        expect(view.container).toBeEmptyDOMElement();
        await act(async () => onlineManager.setOnline(true));
        if (i < 2) expect(view.container).toBeEmptyDOMElement();
      }
      expect(screen.getByText("38.125 s")).toBeVisible();
    } finally { view.unmount(); onlineManager.setOnline(true); }
  });
});
