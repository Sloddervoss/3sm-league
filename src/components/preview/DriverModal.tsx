/**
 * DriverModal — driver profiel in popup
 */
import { useId, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { useTeams } from "@/hooks/data/useSharedQueries";
import "./apex-drivers.css";
import { useLanguage } from "@/i18n/useLanguage";
import { Shield, Zap } from "lucide-react";

const SAFETY_COLOR: Record<string, string> = { A: "#22c55e", B: "#eab308", C: "#f97316", D: "#ef4444" };
const PODIUM_COLOR = ["#facc15", "#94a3b8", "#d97706"];

const RANK_STYLE: Record<string, { color: string; bg: string; border: string }> = {
  "Rookie":        { color: "#9ca3af", bg: "rgba(156,163,175,0.1)", border: "rgba(156,163,175,0.25)" },
  "Stripe 3":      { color: "#cd7f32", bg: "rgba(205,127,50,0.1)",  border: "rgba(205,127,50,0.25)" },
  "Stripe 2":      { color: "#94a3b8", bg: "rgba(148,163,184,0.1)", border: "rgba(148,163,184,0.25)" },
  "Stripe 1":      { color: "#f59e0b", bg: "rgba(245,158,11,0.1)",  border: "rgba(245,158,11,0.25)" },
  "Elite Stripe":  { color: "#f97316", bg: "rgba(249,115,22,0.1)",  border: "rgba(249,115,22,0.25)" },
  "Pro Stripe":    { color: "#a855f7", bg: "rgba(168,85,247,0.1)",  border: "rgba(168,85,247,0.25)" },
  "Legend Stripe": { color: "#facc15", bg: "rgba(250,204,21,0.1)",  border: "rgba(250,204,21,0.25)" },
};

const iRatingTier = (ir?: number) => {
  if (!ir)        return { label: "—",            pct: 0,   color: "#374151" };
  if (ir >= 6000) return { label: "World Class",  pct: 100, color: "#a855f7" };
  if (ir >= 4000) return { label: "Expert",       pct: 75,  color: "#3b82f6" };
  if (ir >= 2500) return { label: "Advanced",     pct: 55,  color: "#22c55e" };
  if (ir >= 1500) return { label: "Intermediate", pct: 38,  color: "#eab308" };
  return                 { label: "Rookie",       pct: 20,  color: "#f97316" };
};

interface Driver {
  user_id: string;
  display_name?: string | null;
  iracing_name?: string | null;
  iracing_id?: string | number | null;
  irating?: number | null;
  safety_rating?: string | null;
  team_id?: string | null;
  avatar_url?: string | null;
}


type Driver3sr = {
  current_score: number | null;
  ranked_races: number | null;
  is_ranked: boolean | null;
  rank_label: string | null;
};

type DriverRaceResult = {
  id: string;
  position: number | null;
  points: number | null;
  incidents: number | null;
  fastest_lap: boolean | null;
  races: {
    name: string;
    track: string;
    race_date: string;
  } | null;
};

interface Props {
  driver: Driver;
}

const categories = [
  ["sports_car", "Sports Car"],
  ["formula_car", "Formula Car"],
  ["oval", "Oval"],
  ["dirt_oval", "Dirt Oval"],
  ["dirt_road", "Dirt Road"],
] as const;

function DriverPerformance({ driver, winRate }: Props & { winRate: number }) {
  const en = useLanguage().language === "en";
  const label = en ? "iRacing category" : "iRacing-categorie";
  const id = useId();
  const [selected, setSelected] = useState(0);
  const [category, name] = categories[selected];
  const ratings = useQuery({
    queryKey: ["driver-category-ratings", driver.user_id],
    enabled: !!driver.user_id,
    staleTime: 0,
    retry: false,
    queryFn: async () => {
      const { data, error } = await supabase.rpc("get_driver_category_ratings", { p_user_id: driver.user_id });
      if (error) throw error;
      return data;
    },
  });

  // Never substitute the Sports Car profile for an absent discipline.
  const sports = category === "sports_car";
  const loading = !sports && ratings.isFetching;
  const failed = !sports && ratings.isError;
  const row = sports ? driver : (!loading && !failed ? ratings.data?.find(r => r.category === category) : undefined);
  const rating = Number.isFinite(row?.irating) && row.irating > 0 ? row.irating : undefined;
  const safety = row?.safety_rating?.trim();
  const tier = iRatingTier(rating);
  const missing = en ? "No data" : "Geen gegevens";
  const status = loading ? (en ? "Loading…" : "Laden…") : failed ? (en ? "Unavailable" : "Niet beschikbaar") : missing;

  return (
    <>
      <div className="ad-performance">
        <h3><span className="ad-cut"/>iRacing performance</h3>
        <div role="tablist" aria-label={label}>
          {categories.map(([key, title], index) => (
            <button type="button" role="tab" key={key} aria-selected={index === selected}
              aria-controls={id} tabIndex={index === selected ? 0 : -1}
              onClick={() => setSelected(index)}
              onKeyDown={event => {
                const last = categories.length - 1;
                let next: number;
                switch (event.key) {
                  case "ArrowLeft": next = index === 0 ? last : index - 1; break;
                  case "ArrowRight": next = index === last ? 0 : index + 1; break;
                  case "Home": next = 0; break;
                  case "End": next = last; break;
                  default: return;
                }
                event.preventDefault();
                setSelected(next);
                event.currentTarget.parentElement.querySelectorAll("button")[next].focus();
              }}>
              {title}
            </button>
          ))}
        </div>
        <select aria-label={label} aria-controls={id} value={category}
          onChange={event => setSelected(event.target.selectedIndex)}>
          {categories.map(([key, title]) => <option key={key} value={key}>{title}</option>)}
        </select>
      </div>
      <div className="ad-panel" id={id} role="tabpanel" aria-label={name} tabIndex={0} aria-live="polite" aria-busy={loading}>
        <div className="ad-rating">
          <div className="ad-row">iRating <em style={{ color: rating ? tier.color : "var(--ink)" }}>{rating ? tier.label : status}</em>
            <b className={rating ? undefined : "ad-missing"}>{rating?.toLocaleString() ?? "—"}</b>
          </div>
          <div className="ad-bar"><i style={{ width: `${Math.min(100, (rating ?? 0) / 80)}%`, color: tier.color }}/></div>
          <div className="ad-scale"><span>0</span><span>8000+</span></div>
        </div>
        <div className="ad-bottom">
          <span><Shield size={14}/>Safety Rating <b style={{ color: SAFETY_COLOR[safety?.split(" ")[0]] || "#9ca3af" }}>{safety || "—"}</b></span>
          <span><Zap size={13}/>{winRate}% win</span>
        </div>
      </div>
    </>
  );
}

const DriverModal = ({ driver }: Props) => {
  const en = useLanguage().language === "en";
  const { data: teams = [] } = useTeams();

  const { data: sr } = useQuery({
    queryKey: ["driver-3sr", driver.user_id],
    queryFn: async (): Promise<Driver3sr | null> => {
      const { data } = await supabase
        .from("driver_3sr")
        .select("current_score, ranked_races, is_ranked, rank_label")
        .eq("user_id", driver.user_id)
        .maybeSingle();
      return data as Driver3sr | null;
    },
  });

  const { data: raceResults = [], isLoading } = useQuery({
    queryKey: ["driver-modal-results", driver.user_id],
    staleTime: 5 * 60 * 1000,
    queryFn: async (): Promise<DriverRaceResult[]> => {
      const { data } = await supabase
        .from("race_results")
        .select("id, position, points, incidents, fastest_lap, races(name, track, race_date)")
        .eq("user_id", driver.user_id)
        .order("races(race_date)", { ascending: false });
      return (data || []) as DriverRaceResult[];
    },
  });

  const team         = teams.find((t) => t.id === driver.team_id);
  const teamColor    = team?.color || "#f97316";

  const name         = driver.display_name || driver.iracing_name || "Unknown";

  const wins       = raceResults.filter((r) => r.position === 1).length;
  const podiums    = raceResults.filter((r) => r.position !== null && r.position <= 3).length;
  const totalPts   = raceResults.reduce((a, r) => a + (r.points || 0), 0);
  const avgInc     = raceResults.length > 0
    ? (raceResults.reduce((a, r) => a + (r.incidents || 0), 0) / raceResults.length).toFixed(1)
    : "—";
  const finishes = raceResults
    .map((r) => r.position)
    .filter((position): position is number => position !== null);
  const bestFinish = finishes.length > 0 ? Math.min(...finishes) : null;
  const fastestLaps = raceResults.filter((r) => r.fastest_lap).length;
  const winRate    = raceResults.length > 0 ? Math.round((wins / raceResults.length) * 100) : 0;

  const metal = RANK_STYLE[sr?.rank_label ?? ""] ?? RANK_STYLE.Rookie;
  const logo = team && "logo_url" in team && typeof team.logo_url === "string" ? team.logo_url : null;
  return (
    <div className="ad-profile">
      <div className="ad-cover" style={{background:`radial-gradient(ellipse at 80% 0%, ${teamColor}28, transparent 70%)`}}>
        {logo && <img className="ad-logo" src={logo} alt=""/>}
        <div className="ad-top"><span className="ad-cut"/>Driver profile</div>
        <div className="ad-id">
          <div className="ad-avatar" style={{borderColor:teamColor,boxShadow:`0 0 22px ${teamColor}38`}}>{driver.avatar_url ? <img src={driver.avatar_url} alt=""/> : name[0]}</div>
          <div><h2>{name}</h2>{team && <p><i style={{background:teamColor}}/>{team.name}</p>}{driver.iracing_id && <p>#{driver.iracing_id}</p>}</div>
          <strong>{isLoading ? "—" : totalPts}<small>PTS</small></strong>
        </div>
        <div className="ad-metal" style={{borderColor:metal.border,backgroundColor:metal.bg}}>
          <b style={{color:metal.color}}>3SR · {sr?.is_ranked && sr.rank_label ? sr.rank_label : "Unranked"}</b>
          {sr?.is_ranked && <span>{sr.current_score == null ? "—" : Math.round(sr.current_score)} pts · {sr.ranked_races ?? "—"} races</span>}
        </div>
      </div>
      <div className="ad-body">
        <h3><span className="ad-cut"/>{en ? "Career" : "Carrière"}</h3>
        <div className="ad-nums">
          <div><b>{raceResults.length}</b>Races</div><div><b style={{color:"#ffd36b"}}>{wins}</b>Wins</div><div><b>{podiums}</b>Podiums</div>
          <div><b>{bestFinish ? `P${bestFinish}` : "—"}</b>{en ? "Best" : "Beste"}</div><div><b style={{color:"#cf9aff"}}>{fastestLaps}</b>{en ? "Fastest laps" : "Snelste ronden"}</div><div><b>{avgInc}</b>Inc/race</div>
        </div>
        <DriverPerformance key={driver.user_id} driver={driver} winRate={winRate} />
        <h3><span className="ad-cut"/>{en ? "Race history" : "Racehistorie"}</h3>
        {raceResults.length ? <div className="ad-history">
          <div className="ad-head"><span>Pos</span><span>Race</span><span>Pts</span><span>FL</span><span>Inc</span></div>
          {raceResults.map((r,i) => <div className="ad-result" key={r.id || i}>
            <b style={{color:PODIUM_COLOR[(r.position ?? 0)-1] ?? "#b8c5d5"}}>{r.position ? `P${r.position}` : "—"}</b>
            <div><strong>{r.races?.name || "—"}</strong><p>{r.races?.track}</p></div>
            <strong>{r.points ?? "—"}<small> PTS</small></strong>
            <span>{r.fastest_lap ? <><Zap size={13}/><small>{en ? "Fastest lap" : "Snelste ronde"}</small></> : "—"}</span>
            <span>{r.incidents ?? 0}<small> INC</small></span>
          </div>)}
        </div> : <p>{isLoading ? "…" : "Nog geen race resultaten"}</p>}
      </div>
    </div>
  );
};
export default DriverModal;