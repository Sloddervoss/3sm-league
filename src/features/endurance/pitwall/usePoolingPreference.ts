import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";

/** Alleen de server bepaalt de standaardwaarde en welk account wordt gewijzigd. */
export async function loadPoolingState(): Promise<boolean> {
  const { data, error } = await supabase.rpc("pitwall_pooling_state");
  const record = (data ?? {}) as Record<string, unknown>;
  if (error || (record.source !== "policy" && record.source !== "default") || typeof record.poolingEnabled !== "boolean") {
    throw new Error("pooling_state_unavailable");
  }
  return record.poolingEnabled;
}

export function usePoolingPreference(viewer: string) {
  const queryClient = useQueryClient();
  const queryKey = ["pitwall", "pooling", viewer];
  const query = useQuery({
    queryKey,
    queryFn: loadPoolingState,
    refetchInterval: 300_000,
    retry: false,
  });
  const mutation = useMutation({
    mutationFn: async (enabled: boolean) => {
      const { data, error } = await supabase.rpc("pitwall_set_pooling", { p_enabled: enabled });
      const record = (data ?? {}) as Record<string, unknown>;
      if (error || record.ok !== true || record.poolingEnabled !== enabled) throw new Error("pooling_update_failed");
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey }),
  });
  return {
    enabled: query.isSuccess ? query.data : undefined,
    pending: mutation.isPending || query.isFetching || query.isPending,
    failed: query.isError || mutation.isError,
    toggle: () => {
      if (query.isError) void query.refetch();
      else if (query.isSuccess) mutation.mutate(!query.data);
    },
  };
}
