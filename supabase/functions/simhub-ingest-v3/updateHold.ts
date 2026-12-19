// The database resolves the effective minimum from the authenticated device.
// Compare the current frame first; legacy clients only report through health.
export function needsUpdate(version: string | null | undefined, minimum: string | null): boolean {
  if (minimum === null) return false;
  if (!version || !/^\d{1,5}(\.\d{1,5}){3}$/.test(version)) return true;
  const parts = version.split(".").map(Number);
  const floor = minimum.split(".").map(Number);
  const i = parts.findIndex((v, j) => v !== floor[j]);
  return i !== -1 && parts[i] < floor[i];
}
