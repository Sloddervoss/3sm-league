import { CalendarClock } from "./CalendarClock";
import { CalendarFlag } from "./CalendarFlag";
import { useLanguage } from "@/i18n/useLanguage";
import { motion } from "framer-motion";
import { MapPin, Clock, CloudSun, Gauge, Users, CheckCircle2, ChevronRight } from "lucide-react";
import { getTrackInfo } from "@/lib/trackData";
import { getTrackPhoto } from "@/lib/trackPhotos";
import { TrackMap } from "@/components/track-map/TrackMap";

interface Race {
  id: string;
  name: string;
  track: string;
  iracing_track_id?: number | null;
  race_date: string;
  status: string;
  weather?: string;
  setup?: string;
  practice_duration?: string;
  qualifying_duration?: string;
  race_duration?: string;
  leagues?: { name: string; car_class?: string; season?: string };
}

interface Props {
  race: Race;
  countdown: string | null;
  registrantCount?: number;
  isRegistered?: boolean;
  isRegisteredViaSeason?: boolean;
  onSelect?: () => void;
}

const sessions = (race: Race) => [
  race.practice_duration   && { label: "Practice",   dur: race.practice_duration,   color: "#3b82f6", bg: "rgba(59,130,246,0.15)" },
  race.qualifying_duration && { label: "Qualifying",  dur: race.qualifying_duration,  color: "#eab308", bg: "rgba(234,179,8,0.15)" },
  race.race_duration       && { label: "Race",        dur: race.race_duration,        color: "#f97316", bg: "rgba(249,115,22,0.15)" },
].filter(Boolean) as { label: string; dur: string; color: string; bg: string }[];



const NewHeroRace = ({ race, countdown, registrantCount = 0, isRegistered, isRegisteredViaSeason, onSelect }: Props) => {
  const trackInfo = getTrackInfo(race.track);
  const trackPhoto = getTrackPhoto(race.track);
  const isCircuitLogo = trackPhoto === "/tracks/photos/nurburgring-nordschleife.webp";
  const isLive = countdown === null && race.status !== "completed";
  const en = useLanguage().language === "en";
  const [circuit, ...layout] = race.track.split(" - ");
  const raceDate = new Date(race.race_date);
  const dateStr = raceDate.toLocaleDateString(en ? "en-GB" : "nl-NL", { weekday: "long", day: "numeric", month: "long", timeZone: "Europe/Amsterdam" });
  const timeStr = raceDate.toLocaleTimeString("nl-NL", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Amsterdam" });
  const ses = sessions(race);

  return (
    <motion.div
      initial={{ opacity: 0, y: 32 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.5 }}
      className="ac-hero" data-live={isLive}
    >
      <img className={isCircuitLogo ? "ac-mark" : "ac-scene"} src={trackPhoto} alt="" />
      <div className="ac-track"><TrackMap track={race.track} trackId={race.iracing_track_id} className="w-full h-full object-contain" fallbackStyle={{ filter: "invert(1)" }} /></div>
      <div className="ac-intro">
        <div className="ac-row ac-eyebrow"><i />{isLive ? "LIVE" : en ? "Next race" : "Volgende race"}<b>{race.name}</b></div>
        <p className="ac-league">{race.leagues?.name || (en ? "Standalone race" : "Losse race")} {race.leagues?.season && ` · ${race.leagues.season}`}</p>
        <h2>{circuit}</h2>
        <p className="ac-row ac-location"><MapPin size={15}/>{layout.join(" - ")} {trackInfo && <span><CalendarFlag flag={trackInfo.flag} /> {trackInfo.country}</span>}</p>
        <div className="ac-row ac-start"><Clock size={16}/>{dateStr}<strong>{timeStr}</strong></div>
      </div>
      <div className="ac-data">
        {countdown && <CalendarClock countdown={countdown} />}
        <div className="ac-row ac-conditions">
          {race.weather && <span><CloudSun size={15}/>{race.weather}</span>}
          {race.setup && <span><Gauge size={15}/>{race.setup}</span>}
          {registrantCount > 0 && <span><Users size={15}/>{registrantCount} {en ? "registered" : "ingeschreven"}</span>}
        </div>
      </div>
      <div className="ac-line">{ses.map(s => <div key={s.label} style={{borderColor:s.color}}><span>{s.label}</span><b>{s.dur}</b></div>)}</div>
      <div className="ac-action">
        {(isRegistered || isRegisteredViaSeason) && <span className="ac-row ac-registered"><CheckCircle2 size={16}/>{isRegisteredViaSeason ? (en ? "Season entry" : "Ingeschreven via seizoen") : (en ? "Registered" : "Ingeschreven")}</span>}
        {onSelect && <button type="button" onClick={onSelect}>{isLive || isRegistered || isRegisteredViaSeason ? (en ? "Race details" : "Racedetails") : (en ? "Details & register" : "Details & inschrijven")}<ChevronRight size={17}/></button>}
      </div>
    </motion.div>
  );
};
export default NewHeroRace;