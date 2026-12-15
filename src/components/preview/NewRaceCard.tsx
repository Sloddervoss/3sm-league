import { CalendarFlag } from "./CalendarFlag";
import { useLanguage } from "@/i18n/useLanguage";
import { motion } from "framer-motion";
import { ChevronRight, Clock, Timer, CloudSun, Gauge, CheckCircle2 } from "lucide-react";
import { getTrackInfo } from "@/lib/trackData";
import { getTrackPhoto } from "@/lib/trackPhotos";

interface Race {
  id: string;
  name: string;
  track: string;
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
  index?: number;
  countdown?: string | null;
  isRegistered?: boolean;
  featured?: boolean;
  live?: boolean;
  onSelect?: () => void;
}

const STATUS = {
  upcoming: { label: "Aankomend", en: "Upcoming" },
  live: { label: "Live", en: "Live" },
  completed: { label: "Afgelopen", en: "Completed" },
  cancelled: { label: "Geannuleerd", en: "Cancelled" },
};

const NewRaceCard = ({ race, index = 0, countdown, isRegistered, featured, live, onSelect }: Props) => {
  const trackInfo = getTrackInfo(race.track);
  const trackPhoto = getTrackPhoto(race.track);
  const en = useLanguage().language === "en";
  const effectiveStatus = live ? "live" : race.status;
  const st = STATUS[effectiveStatus as keyof typeof STATUS] || STATUS.upcoming;
  const raceDate = new Date(race.race_date);
  const date = (options: Intl.DateTimeFormatOptions) => raceDate.toLocaleDateString(en ? "en-GB" : "nl-NL", {...options, timeZone: "Europe/Amsterdam"});
  const timeStr = raceDate.toLocaleTimeString("nl-NL", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Amsterdam" });

  const sessions = [
    race.practice_duration   && { key: "P", label: "P",  dur: race.practice_duration },
    race.qualifying_duration && { key: "Q", label: "Q",  dur: race.qualifying_duration },
    race.race_duration       && { key: "R", label: "R",  dur: race.race_duration },
  ].filter(Boolean) as { key: string; label: string; dur: string }[];

  return (
    <motion.div
      initial={{ opacity: 0, y: 16 }}
      whileInView={{ opacity: 1, y: 0 }}
      viewport={{ once: true }}
      transition={{ delay: Math.min(index, 6) * 0.06 }}
      className="ac-ticket" data-status={effectiveStatus} data-featured={!!featured} data-solo={!race.leagues}
    >
      <img loading="lazy" decoding="async" src={trackPhoto} alt="" className={trackPhoto.endsWith("nurburgring-nordschleife.webp") ? "ac-brand" : ""}/>
      <div className="ac-date"><b>{date({day:"2-digit"})}</b>{date({month:"short"})}<small>{date({weekday:"short"})}</small></div>
      <div className="ac-copy">
        <div className="ac-row ac-tag"><strong>{featured && !live ? (en ? "Next race" : "Volgende race") : en ? st.en : st.label}</strong>{race.name} {race.leagues?.car_class}
          {isRegistered && <span className="ac-row ac-registered"><CheckCircle2 size={13}/>{en ? "Registered" : "Ingeschreven"}</span>}
        </div>
        <h3>{race.track}</h3>
        <p>{trackInfo && <span><CalendarFlag flag={trackInfo.flag} /> {trackInfo.country} · </span>}{race.leagues?.name || (en ? "Standalone race" : "Losse race")}{race.leagues?.season && ` · ${race.leagues.season}`}</p>
      </div>
      <div className="ac-spec">
        <div className="ac-row"><span><Clock size={13}/>{timeStr}</span>{race.weather && <span><CloudSun size={13}/>{race.weather}</span>}{race.setup && <span><Gauge size={13}/>{race.setup}</span>}</div>
        <div className="ac-row ac-short">{sessions.map(s=><span key={s.key}><b>{s.label}</b>{s.dur}</span>)}</div>
      </div>
      <div className="ac-end">{countdown && <span><Timer size={13}/>{countdown}</span>}<ChevronRight size={18}/></div>
      {onSelect && <button type="button" onClick={onSelect} aria-label={`Open ${race.name} · ${race.track}`} />}
    </motion.div>
  );
};
export default NewRaceCard;