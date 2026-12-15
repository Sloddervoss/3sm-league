import "./apex-calendar.css";
import Navbar from "@/components/Navbar";
import Footer from "@/components/Footer";
import NewHeroRace from "@/components/preview/NewHeroRace";
import NewRaceCard from "@/components/preview/NewRaceCard";
import SeasonBanner from "@/components/preview/SeasonBanner";
import PreviewModal from "@/components/preview/PreviewModal";
import RaceModal from "@/components/preview/RaceModal";
import { useRegistration } from "@/lib/useRegistration";
import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { useEffect, useState } from "react";
import { Calendar } from "lucide-react";
import { useNow, formatCountdown } from "@/lib/useCountdown";
import type { RaceWithLeagueSummary } from "@/lib/raceTypes";
import { useLanguage } from "@/i18n/useLanguage";
import { setSeoMeta } from "@/lib/seo";
import { isRaceLiveForDisplay, isRaceRegistrationOpen } from "@/lib/raceRegistration";

type CalendarRace = RaceWithLeagueSummary;

const CalendarPage = () => {
  const { language } = useLanguage();
  const now = useNow();
  const reg = useRegistration();
  const [selectedRace, setSelectedRace] = useState<CalendarRace | null>(null);

  const { data: races = [], isLoading: racesLoading } = useQuery({
    queryKey: ["races-with-leagues"],
    queryFn: async (): Promise<CalendarRace[]> => {
      const { data } = await supabase
        .from("races")
        .select("*, leagues(name, car_class, id, season)")
        .order("race_date", { ascending: true });
      return (data || []) as CalendarRace[];
    },
  });

  const { data: leagues = [], isLoading: leaguesLoading } = useQuery({
    queryKey: ["leagues-for-standings"],
    queryFn: async () => {
      const { data } = await supabase
        .from("leagues")
        .select("id, name, season, car_class")
        .order("created_at", { ascending: false });
      return data || [];
    },
  });

  const liveRace = races.find((race) => isRaceLiveForDisplay(race, now)) as CalendarRace | undefined;
  const upcomingRace = [...races]
    .filter((r) => isRaceRegistrationOpen(r, now))
    .sort((a, b) => new Date(a.race_date).getTime() - new Date(b.race_date).getTime())[0] as CalendarRace | undefined;
  const nextRace = liveRace || upcomingRace;

  const activeLeague = leagues?.[0];

  useEffect(() => {
    setSeoMeta(language === "en"
      ? {
          title: "iRacing Race Calendar Netherlands | 3SM",
          description: "View the 3SM iRacing race calendar: upcoming races, circuits, times and registration with a Dutch sim racing community.",
          canonicalUrl: "https://3stripemotorsport.cc/calendar/",
          ogTitle: "3SM Race Calendar",
          ogDescription: "Upcoming 3SM iRacing races, circuits, times and registration.",
        }
      : {
          title: "iRacing racekalender Nederland | 3SM",
          description: "Bekijk de 3SM iRacing racekalender: aankomende races, circuits, tijden en inschrijven bij een Nederlandse sim racing community.",
          canonicalUrl: "https://3stripemotorsport.cc/calendar/",
          ogTitle: "3SM racekalender",
          ogDescription: "Aankomende 3SM iRacing races, circuits, tijden en inschrijven.",
        });
  }, [language]);

  return (
    <div className="min-h-screen" style={{ background: "#08080f" }}>
      <Navbar />
      <main className="ac-page pt-16">
        <div className="container mx-auto px-4 max-w-7xl py-8">

          {/* Page title */}
          <div className="flex items-center gap-2 mb-8 pt-4">
            <Calendar className="w-4 h-4 text-orange-500" />
            <span className="text-xs font-black text-orange-500 uppercase tracking-[0.25em]">Race Kalender</span>
          </div>

          {/* Hero next race.
              Tijdens het laden staat hier een skelet met dezelfde hoogte als het
              echte blok (gemeten: 527 px op mobiel, 409 px op desktop). Zonder dat
              wordt het blok pas ingevoegd als de races binnenkomen en schuift de
              hele lijst eronder 559 px omlaag (gemeten CLS 0,3381). */}
          {(nextRace || racesLoading) && (
            <section className="mb-8">
              {nextRace ? (
                <NewHeroRace
                  race={nextRace}
                  countdown={formatCountdown(nextRace.race_date, now)}
                  registrantCount={0}
                  isRegistered={reg.isRegisteredForRace(nextRace.id, nextRace.leagues?.id)}
                  isRegisteredViaSeason={reg.isRegisteredViaSeason(nextRace.leagues?.id)}
                  onSelect={() => setSelectedRace(nextRace)}
                />
              ) : (
                <div
                  role="status"
                  aria-label="Volgende race laden"
                  className="w-full animate-pulse rounded-2xl bg-white/[0.03] ring-1 ring-white/[0.06] min-h-[527px] lg:min-h-[409px]"
                />
              )}
            </section>
          )}

          {/* Race list — full width */}
          <div>
            <div className="flex items-center gap-2 mb-6">
              <Calendar className="w-4 h-4 text-orange-500" />
              <span className="text-xs font-black text-orange-500 uppercase tracking-[0.25em]">Alle Races</span>
            </div>

            {activeLeague ? (
              <SeasonBanner
                leagueId={activeLeague.id}
                leagueName={activeLeague.name}
                season={activeLeague.season}
                carClass={activeLeague.car_class}
                registrantCount={reg.seasonRegCount(activeLeague.id)}
                isRegistered={reg.isRegisteredForSeason(activeLeague.id)}
                isAuthenticated={Boolean(reg.user)}
                profileComplete={reg.profileComplete}
                isLoading={reg.registerForSeason.isPending || reg.unregisterFromSeason.isPending}
                onRegister={() => reg.registerForSeason.mutate(activeLeague.id)}
                onUnregister={() => reg.unregisterFromSeason.mutate(activeLeague.id)}
              />
            ) : leaguesLoading ? (
              <div
                role="status"
                aria-label="Seizoen laden"
                className="animate-pulse rounded-2xl bg-white/[0.03] ring-1 ring-white/[0.06] min-h-[165px]"
              />
            ) : null}

            <div className="space-y-3" aria-busy={racesLoading || undefined}>
              {/* Skelet met de kaarthoogte (gemeten: 195 px mobiel, 102 px desktop)
                  zodat de eerste kaart op dezelfde plek staat als de echte. */}
              {racesLoading && (
                <div role="status" aria-label="Races laden" className="space-y-3">
                  {[0, 1, 2].map((i) => (
                    <div
                      key={`race-skeleton-${i}`}
                      className="animate-pulse rounded-xl bg-white/[0.03] ring-1 ring-white/[0.06] min-h-[195px] lg:min-h-[102px]"
                    />
                  ))}
                </div>
              )}
              {!racesLoading && races.filter((race) => race.status !== "completed" && race.status !== "cancelled").map((race, i) => {
                const leagueId = race.leagues?.id;
                return (
                  <NewRaceCard
                    key={race.id}
                    race={race}
                    index={i}
                    featured={race.id === nextRace?.id}
                    live={isRaceLiveForDisplay(race, now)}
                    countdown={isRaceRegistrationOpen(race, now) ? formatCountdown(race.race_date, now) : null}
                    isRegistered={reg.isRegisteredForRace(race.id, leagueId) || reg.isRegisteredViaSeason(leagueId)}
                    onSelect={() => setSelectedRace(race)}
                  />
                );
              })}
              {!racesLoading && !races.length && (
                <div className="text-center py-16 text-gray-700 text-sm">Geen races gevonden</div>
              )}
            </div>
          </div>
        </div>
      </main>
      <Footer />

      <PreviewModal open={!!selectedRace} onClose={() => setSelectedRace(null)}>
        {selectedRace && (
          <RaceModal
            race={selectedRace}
            registration={isRaceRegistrationOpen(selectedRace, now) ? {
              isRegistered: reg.isRegisteredForRace(selectedRace.id, selectedRace.leagues?.id),
              isRegisteredViaSeason: reg.isRegisteredViaSeason(selectedRace.leagues?.id),
              isAuthenticated: Boolean(reg.user),
              profileComplete: reg.profileComplete,
              isLoading: reg.registerForRace.isPending || reg.unregisterFromRace.isPending,
              hasLeague: !!selectedRace.leagues?.id,
              onRegister: () => reg.registerForRace.mutate({ raceId: selectedRace.id, leagueId: selectedRace.leagues?.id }),
              onUnregister: () => reg.unregisterFromRace.mutate(selectedRace.id),
            } : undefined}
          />
        )}
      </PreviewModal>
    </div>
  );
};

export default CalendarPage;