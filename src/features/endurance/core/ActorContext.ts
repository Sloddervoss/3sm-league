import { createContext, useContext } from "react";
import type { ENDURANCE_TEST_ACTORS } from "./testActors";

/**
 * ActorContext — oorspronkelijk "test-als" voor de canary.
 *
 * Naast de vaste test-actors kan de geselecteerde actor een ECHTE user-id zijn
 * (bijv. een aangesloten tester/manager). `displayName` lost vandaar altijd een
 * leesbaar label op, in volgorde:
 *   1. eigen zelf-id  -> "Ik (jij)"
 *   2. echte profielnaam (binnenkomt via de `names`-map, gevuld in de shell)
 *   3. test-actor-label
 *   4. id-voorvoegsel (laatste redmiddel)
 *
 * Deze module is bewust onderdeel van de puur geïsoleerde planning-kern en
 * raakt het data-platform dus niet aan. De profielnamen (supabase/public_profiles)
 * worden in de repository-laag opgehaald en als `names`-prop aangeleverd.
 */
interface EnduranceActorContextValue {
  /** Geselecteerde actor-id (default: de echte user-id = "Ik"). */
  actorId: string;
  /** Kies een actor. */
  setActorId: (id: string) => void;
  /** Naam van een actor-id als prettig label (voor tonen van coureurs). */
  displayName: (id: string) => string;
  /** Lijst met test-coureurs (excl. "Ik"). */
  testActors: typeof ENDURANCE_TEST_ACTORS;
}

export const EnduranceActorContext = createContext<EnduranceActorContextValue | null>(null);

export function useEnduranceActor(): EnduranceActorContextValue {
  const context = useContext(EnduranceActorContext);
  if (!context) throw new Error("useEnduranceActor moet binnen EnduranceActorProvider gebruikt worden");
  return context;
}
