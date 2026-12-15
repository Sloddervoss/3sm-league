import { createContext, useContext } from "react";
import type { CommunitySupportStore } from "./CommunitySupportProvider";

export const CommunitySupportContext = createContext<CommunitySupportStore | null>(null);

export const useCommunitySupport = () => {
  const context = useContext(CommunitySupportContext);
  if (!context) throw new Error("useCommunitySupport must be used within CommunitySupportProvider");
  return context;
};
