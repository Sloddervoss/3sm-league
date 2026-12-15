import type { HandoffReport } from "./rotationHandoff";

const clock = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;

/** Read-only offline report; not mounted in the live pitwall. */
export function RotationHandoffReport({ result }: { result: HandoffReport }) {
  if (!result) return null;
  const { actual, next, window, preparationSeconds, readiness, unassignedSeconds } = result;
  return <section>
    <p>Nu: {actual ?? "onbekend"} · Gepland: {next ?? "onbekend"}</p>
    <p>Wissel (racetijd): {window ? `${clock(window.earliest)}–${clock(window.latest)}` : "onbekend"}</p>
    <p>Voorbereiding: {preparationSeconds == null ? "onbekend" : clock(preparationSeconds)}</p>
    <p>Status: {readiness === "ready" ? "Gereed" : readiness === "notReady" ? "Niet gereed" : "Onbekend"}</p>
    <p>Niet ingedeeld: {clock(unassignedSeconds)}</p>
  </section>;
}
