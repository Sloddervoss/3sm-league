import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useAuth } from "@/contexts/AuthContext";
import { enduranceClient } from "./dataAccess";
import type { IRacingCatalogEvent } from "../calendar/iracingCatalogPresentation";

export type Round = {
  expectedMonth?: string | null; key: string; track: string; event: string | null; classes: string[];
  total: number; mine: boolean; choice: string | null; changed: boolean;
  options: { at: string; picked: boolean; count: number }[];
  drivers: null | { name: string; choice: string | null; times: string[]; changed: boolean }[];
};
export type Change = { round: Round; interested: boolean; times?: string[]; choice?: string | null };
export const picks = (round: Round) => round.options.filter(t => t.picked && Date.parse(t.at) > Date.now()).map(t => t.at);
export function matchRound(rounds: Round[], event: IRacingCatalogEvent) {
  if (!event.id.startsWith("preview:")) return rounds.find(r => r.event === event.id);
  const row = rounds.find(r => !r.event && `preview:${r.key}` === event.id && r.track === event.circuit);
  if (!row) return;
  // Never offer stale times if the upstream preview was corrected after seeding.
  const starts = event.previewStarts?.filter(t => Date.parse(t) > Date.now()) ?? [];
  const active = row.options.filter(t => Date.parse(t.at) > Date.now());
  if (starts.length === active.length && starts.every((t,i) => Date.parse(t) === Date.parse(active[i].at))) return row;
}
export function useRoundInterest() {
  const { user, isSuperAdmin, isEnduranceManager } = useAuth();
  const client = useQueryClient();
  const queryKey = ["endurance", "round-interest", user?.id, Boolean(isSuperAdmin || isEnduranceManager)] as const;
  const query = useQuery({ queryKey, enabled: Boolean(user), refetchInterval: 60_000, retry: 1,
    queryFn: async () => {
      const { data, error } = await enduranceClient().rpc("endurance_round_interest");
      if (error || !Array.isArray(data)) throw new Error("Interest unavailable");
      return data as unknown as Round[];
    },
  });
  const coverage = useQuery({ queryKey: ["endurance", "official-round-coverage", user?.id],
    enabled: Boolean(user), refetchInterval: 60_000, retry: 1,
    queryFn: async () => {
      const { data, error } = await enduranceClient().rpc("endurance_covered_rounds");
      if (error || !Array.isArray(data)) throw new Error("Coverage unavailable");
      return new Set(data.map(row => `preview:${row.round_key}`));
    },
  });
  const save = useMutation({
    mutationFn: async ({ round, interested, times = picks(round), choice = round.choice }: Change) => {
      const { error } = await enduranceClient().rpc("endurance_save_round_interest", {
        p_key: round.key, p_event: round.event, p_interested: interested,
        p_times: interested ? times : [], p_class: interested ? choice : null,
      });
      if (error) throw new Error("Interest not saved");
    },
    onSettled: async () => { await client.invalidateQueries({ queryKey: ["endurance"], predicate: q => String(q.queryKey[1]).includes("interest") }); },
  });
  return { covered: coverage.data, rounds: query.data ?? [], unavailable: query.isError || coverage.isError, save: save.mutate,
    pending: save.isPending, failed: save.isError ? save.variables?.round.key : undefined };
}
export type Interest = ReturnType<typeof useRoundInterest>;