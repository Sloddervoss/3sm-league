import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { usePitwallData } from "@/features/endurance/pitwall/usePitwallData";
import { estimateFuelToFinish } from "@/features/endurance/pitwall/strategy/fuelToFinish";
import { buildStrategySnapshot } from "@/features/endurance/pitwall/strategy/snapshot";
import { fetchPitwallData } from "@/features/endurance/repository/pitwallRepository";
import { frame, epoch, lapTiming } from "./pitwallReplay";

vi.mock("@/features/endurance/repository/pitwallRepository", () => ({
  fetchPitwallData: vi.fn(() => new Promise<never>(() => {})),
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
it("separates receipt from capture and checks an exact ten-lap case without a reserve", () => {
  const item = frame(8, 0, 12000, 29);
  item.v3_normalized.session.sessionTimeRemainingSeconds = 900;
  const nowMs = Date.parse(item.telemetry.received_at);
  const input = buildStrategySnapshot({strategy:null,v3:item.v3_normalized,nowMs,averageLapSeconds:90});
  expect(input.sampleAgeSeconds).toBe(12);
  // 900 s / 90 s = 10 laps; 10 × 3 L = 30 L, one litre short. No stop command.
  expect(estimateFuelToFinish({ remainingSeconds:input.sessionTimeRemainingSeconds,
    averageLapSeconds:input.averageLapSeconds, fuelPerLap:item.v3_normalized.fuel.fuelPerLapLitres,
    fuelLitres:input.fuelLitres })).toMatchObject({lapsRemaining:10,litres:30,sufficient:false});
});

it("does not reveal a pending old actor's response after handoff or logout", async () => {
  vi.useFakeTimers(); vi.setSystemTime(epoch);
  const client = new QueryClient({defaultOptions:{queries:{retry:false,staleTime:Infinity}}});
  const source = frame(99,0,0,29);
  const old = {...source, team:{...source.team,car_number:"3"}};
  let release!: (value: typeof old) => void;
  const pending = new Promise<typeof old>(resolve => { release = resolve; });
  vi.mocked(fetchPitwallData).mockReturnValueOnce(pending);
  const {result,rerender,unmount} = renderHook(({actor,team}) => usePitwallData("race",team,actor), {
    initialProps: {actor:"one",team:"A"},
    wrapper: ({children}) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  });
  expect(client.isFetching({queryKey:["pitwall","rpc","race","A","one"]})).toBe(1);
  rerender({actor:"two",team:"B"});
  await act(async () => { release(old); await vi.advanceTimersByTimeAsync(10); });
  expect(await pending).toEqual(old);
  expect(client.getQueryData(["pitwall","rpc","race","A","one"])).toBeUndefined();
  expect(result.current.v3).toBeNull();
  const next = frame(1,10,10,60,"B");
  next.v3_normalized.identity.carId="6";
  const packet = (f:typeof source) => ({...f,team:{...f.team,car_number:"3"}});
  await act(async () => {
    client.setQueryData(["pitwall","rpc","race","B","two"],packet(next));
    await vi.advanceTimersByTimeAsync(10);
  });
  expect(result.current.v3).toMatchObject({transportSessionId:"B",identity:{carId:"6",currentDriverId:"22"}});
  rerender({actor:"",team:""});
  expect(result.current.v3).toBeNull();
  unmount(); client.clear();
});
