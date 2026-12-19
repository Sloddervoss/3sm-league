import { act, waitFor } from "@testing-library/react";
import type { QueryClient, QueryKey } from "@tanstack/react-query";
import { expect, vi } from "vitest";

/** Exercise the mounted page with the same cache transitions on all three displays. */
export async function checkDeviceHealth(container: HTMLElement, client: QueryClient, key: QueryKey) {
  const fuel = () => container.querySelector('[data-pitwall-slot="fuel"]');
  const band = () => container.querySelector('[data-pitwall-decision-band]');
  await waitFor(() => expect(fuel()).not.toBeNull());
  const detail = client.getQueryData<{
    health: object; telemetry: { v3_normalized: object };
  }>(key)!;
  const start = Date.now() + 1;
  const stamp = (offset: number) => new Date(start + offset).toISOString();
  const clock = vi.spyOn(Date, "now").mockReturnValue(start + 100);
  const frame = async (capture: number, health: object | null, receipt = capture) => {
    await act(async () => {
      client.setQueryData(key, {
        ...detail, health: health && { ...detail.health, received_at: stamp(50), ...health },
        telemetry: { ...detail.telemetry, received_at: stamp(receipt), captured_at: stamp(capture),
          v3_normalized: { ...detail.telemetry.v3_normalized, capturedAt: stamp(capture),
            fuel: { fuelLitres: 55.4, fuelPerLapLitres: 3, fuelCapacityLitres: 100 } } },
      });
      await new Promise(resolve => setTimeout(resolve, 5));
    });
  };
  try {
    await frame(0, null);
    expect(band()).toHaveTextContent(/PIT OVER/);
    expect(fuel()).toHaveTextContent(/55[.,]4/);
    await frame(0, { game_connected: false });
    expect(band()).toBeNull();
    await frame(0, {}, 60);
    expect(band()).toBeNull();
    await frame(20, {}); // Late response, received before loss.
    expect(band()).toBeNull();
    await frame(65, { game_connected: false });
    expect(band()).toHaveTextContent(/PIT OVER/);
    await frame(65, { telemetry_available: false, received_at: stamp(70) });
    expect(band()).toBeNull();
    await frame(75, {});
    expect(band()).toHaveTextContent(/PIT OVER/);
    await frame(75, { client_last_ingest_http_status: 403, received_at: stamp(80) });
    expect(band()).toBeNull();
    await frame(75, {});
    expect(band()).toBeNull();
    await frame(90, { diagnostic_code: "INGEST_403" });
    expect(band()).toHaveTextContent(/PIT OVER/);
    clock.mockReturnValue(start + 3090);
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    expect(band()).toBeNull();
    expect(fuel()).not.toHaveTextContent(/55[.,]4/);
    expect(container).toHaveTextContent("1:42.400");
  } finally {
    clock.mockRestore();
  }
}