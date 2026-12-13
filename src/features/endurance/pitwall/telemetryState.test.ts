import { act, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { telemetryState, useTelemetryState } from "./telemetryState";
const epoch = Date.parse("2026-12-13T10:00:00Z");
const iso = (ms: number) => new Date(epoch + ms).toISOString();
const input = {scope:"A", received:iso(0), captured:iso(0), failed:false};
afterEach(() => vi.useRealTimers());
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
