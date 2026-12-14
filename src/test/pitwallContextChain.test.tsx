import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Integratietest van de keten die eerder stil stuk was: RPC-antwoord → hook →
 * melding. De helper- en componenttests waren groen terwijl `context` nooit uit
 * de hook kwam, dus op het scherm verscheen niets. Deze test mockt alleen de
 * repository (het netwerk) en gebruikt de echte hook, de echte identiteitshold
 * en de echte helper.
 */
const fetchPitwallData = vi.fn();
const fetchPersonalFuelLearning = vi.fn();
vi.mock("@/features/endurance/repository/pitwallRepository", () => ({
  fetchPitwallData: (...args: unknown[]) => fetchPitwallData(...args),
  fetchPersonalFuelLearning: (...args: unknown[]) => fetchPersonalFuelLearning(...args),
}));

import { pitwallContextNotice } from "@/features/endurance/pitwall/pitwallHelpers";
import { usePitwallData } from "@/features/endurance/pitwall/usePitwallData";

const Harness = () => {
  const real = usePitwallData("evt-1", "team-1", "actor-1");
  const notice = pitwallContextNotice(real.context);
  return (
    <>
      <span data-testid="melding">{notice ? notice.message : "geen"}</span>
      <span data-testid="access">{String(real.isLive)}:{String(real.canAdvise)}:{String(Boolean(real.strategy))}</span>
      <span data-testid="bron">{real.sourceKey}</span>
      <span data-testid="ronde">{real.v3?.timing?.completedLaps ?? "-"}</span>
    </>
  );
};

const renderHarness = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <Harness />
    </QueryClientProvider>,
  );
};

const antwoord = (context: unknown) => ({
  team: { id: "team-1", name: "Team 1" },
  telemetry: null,
  strategy: null,
  timeline: [],
  planned_stints: [],
  v3_normalized: null,
  context,
});

let sequence = 0;
const frame = (over: {
  session?: string | null;
  transport?: string | null;
  car?: string | null;
  driver?: string | null;
  lap?: number;
  zonderIdentiteit?: boolean;
} = {}) => {
  const session = over.session === undefined ? "s1" : over.session;
  const car = over.car === undefined ? "c1" : over.car;
  const driver = over.driver === undefined ? "d1" : over.driver;
  const capturedAt = new Date().toISOString();
  sequence += 1;
  return {
    team: { id: "team-1", name: "Team 1", car_id: car },
    telemetry: {
      session_id: session,
      sequence,
      captured_at: capturedAt,
      received_at: capturedAt,
      device_id: "dev-1",
    },
    strategy: null,
    timeline: [],
    planned_stints: [],
    v3_normalized: {
      transportSessionId: over.transport === undefined ? session : over.transport,
      capturedAt,
      timing: { completedLaps: over.lap ?? 1 },
      identity: over.zonderIdentiteit
        ? null
        : { carId: car, trackId: 596, trackConfig: "gp", trackName: "Circuit", currentDriverId: driver },
    },
    context: { status: "live", view: "live" },
  };
};

const wachtOpRonde = (ronde: string) =>
  waitFor(() => expect(screen.getByTestId("ronde").textContent).toBe(ronde), { timeout: 4_000 });

describe("pitwall-contextketen", () => {
  beforeEach(() => {
    fetchPitwallData.mockReset();
    fetchPersonalFuelLearning.mockReset();
    fetchPersonalFuelLearning.mockResolvedValue(null);
    sequence = 0;
  });

  it.each(["inactive_run", "unlinked_telemetry"])("keeps fresh telemetry but not race advice for %s", async status => {
    fetchPitwallData.mockResolvedValue({ ...frame(), strategy: { team_id: "team-1" }, context: { status, view: "none" } });
    renderHarness();
    await wachtOpRonde("1");
    expect(screen.getByTestId("access")).toHaveTextContent("true:false:false");
    expect(fetchPersonalFuelLearning).not.toHaveBeenCalled();
  });
  it("never promotes archived telemetry to a live view", async () => {
    fetchPitwallData.mockResolvedValue({ ...frame(), context: { status: "inactive_run", view: "history" } });
    renderHarness();
    await wachtOpRonde("1");
    expect(screen.getByTestId("access")).toHaveTextContent("false:false:false");
  });
  it("does not start personal learning on a missing driver", async () => {
    fetchPitwallData.mockResolvedValue(frame({ driver: null }));
    renderHarness();
    await wachtOpRonde("1");
    expect(fetchPersonalFuelLearning).not.toHaveBeenCalled();
  });
  it("toont de melding wanneer de server geen gekoppelde race ziet", async () => {
    fetchPitwallData.mockResolvedValue(
      antwoord({ status: "unlinked_telemetry", view: "none", event_status: "completed" }),
    );
    renderHarness();
    await waitFor(() =>
      expect(screen.getByTestId("melding").textContent).toBe(
        "Dit apparaat is nog niet aan een race gekoppeld.",
      ),
    );
  });

  it("zwijgt wanneer de race wel gekoppeld en actueel is", async () => {
    fetchPitwallData.mockResolvedValue(antwoord({ status: "live", view: "live" }));
    renderHarness();
    await waitFor(() => expect(fetchPitwallData).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByTestId("melding").textContent).toBe("geen"));
  });

  it("geeft een ontbrekend contextblok niet door als melding", async () => {
    fetchPitwallData.mockResolvedValue(antwoord(undefined));
    renderHarness();
    await waitFor(() => expect(fetchPitwallData).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByTestId("melding").textContent).toBe("geen"));
  });

  it("houdt de bron bij een leeg/partieel frame en verliest de historie niet", async () => {
    fetchPitwallData
      .mockResolvedValueOnce(frame({ lap: 1 }))
      .mockResolvedValueOnce(frame({ lap: 2, session: null, transport: null, car: null, driver: null, zonderIdentiteit: true }))
      .mockResolvedValueOnce(frame({ lap: 3 }));

    renderHarness();
    await wachtOpRonde("1");
    const eerste = screen.getByTestId("bron").textContent;
    expect(eerste).toBeTruthy();

    await wachtOpRonde("2");
    expect(screen.getByTestId("bron").textContent).toBe(eerste);

    await wachtOpRonde("3");
    expect(screen.getByTestId("bron").textContent).toBe(eerste);
  }, 15_000);

  it("wisselt de bron pas bij een bewezen andere sessie of auto", async () => {
    fetchPitwallData
      .mockResolvedValueOnce(frame({ lap: 1 }))
      .mockResolvedValueOnce(frame({ lap: 2, session: "s2", car: "c2", driver: "d2" }));

    renderHarness();
    await wachtOpRonde("1");
    const eerste = screen.getByTestId("bron").textContent;
    await wachtOpRonde("2");
    expect(screen.getByTestId("bron").textContent).not.toBe(eerste);
  }, 15_000);
});
