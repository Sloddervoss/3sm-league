import { useEffect, useState } from "react";
import Navbar from "@/components/Navbar";
import StickyRaceBar from "@/components/StickyRaceBar";
import Footer from "@/components/Footer";
import NewTeamCard from "@/components/preview/NewTeamCard";
import PreviewModal from "@/components/preview/PreviewModal";
import TeamModal from "@/components/preview/TeamModal";
import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { useTeams } from "@/hooks/data/useSharedQueries";
import { Car } from "lucide-react";
import type { Team } from "@/hooks/data/useSharedQueries";
import { useLanguage } from "@/i18n/useLanguage";
import { setSeoMeta } from "@/lib/seo";

type TeamMembership = {
  id: string;
  team_id: string;
  user_id: string;
  role: string;
  profiles: {
    display_name: string | null;
    iracing_name: string | null;
  } | null;
};

type TeamResult = {
  user_id: string;
  position: number | null;
  points: number | null;
};

type TeamWithStats = Team & {
  total: number;
  wins: number;
};

type PublicTeamProfile = {
  user_id: string | null;
  display_name: string | null;
  iracing_name: string | null;
};

const loadTeamMemberships = async (): Promise<TeamMembership[]> => {
  const { data: membershipRows, error: membershipError } = await supabase
    .from("team_memberships")
    .select("id, team_id, user_id, role");
  if (membershipError) throw membershipError;

  const memberships = membershipRows || [];
  const userIds = [...new Set(memberships.map((membership) => membership.user_id).filter(Boolean))];
  if (!userIds.length) return [];

  const { data: profileRows, error: profileError } = await supabase
    .from("public_profiles")
    .select("user_id, display_name, iracing_name")
    .in("user_id", userIds);
  if (profileError) throw profileError;

  const profiles = new Map(
    ((profileRows || []) as PublicTeamProfile[])
      .filter((profile): profile is PublicTeamProfile & { user_id: string } => Boolean(profile.user_id))
      .map((profile) => [profile.user_id, profile]),
  );

  return memberships.map((membership) => ({
    ...membership,
    profiles: profiles.get(membership.user_id) || null,
  }));
};

const TeamsPage = () => {
  const { language } = useLanguage();
  const [selectedTeam, setSelectedTeam] = useState<TeamWithStats | null>(null);
  const { data: teams = [], isLoading } = useTeams();

  const { data: memberships = [], isLoading: loadingMembers } = useQuery({
    queryKey: ["team-memberships-with-profiles"],
    queryFn: loadTeamMemberships,
  });

  const { data: results = [], isLoading: loadingPoints } = useQuery({
    queryKey: ["team-results"],
    queryFn: async (): Promise<TeamResult[]> => {
      const { data, error } = await supabase.from("race_results").select("user_id, position, points");
      if (error) throw error;
      return (data || []) as TeamResult[];
    },
  });

  const getTeamMembers = (teamId: string) =>
    memberships.filter((m) => m.team_id === teamId);

  const getTeamStats = (teamId: string) => {
    const ids = getTeamMembers(teamId).map((m) => m.user_id);
    let total = 0, wins = 0;
    results.forEach((r) => {
      if (ids.includes(r.user_id)) { total += r.points || 0; if (r.position === 1) wins++; }
    });
    return { total, wins };
  };

  const sortedTeams = [...teams]
    .map((t): TeamWithStats => ({ ...t, ...getTeamStats(t.id) }))
    .sort((a, b) => b.total - a.total);

  useEffect(() => {
    setSeoMeta(language === "en"
      ? {
          title: "3SM Teams | iRacing Teams & Drivers",
          description: "Discover the teams in 3 Stripe Motorsport and see their drivers, points and wins in the 3SM iRacing league.",
          canonicalUrl: "https://3stripemotorsport.cc/teams/",
          ogTitle: "3SM Teams",
          ogDescription: "iRacing teams, drivers, points and wins in the 3SM league.",
        }
      : {
          title: "3SM Teams | iRacing Teams & Coureurs",
          description: "Ontdek de teams binnen 3 Stripe Motorsport en bekijk hun coureurs, punten en overwinningen in de 3SM iRacing league.",
          canonicalUrl: "https://3stripemotorsport.cc/teams/",
          ogTitle: "3SM Teams",
          ogDescription: "iRacing teams, coureurs, punten en overwinningen in de 3SM league.",
        });
  }, [language]);

  return (
    <div className="min-h-screen" style={{ background: "#08080f" }}>
      <Navbar />
      <StickyRaceBar />
      <main className="af af-teams pt-[108px]">
        <div className="container mx-auto px-4 max-w-7xl py-12">

          {/* Header */}
          <div className="mb-10">
            <div className="flex items-center gap-2 mb-1.5">
              <Car className="w-4 h-4 text-orange-500" />
              <span className="text-xs font-black text-orange-500 uppercase tracking-[0.25em]">3SM</span>
            </div>
            <h1 className="font-heading font-black text-4xl md:text-5xl text-white leading-none">TEAMS</h1>
          </div>

          {isLoading || loadingMembers || loadingPoints ? (
            <div className="grid gap-6 sm:grid-cols-2 xl:grid-cols-3">
              {[1,2,3,4].map((i) => (
                <div key={i} className="h-[480px] rounded-2xl animate-pulse" style={{ background: "rgba(255,255,255,0.03)" }} />
              ))}
            </div>
          ) : !sortedTeams.length ? (
            <div className="text-center py-24 text-gray-700">
              <Car className="w-12 h-12 mx-auto mb-4 opacity-30" />
              <p className="font-heading font-bold text-lg">Geen teams gevonden</p>
            </div>
          ) : (
            <div className="grid gap-6 sm:grid-cols-2 xl:grid-cols-3">
              {sortedTeams.map((team, i) => (
                <NewTeamCard
                  key={team.id}
                  team={team}
                  members={getTeamMembers(team.id)}
                  points={team.total}
                  wins={team.wins}
                  rank={i + 1}
                  onSelect={() => setSelectedTeam(team)}
                />
              ))}
            </div>
          )}
        </div>
      </main>
      <Footer />

      <PreviewModal open={!!selectedTeam} onClose={() => setSelectedTeam(null)} maxWidth="780px">
        {selectedTeam && <TeamModal team={selectedTeam} />}
      </PreviewModal>
    </div>
  );
};

export default TeamsPage;