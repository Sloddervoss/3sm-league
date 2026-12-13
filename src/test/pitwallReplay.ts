// Relative capture and receipt timing only, eight consecutive archived lap events.
// Milliseconds from first capture and delivery lag. No absolute times or identifiers.
export const lapTiming = [[0, 399], [98828, 405], [197778, 397], [295683, 424], [395478, 405], [493462, 427], [593416, 421], [691927, 398]] as const;

/** Synthetic input only. Capture and delivery are deliberately independent. */
export const epoch = Date.parse("2026-12-13T10:00:00Z");
export function frame(sequence: number, measuredMs: number, receivedMs: number, litres: number, team = "A") {
  const capturedAt = new Date(epoch + measuredMs).toISOString();
  return {
    team: { id: team, name: team }, timeline: [], planned_stints: [],
    telemetry: { session_id: team, sequence, captured_at: capturedAt, received_at: new Date(epoch + receivedMs).toISOString() },
    strategy: { strategy_status: "low_sample", current_fuel_litres: litres, fuel_per_lap_litres: 3 },
    v3_normalized: { capturedAt, transportSessionId: team,
      identity: { currentDriverId: team === "A" ? "11" : "22", carId: "5", trackId: 7 },
      fuel: { fuelLitres: litres, fuelPerLapLitres: 3, fuelCapacityLitres: 100 },
      session: { sessionTimeRemainingSeconds: 1000 }, timing: { completedLaps: 7, lastLapTimeSeconds: 90 } },
  };
}