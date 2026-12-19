import { EnduranceStoreContext } from "./enduranceStoreContext";
import { type ReactNode, useEffect, useMemo, useReducer } from "react";
import { reduceEnduranceState } from "./actions";
import { assertLocalEnduranceEnvironment } from "./environment";
import { createEnduranceSeed } from "./seed";
import { getActivePersona } from "./selectors";
import { ENDURANCE_SCHEMA_VERSION, ENDURANCE_STORAGE_KEY, type EnduranceState } from "./types";

const isValidState = (value: unknown): value is EnduranceState => {
  if (!value || typeof value !== "object") return false;
  const state = value as Partial<EnduranceState>;
  return state.schemaVersion === ENDURANCE_SCHEMA_VERSION
    && typeof state.activePersonaId === "string"
    && Array.isArray(state.personas)
    && Array.isArray(state.events)
    && Array.isArray(state.registrations)
    && Array.isArray(state.stints)
    && Array.isArray(state.auditLog);
};

const loadEnduranceState = (): EnduranceState => {
  assertLocalEnduranceEnvironment();
  if (typeof window === "undefined") return createEnduranceSeed();
  try {
    const raw = window.localStorage.getItem(ENDURANCE_STORAGE_KEY);
    if (!raw) return createEnduranceSeed();
    const parsed: unknown = JSON.parse(raw);
    return isValidState(parsed) ? parsed : createEnduranceSeed();
  } catch {
    return createEnduranceSeed();
  }
};

export const EnduranceStoreProvider = ({ children }: { children: ReactNode }) => {
  const [state, dispatch] = useReducer(reduceEnduranceState, undefined, loadEnduranceState);

  useEffect(() => {
    window.localStorage.setItem(ENDURANCE_STORAGE_KEY, JSON.stringify(state));
  }, [state]);

  const activePersona = useMemo(() => getActivePersona(state), [state]);
  const reset = () => {
    window.localStorage.removeItem(ENDURANCE_STORAGE_KEY);
    window.location.reload();
  };

  return (
    <EnduranceStoreContext.Provider value={{ state, activePersona, dispatch, reset }}>
      {children}
    </EnduranceStoreContext.Provider>
  );
};
