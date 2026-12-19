// Synthetic observations only. Freeze clocks separately from the global snapshot.
export function evidence(frames) {
  const zoneMs = Array(12).fill(null), counterMs = Array(4).fill(null);
  const values = [], counters = [];
  for (const f of frames) {
    f.zones ??= Array.from({length:4}, (_,w) => Array(3).fill(f.wear[w] ?? null));
    const time = Math.max(1,f.measured);
    f.zones.flat().forEach((value,k) => {
      if (value !== null && (values[k] == null || Math.abs(value-values[k]) > 0.050000001)) {
        values[k] = value;
        zoneMs[k] = time;
      }
    });
    f.sets.forEach((value,w) => {
      if (value != null && value !== counters[w]) {
        counters[w] = value;
        counterMs[w] = Math.max(1,f.at);
      }
    });
    f.evidence = {epoch:'ab'.repeat(16),zoneMs:[...zoneMs],counterMs:[...counterMs]};
  }
  return frames;
}
