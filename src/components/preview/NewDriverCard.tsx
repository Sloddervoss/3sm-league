import { motion } from "framer-motion";
import "./apex-drivers.css";
import { Shield, Zap, ChevronRight } from "lucide-react";
import { driverPath } from "@/lib/entityLinks";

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

interface DriverStats {
  races: number;
  wins: number;
  podiums: number;
  points: number;
  incidents: number;
}

interface Team {
  id: string;
  name: string;
  color: string | null;
}

interface Props {
  driver: Driver;
  stats?: DriverStats;
  team?: Team;
  rank: number;
  onSelect?: () => void;
}

const safetyGrade = (sr: string) => sr?.split(" ")[0] || "?";
const safetyColor: Record<string, string> = {
  A: "#22c55e", B: "#eab308", C: "#f97316", D: "#ef4444",
};

const iRatingTier = (ir?: number) => {
  if (!ir)        return { label: "—",            pct: 0,   color: "#374151" };
  if (ir >= 6000) return { label: "World Class",  pct: 100, color: "#a855f7" };
  if (ir >= 4000) return { label: "Expert",       pct: 75,  color: "#3b82f6" };
  if (ir >= 2500) return { label: "Advanced",     pct: 55,  color: "#22c55e" };
  if (ir >= 1500) return { label: "Intermediate", pct: 38,  color: "#eab308" };
  return                 { label: "Rookie",       pct: 20,  color: "#f97316" };
};

const rankStyle = (rank: number) => {
  if (rank === 1) return { color: "#facc15", glow: "rgba(250,204,21,0.2)",  label: "P1" };
  if (rank === 2) return { color: "#94a3b8", glow: "rgba(148,163,184,0.15)", label: "P2" };
  if (rank === 3) return { color: "#d97706", glow: "rgba(217,119,6,0.15)",  label: "P3" };
  return               { color: "#b3c1d2",  glow: "transparent",            label: `P${rank}` };
};

const NewDriverCard = ({ driver, stats, team, rank, onSelect }: Props) => {
  const name = driver.display_name || driver.iracing_name || "Unknown";
  const safetyLetter = safetyGrade(driver.safety_rating || "");
  const safColor = safetyColor[safetyLetter] || "#6b7280";
  const rs = rankStyle(rank);
  const ir = iRatingTier(driver.irating);
  const teamColor = team?.color || "#f97316";
  const winRate = stats?.races ? Math.round((stats.wins / stats.races) * 100) : 0;
  const avgInc = stats?.races ? (stats.incidents / stats.races).toFixed(1) : "—";

  return (
    <motion.div
      initial={{ opacity: 0, y: 28 }}
      whileInView={{ opacity: 1, y: 0 }}
      viewport={{ once: true }}
      transition={{ duration: 0.35 }}
      whileHover={{ y: -4, boxShadow: `0 12px 40px ${teamColor}25` }}
      className="ad-card relative rounded-2xl overflow-hidden"
      style={{
        background: `radial-gradient(ellipse at 92% 0%, ${teamColor}24, transparent 64%),linear-gradient(145deg,#191f29,#0e121a)`,
        border: "1px solid rgba(255,255,255,0.07)",
      }}
    >
      {onSelect && (
        <a
          href={driverPath(driver)}
          onClick={(event) => {
            // Een gewone klik opent nog steeds de popup. Alleen ctrl-, cmd- of
            // shift-klik en middelklik volgen de link, zodat het profiel in een
            // nieuw tabblad te openen is zonder de popup te verliezen.
            if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
            event.preventDefault();
            onSelect();
          }}
          className="absolute inset-0 z-10 w-full text-left"
          aria-label={`Open profiel van ${name}`}
        />
      )}
      <div className="ad-water" aria-hidden="true" style={{color:teamColor}}>P{rank}</div>
      <div className="ad-top"><span className="ad-cut"/><b style={{color:rs.color,textShadow:`0 0 15px ${rs.glow}`}}>P{rank}</b><ChevronRight size={15}/></div>
      <div className="ad-id">
        <div className="ad-avatar" style={{borderColor:teamColor,boxShadow:`0 0 20px ${teamColor}30`}}>{driver.avatar_url ? <img loading={rank > 6 ? "lazy" : "eager"} decoding="async" src={driver.avatar_url} alt=""/> : name[0]}</div>
        <div><h3>{name}</h3>{team && <p><i style={{background:teamColor}}/>{team.name}</p>}</div>
        <strong>{stats?.points ?? "—"}<small>PTS</small></strong>
      </div>
      <div className="ad-nums">
        <div><b style={{color:stats?.wins ? "#ffd36b" : undefined}}>{stats?.wins ?? 0}</b>Wins</div>
        <div><b>{stats?.podiums ?? 0}</b>Podiums</div>
        <div><b>{stats?.races ?? 0}</b>Races</div>
      </div>
      {!!driver.irating && <div className="ad-rating">
        <div className="ad-row">iRating <em style={{color:ir.color}}>{ir.label}</em><b>{driver.irating.toLocaleString()}</b></div>
        <div className="ad-bar"><i style={{width:`${Math.min(100,driver.irating / 80)}%`,color:ir.color}}/></div>
      </div>}
      <div className="ad-bottom">
        {driver.safety_rating && <span style={{color:safColor}}><Shield size={14}/>{driver.safety_rating}</span>}
        <span>{avgInc} inc/race</span><span><Zap size={13}/>{winRate}% win</span>
      </div>
    </motion.div>
  );
};
export default NewDriverCard;