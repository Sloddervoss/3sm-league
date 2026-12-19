import type { ObservationPolicyV1 } from "../_shared/observationPolicyV1.ts";
import { exact, utc } from "../_shared/pitVisitV1.ts";

const uuid =
  /^(?!00000000-0000-0000-0000-000000000000)[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

// A fresh grant for this exact response only. The client must discard it
// after 60s (monotonic), on binding change or on loss of readiness.
export async function pitVisitCapability(
  policy: ObservationPolicyV1 | undefined,
  deviceId: string | null,
  ownerUserId: string | null,
  lookup: (
    signal: AbortSignal,
  ) => PromiseLike<{ data: unknown; error: unknown }>,
) {
  if (
    policy?.captureAllowed !== true ||
    (policy.policyVersion !== 1 && policy.policyVersion !== 2) ||
    typeof deviceId !== "string" || !uuid.test(deviceId) ||
    typeof ownerUserId !== "string" || !uuid.test(ownerUserId)
  ) return;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // Race as well as abort: even an adapter ignoring cancellation must not
    // hold the accepted telemetry response indefinitely.
    const deadline = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        resolve(null);
        controller.abort();
      }, 250);
    });
    const reply = await Promise.race([lookup(controller.signal), deadline]);
    if (!reply || reply.error !== null) return;
    const grant = reply.data;
    if (
      exact(grant, [
        "deviceId",
        "ownerUserId",
        "policyVersion",
        "policyUpdatedAt",
      ]) && grant.deviceId === deviceId && grant.ownerUserId === ownerUserId &&
      grant.policyVersion === policy.policyVersion && utc(grant.policyUpdatedAt)
    ) return { policyUpdatedAt: grant.policyUpdatedAt };
  } catch {
    // Never expose RPC diagnostics, and never fail the core ACK.
    return;
  } finally {
    clearTimeout(timer);
  }
}
