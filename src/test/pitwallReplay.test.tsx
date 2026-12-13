import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { usePitwallData } from "@/features/endurance/pitwall/usePitwallData";
import { frame, epoch, lapTiming } from "./pitwallReplay";

vi.mock("@/features/endurance/repository/pitwallRepository", () => ({
  fetchPitwallData: () => new Promise<never>(() => {}),
  fetchPersonalFuelLearning: async () => null,
}));
afterEach(() => { cleanup(); vi.useRealTimers(); });

it.each([false,true])("replays a delayed poll, expiry, recovery and handoff (reordered=%s)", async reversed => {
  vi.useFakeTimers(); vi.setSystemTime(epoch);
  const client = new QueryClient({ defaultOptions: { queries: { retry:false, staleTime: Infinity } } });
  const deliver = async (item: ReturnType<typeof frame>) => {
    await act(async () => {
      client.setQueryData(["pitwall", "rpc", "race", item.team.id, "actor"], item);
      await vi.advanceTimersByTimeAsync(1);
    });
  };
  const {result,unmount} = renderHook(() => usePitwallData("race", "A", "actor"), {
    wrapper: ({children}) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  });
  expect(result.current.isLive).toBe(false);
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  const frames = [frame(1,0,reversed ? 1000 : 0,30),frame(2,1000,1000,29)];
  for (const item of reversed ? frames.reverse() : frames) await deliver(item);
  expect(result.current.v3?.fuel?.fuelLitres).toBe(29);
  expect(result.current.isLive).toBe(true);
  await act(async () => { await vi.advanceTimersByTimeAsync(12000); });
  expect(result.current.isLive).toBe(false);
  await deliver(frame(3,13000,13000,28));
  expect(result.current.isLive).toBe(true);
  act(() => result.current.setSelectedTeamId("B"));
  expect(result.current.v3).toBeNull();
  await deliver(frame(4,13000,13000,27));
  expect(result.current.v3).toBeNull();
  await deliver(frame(1,13000,13000,60,"B"));
  expect(result.current.v3?.fuel?.fuelLitres).toBe(60);
  expect(result.current.v3?.identity?.currentDriverId).toBe("22");
  unmount(); client.clear();
});

it("retains the newest lap through late deliveries using archived timing (not a full race)", async () => {
  vi.useFakeTimers(); vi.setSystemTime(epoch);
  const client = new QueryClient({defaultOptions:{queries:{retry:false,staleTime:Infinity}}});
  const {result,unmount} = renderHook(() => usePitwallData("race", "A", "actor"), {
    wrapper: ({children}) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  });
  const key = ["pitwall", "rpc", "race", "A", "actor"];
  for (const [i,[capture,lag]] of lapTiming.entries()) {
    const received = capture+lag;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(epoch+received-Date.now());
      client.setQueryData(key, frame(i+1,capture,received,40-i));
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(result.current.v3?.fuel?.fuelLitres).toBe(40-i);
    if (i===0) continue;
    await act(async () => {
      client.setQueryData(key, frame(i,lapTiming[i-1][0],received,41-i));
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(result.current.v3?.fuel?.fuelLitres).toBe(40-i);
  }
  unmount(); client.clear();
});
