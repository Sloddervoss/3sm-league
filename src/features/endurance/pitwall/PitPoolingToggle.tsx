import { useContext } from "react";
import { LanguageContext } from "@/i18n/languageContextCore";
import { usePoolingPreference } from "./usePoolingPreference";

export const PitPoolingToggle = ({ viewer }: { viewer: string }) => {
  const en = useContext(LanguageContext)?.language === "en";
  const { enabled, pending, failed, toggle } = usePoolingPreference(viewer);
  const label = en ? "Share my pit stops" : "Mijn pitstops delen";
  const state = enabled == null ? "…" : enabled ? (en ? "on" : "aan") : (en ? "off" : "uit");
  return (
    <button
      type="button"
      data-no-translate
      onClick={toggle}
      disabled={pending}
      aria-pressed={enabled}
      title={en ? "Contribute anonymously to the circuit average" : "Anoniem bijdragen aan het circuitgemiddelde"}
      className="min-h-7 w-44 max-w-full rounded-md text-[11px] font-bold text-slate-300 ring-1 ring-white/10 hover:text-white disabled:opacity-60"
    >
      {label} · {failed ? (en ? "retry" : "opnieuw") : state}
    </button>
  );
};
