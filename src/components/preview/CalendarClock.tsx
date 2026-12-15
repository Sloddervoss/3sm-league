import { Timer } from "lucide-react";
import { useLanguage } from "@/i18n/useLanguage";

export function CalendarClock({ countdown }: { countdown: string }) {
  const en = useLanguage().language === "en";
  const units: Record<string, string> = en ? { d: "Days", h: "Hours", m: "Min", s: "Sec" } : { d: "Dagen", h: "Uren", m: "Min", s: "Sec" };
  return <div className="ac-clock"><p className="ac-row"><Timer size={14}/>{en ? "Starts in" : "Tot de start"}</p>
          <div>{countdown.split(" ").map(part => <span key={part.slice(-1)}><b>{part.slice(0,-1).padStart(2,"0")}</b>{units[part.slice(-1)]}</span>)}</div>
        </div>;
}
