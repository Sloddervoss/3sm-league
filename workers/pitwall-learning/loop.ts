import { processLineWindow, type LineWindow } from "../../src/features/endurance/pitwall/learning/lineShadow.ts";
import { fitFuelCandidate, type FuelExample } from "../../src/features/endurance/pitwall/learning/fuelCandidate.ts";
import { qualifyFuelRevision, type VisibleFuelRevision, type QualifiedFuelObservation, type ProspectiveFuelForecast } from "../../src/features/endurance/pitwall/learning/fuelEvidence.ts";
import { admittedLegacy, qualifyLegacyRevision, type ServerFuelFacts } from "../../src/features/endurance/pitwall/learning/serverEvidence.ts";
export interface FuelDatabase {
  call<T>(name: string, args: unknown[]): Promise<T>;
}
interface Job { job_id: string; lease_token: string; kind: string }
type LineReply = LineWindow | {blocked:true; retry?:"stale_frame"} | null;
const withdrawn = new Set(["policy_revoked", "policy_missing", "policy_version_mismatch", "owner_missing"]);
interface Window {
  observations: QualifiedFuelObservation[];
  forecasts: ProspectiveFuelForecast[];
  examples: FuelExample[];
  asOf: number;
  minExamples?: number;
}
export interface CycleResult { jobs: number; materialized: number; observations: number; examples: number; candidates: number; retries: number }
/** Actual bounded caller of the existing queue, causal adapter and fitted candidate. */
export async function runFuelCycle(db: FuelDatabase): Promise<CycleResult> {
  const result: CycleResult = { jobs: 0, materialized: 0, observations: 0, examples: 0, candidates: 0, retries: 0 };
  const jobs = await db.call<Job[]>("claim_jobs", [5, 60]);
  // Make every capture in this lease visible before any prospective seal.
  // Preserve validation order: line_source also covers other leases.
  jobs.sort((a, b) => Number(b.kind === "materialize_capture_batch") - Number(a.kind === "materialize_capture_batch"));
  for (const job of jobs) {
    result.jobs++;
    try {
      if (job.kind === "materialize_capture_batch") {
        const response = await db.call<{ ok: boolean }>("materialize_capture_batch", [job.job_id, job.lease_token]);
        if (!response.ok) throw new Error("materialization_not_committed");
        result.materialized++; continue;
      }
      const lease = [job.job_id, job.lease_token];
      let line = await db.call<LineReply>("line_source", lease);
      // Only explicit SQL NULL means a non-line job. No downgrade on rejection.
      if (line !== null) {
        if (!("blocked" in line)) {
          const decision = processLineWindow(line);
          if (!await db.call("line_store", [...lease, line.token, decision])) {
            // Distinguish withdrawal from a retryable snapshot conflict.
            line = await db.call<LineReply>("line_source", lease);
            if (!line || !("blocked" in line)) throw new Error("line_changed");
          }
        }
        const wait = "blocked" in line && line.retry === "stale_frame";
        const done = await db.call<{ok:boolean; error?:string}>("finish_job",
          [...lease, wait ? "retry" : "done", wait ? "stale_frame" : null]);
        // A withdrawal racing finish_job prevents both outcomes. Do not send
        // a generic retry; the queue itself excludes withdrawn sources.
        if (!done.ok && withdrawn.has(done.error ?? "")) continue;
        if (!done.ok) throw new Error("finish_not_committed");
        if (wait) result.retries++;
        continue;
      }
      const source = await db.call<VisibleFuelRevision | null>("fuel_worker_source", lease);
      const admitted = source?.allowed === true && source.superseded === false && source.sessionType === "Race";
      let observation = admitted && source.route === "v2" ? qualifyFuelRevision(source) : null;
      const serverDerived = admitted && admittedLegacy(source);
      if (serverDerived) {
        const facts = await db.call<ServerFuelFacts | null>("fuel_worker_server_source", [job.job_id, job.lease_token]);
        observation = qualifyLegacyRevision(source, facts);
      }
      if (observation) {
        // The client record function pins the observation block it validated;
        // server-derived facts need the matching pin against their own source.
        const recorded = await db.call<boolean>(serverDerived ? "fuel_worker_record_server" : "fuel_worker_record", [job.job_id, job.lease_token, observation]);
        if (!recorded) throw new Error("qualification_not_committed");
        result.observations++;
        let window = await db.call<Window | null>("fuel_worker_window", [observation.owner, observation.context]);
        if (!window) throw new Error("policy_changed");
        for (const forecast of window.forecasts) {
          if (forecast.targetLap === observation.lap && forecast.session === observation.session) {
            const id = await db.call<string | null>("fuel_worker_example", [forecast.id, observation.revision]);
            if (id) result.examples++;
          }
        }
        const baseline = window.observations.filter(row => row.session === observation.session && row.knownAt <= observation.knownAt)
          .sort((a, b) => b.knownAt - a.knownAt).slice(0, 20).map(row => row.usedLitres);
        if (baseline.length >= 3) await db.call("fuel_worker_forecast", [observation.revision, baseline]);
        window = await db.call<Window | null>("fuel_worker_window", [observation.owner, observation.context]);
        if (!window) throw new Error("policy_changed");
        if (window.examples.length >= (window.minExamples ?? 100)) {
          const candidate = fitFuelCandidate(window.examples, window.asOf);
          if (candidate) {
            const saved = await db.call<string | null>("fuel_worker_save_model", [observation.owner, observation.context, candidate]);
            if (saved) result.candidates++;
          }
        }
      }
      const done = await db.call<{ ok: boolean }>("finish_job", [job.job_id, job.lease_token, "done", null]);
      if (!done.ok) throw new Error("finish_not_committed");
    } catch {
      // Never log payloads, account IDs, connection strings, lease tokens or SQL errors.
      result.retries++;
      await db.call("finish_job", [job.job_id, job.lease_token, "retry", "fuel_worker_error"]);
    }
  }
  return result;
}
