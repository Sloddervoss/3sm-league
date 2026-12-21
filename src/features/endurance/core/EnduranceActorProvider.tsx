import { useCallback, useMemo, useState, type ReactNode } from "react";
import { ENDURANCE_TEST_ACTORS } from "./testActors";
import { EnduranceActorContext } from "./ActorContext";

export function EnduranceActorProvider({
  selfId,
  names,
  children,
}: {
  selfId: string;
  /** Echte profielnamen per user-id (iRacing-naam primair) voor naamresolutie. */
  names: ReadonlyMap<string, string>;
  children: ReactNode;
}) {
  const [actorId, setActorId] = useState<string>(selfId);

  const displayName = useCallback(
    (id: string) => {
      if (id === selfId) return "Ik (jij)";
      const profile = names.get(id);
      if (profile) return profile;
      return ENDURANCE_TEST_ACTORS.find((actor) => actor.id === id)?.label ?? id.slice(0, 8);
    },
    [selfId, names]
  );

  const value = useMemo(
    () => ({ actorId, setActorId, displayName, testActors: ENDURANCE_TEST_ACTORS }),
    [actorId, displayName]
  );

  return <EnduranceActorContext.Provider value={value}>{children}</EnduranceActorContext.Provider>;
}
