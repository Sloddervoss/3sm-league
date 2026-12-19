import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { loadLearnedPitLoss, type LearnedPitLoss, type PitLossScope } from "./strategy/learnedPitLoss";

const refreshMs = 10_000;

export function useLearnedPitLoss(scope: PitLossScope): LearnedPitLoss | null {
  const query = useQuery({
    queryKey: ["pitwall", "learnedPitLoss", "v2", scope],
    queryFn: async ({ signal }) => {
      const started = Date.now();
      const result = await loadLearnedPitLoss(supabase, scope);
      const elapsed = Date.now() - started;
      return signal.aborted || elapsed < 0 || elapsed >= refreshMs ? null : result;
    },
    refetchInterval: refreshMs,
    refetchOnMount: "always",
    refetchOnReconnect: "always",
    staleTime: 2 * refreshMs,
    gcTime: 0,
    retry: false,
  });
  return query.isFetchedAfterMount && query.isSuccess && !query.isPlaceholderData && !query.isStale ? query.data : null;
}
