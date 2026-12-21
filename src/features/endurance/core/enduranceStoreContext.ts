import { createContext, useContext, type Dispatch } from "react";
import type { EnduranceAction } from "./actions";
import type { EndurancePersona, EnduranceState } from "./types";

interface EnduranceStoreValue {
  state: EnduranceState;
  activePersona: EndurancePersona;
  dispatch: Dispatch<EnduranceAction>;
  reset: () => void;
}

export const EnduranceStoreContext = createContext<EnduranceStoreValue | null>(null);

export const useEnduranceStore = () => {
  const context = useContext(EnduranceStoreContext);
  if (!context) throw new Error("useEnduranceStore moet binnen EnduranceStoreProvider worden gebruikt.");
  return context;
};
