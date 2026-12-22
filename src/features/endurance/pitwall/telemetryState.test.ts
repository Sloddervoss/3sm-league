import { act, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { deviceHealthLost, telemetryState, useTelemetryState, telemetryPollInterval } from "./telemetryState";
const epoch = Date.parse("2026-12-13T10:00:00Z");
const iso = (ms: number) => new Date(epoch + ms).toISOString();
const input = {scope:"A", received:iso(0), captured:iso(0), failed:false};
afterEach(() => vi.useRealTimers());

it("pulls the next poll forward before advice expires, without extending either deadline", () => {
  const interval = (age: number) => telemetryPollInterval(iso(0), iso(410), epoch + age);
  expect(interval(800)).toBe(1000);
  const next = interval(2100);
  expect(next).toBeGreaterThanOrEqual(500);
  expect(2100 + next + 100).toBeLessThan(3000);
  expect(telemetryState(input, epoch + 3000).canAdvise).toBe(false);
  expect(interval(3000)).toBe(1000);
  expect(interval(11000)).toBe(1000);
  expect(telemetryPollInterval(iso(410), iso(0), epoch + 2100)).toBe(next);
  expect(telemetryPollInterval(null, iso(0), epoch + 2100)).toBe(1000);
  expect(telemetryPollInterval(iso(2500), iso(0), epoch + 2100)).toBe(1000);
});
it.each([[0,"live"],[2999,"live"],[3000,"delayed"],[3001,"delayed"],[9999,"delayed"],[10000,"stale"],[10001,"stale"]] as const)("age %i", (age,status) => {
  expect(telemetryState(input, epoch+age)).toMatchObject({status,canAdvise:status==="live"});
});
it.each([undefined,"invalid",iso(1),iso(-10001)])("blocks a bad measurement clock %s", value => {
  expect(telemetryState({...input,captured:value},epoch).canAdvise).toBe(false);
});
it("uses the measurement clock, not the server receipt, to detect the future", () => {
  expect(telemetryState({...input,received:iso(5000)},epoch).status).toBe("live");
  expect(telemetryState({...input,received:undefined},epoch).status).toBe("live");
});
it("keeps a confirmed server loss across an empty poll without comparing sender and server clocks", () => {
  vi.useFakeTimers(); vi.setSystemTime(epoch + 1000);
  const health = { received_at: iso(500), telemetry_available: false };
  expect(deviceHealthLost(health, iso(501))).toBe(false);
  expect(deviceHealthLost(health, iso(500))).toBe(true);
  expect(deviceHealthLost(undefined, iso(0))).toBe(false);
  expect(deviceHealthLost({ ...health, received_at: "invalid" }, iso(0))).toBe(false);
  const { result, rerender } = renderHook(useTelemetryState, { initialProps: input });
  rerender({ ...input, received: null, captured: null,
    failed: deviceHealthLost(health, null), failedAt: health.received_at });
  expect(result.current.status).toBe("error");
  rerender({ ...input, received: iso(490), captured: iso(100) });
  expect(result.current.status).toBe("waiting");
  rerender({ ...input, received: iso(510), captured: iso(200) });
  expect(result.current.canAdvise).toBe(true);
});

it("expires without polling and requires a newer capture after an error", () => {
  vi.useFakeTimers(); vi.setSystemTime(epoch);
  const {result,rerender,unmount}=renderHook(useTelemetryState,{initialProps:input});
  expect(result.current.canAdvise).toBe(true);
  rerender({...input,failed:true});
  rerender({...input,received:iso(0)});
  expect(result.current.canAdvise).toBe(false);
  vi.setSystemTime(epoch+1);
  rerender({...input,received:iso(1),captured:iso(1)});
  expect(result.current.canAdvise).toBe(true);
  act(()=>vi.advanceTimersByTime(3000));
  expect(result.current.status).toBe("delayed");
  vi.setSystemTime(epoch+10001);
  act(()=>document.dispatchEvent(new Event("visibilitychange")));
  expect(result.current.status).toBe("stale");
  unmount();
});
it("reset de fence/high bij een bewezen nieuwe bron, niet bij een oude respons", () => {
  vi.useFakeTimers(); vi.setSystemTime(epoch);
  const s1 = {...input, scope:"src", identity:"s1"};
  const {result,rerender,unmount}=renderHook(useTelemetryState,{initialProps:s1});
  expect(result.current.canAdvise).toBe(true);
  // Fout op een nieuwer frame: de fence komt op dat capturetijdstip.
  vi.setSystemTime(epoch+1);
  rerender({...s1,received:iso(1),captured:iso(1),failed:true});
  expect(result.current.canAdvise).toBe(false);
  // Een ouder antwoord binnen dezelfde sessie blijft wachten.
  rerender({...s1,received:iso(0),captured:iso(0)});
  expect(result.current.status).toBe("waiting");
  // Een bewezen nieuwe sessie is een nieuwe identiteit: de oude fence geldt niet.
  rerender({...s1,identity:"s2",received:iso(0),captured:iso(0)});
  expect(result.current.canAdvise).toBe(true);
  expect(result.current.status).toBe("live");
  unmount();
});
it.each([-4126, 1144, -2711])("keeps telemetry visible at sender offset %i without granting advice", offset => {
  const frame = {...input, captured:iso(offset)};
  expect(telemetryState(frame,epoch+500)).toMatchObject({canDisplay:true,canAdvise:false});
  expect(telemetryState(frame,epoch+10000).canDisplay).toBe(false);
  expect(telemetryState({...frame,wrongSource:true},epoch).canDisplay).toBe(false);
  expect(telemetryState({...frame,failed:true},epoch).canDisplay).toBe(false);
});
it("does not refresh a frozen capture on receipt or show an old replay", () => {
  vi.useFakeTimers(); vi.setSystemTime(epoch);
  const {result,rerender,unmount}=renderHook(useTelemetryState,{initialProps:input});
  act(()=>vi.advanceTimersByTime(9000));
  rerender({...input,received:iso(9000)});
  expect(result.current.canDisplay).toBe(true);
  act(()=>vi.advanceTimersByTime(1000));
  expect(result.current.canDisplay).toBe(false);
  rerender({...input,received:iso(10000),captured:iso(10000)});
  expect(result.current.canDisplay).toBe(true);
  rerender({...input,received:iso(10000),captured:iso(9000)});
  expect(result.current.canDisplay).toBe(false);
  unmount();
  expect(telemetryState({...input,captured:iso(-60000)},epoch).canDisplay).toBe(false);
});
