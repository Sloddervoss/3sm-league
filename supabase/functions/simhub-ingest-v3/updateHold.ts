// Bind only to a server-resolved device. Provision SHA-256 digests on the host,
// never commit device identities. An empty deployment list disables holds.
export const heldDevices: readonly string[] = []; // host-provisioned
export function needsUpdate(version: string | null | undefined): boolean {
  if (!version || !/^\d{1,5}(\.\d{1,5}){3}$/.test(version)) return true;
  const parts = version.split(".").map(Number);
  const old = [0, 4, 2, 1];
  const i = parts.findIndex((v, j) => v !== old[j]);
  return i === -1 || parts[i] < old[i];
}
