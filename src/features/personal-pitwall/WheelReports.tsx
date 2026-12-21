import { useContext, useLayoutEffect, useMemo, useRef, useState } from "react";
import { LanguageContext } from "@/i18n/languageContextCore";
import { all, choices, readStops, reportStop, same, verifiedIndex, type Visit, type Wheels } from "./wheelReportsRpc";

const labels = {
  nl: {
    title: "Banden na de rit · optioneel", note: "Je eigen opgave, geen sensormeting. Bij twijfel kies je Onbekend.",
    visit: "Pitstop", choose: "Kies een stop", exit: "Uitrit", lap: "ronde",
    ambiguous: "Stops met dezelfde omschrijving kun je niet kiezen.",
    corners: ["Linksvoor", "Rechtsvoor", "Linksachter", "Rechtsachter"],
    unknown: "Onbekend", new: "Nieuw", used: "Gebruikt gemonteerd", retained: "Behouden",
    fresh: "Vier nieuw", keep: "Vier behouden", save: "Opslaan", clear: "Wissen",
    saved: "Opgeslagen", cleared: "Gewist", loading: "Stops laden…", saving: "Opgave controleren…",
    empty: "Geen beschikbare pitstops in de afgelopen 24 uur.",
    error: "Opgave niet te controleren. Open dit paneel opnieuw om de actuele stand te zien.",
  },
  en: {
    title: "Tyres after driving · optional", note: "Your own report, not a sensor reading. Leave uncertain tyres as unknown.",
    visit: "Pit stop", choose: "Choose a stop", exit: "Pit exit", lap: "lap",
    ambiguous: "Stops with identical labels cannot be selected.",
    corners: ["Front left", "Front right", "Rear left", "Rear right"],
    unknown: "Unknown", new: "New", used: "Fitted used", retained: "Kept on",
    fresh: "Four new", keep: "Kept all four", save: "Save", clear: "Clear",
    saved: "Saved", cleared: "Cleared", loading: "Loading stops…", saving: "Checking report…",
    empty: "No pit stops available in the last 24 hours.",
    error: "Could not verify the report. Reopen this panel to check the latest details.",
  },
};

const control = "rounded-md border border-white/20 bg-gray-900 px-2 py-2 text-white disabled:opacity-50";
type Phase = "closed" | "loading" | "ready" | "saving" | "saved" | "cleared" | "error";

function stopOptions(stops: Visit[], en: boolean) {
  const text = en ? labels.en : labels.nl;
  const names = stops.map(stop => {
    const time = new Date(stop.exitAt).toLocaleString(en ? "en-GB" : "nl-NL", {
      timeZone: "UTC", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", second: "2-digit",
    });
    return `${text.exit} ${time} UTC${stop.lap === null ? "" : ` · ${text.lap} ${stop.lap}`}`;
  });
  return names.map(name => ({ name, ambiguous: names.indexOf(name) !== names.lastIndexOf(name) }));
}

export function WheelReports({ deviceId }: { deviceId: string }) {
  const en = useContext(LanguageContext)?.language === "en";
  const text = en ? labels.en : labels.nl;
  const [phase, setPhase] = useState<Phase>("closed");
  const [stops, setStops] = useState<Visit[]>([]);
  const [index, setIndex] = useState(-1);
  const [draft, setDraft] = useState<Wheels>(all("unknown"));
  const request = useRef(0);
  useLayoutEffect(() => () => { request.current++; }, []);
  const options = useMemo(() => stopOptions(stops, en), [stops, en]);
  const selected = options[index]?.ambiguous ? undefined : stops[index];
  const original = selected?.wheels ?? all("unknown");
  const busy = phase === "saving";
  const open = phase !== "closed";

  function reset(next: Phase) {
    setStops([]);
    setIndex(-1);
    setDraft(all("unknown"));
    setPhase(next);
  }

  async function toggle() {
    const token = ++request.current;
    if (open) return reset("closed");
    setPhase("loading");
    try {
      const rows = await readStops(deviceId);
      if (token !== request.current) return;
      setStops(rows);
      setPhase("ready");
    } catch {
      if (token === request.current) reset("error");
    }
  }

  async function save(clear: boolean) {
    const values = clear ? all("unknown") : draft;
    if (!selected || busy || same(values, original) || (!clear && same(values, all("unknown")))) return;
    const token = ++request.current;
    setPhase("saving");
    try {
      const version = await reportStop(deviceId, selected, values);
      if (token !== request.current) return;
      const rows = await readStops(deviceId);
      if (token !== request.current) return;
      const next = verifiedIndex(rows, selected, values, version);
      if (stopOptions(rows, en)[next].ambiguous) throw Error();
      setStops(rows);
      setIndex(next);
      setDraft(rows[next].wheels ?? all("unknown"));
      setPhase(clear ? "cleared" : "saved");
    } catch {
      if (token === request.current) reset("error");
    }
  }

  function edit(values: Wheels) {
    setDraft(values);
    setPhase("ready");
  }

  return (
    <section className="my-2 min-w-0 max-w-lg text-sm text-gray-200">
      <button type="button" className="py-2 font-semibold" aria-expanded={open} onClick={toggle}>
        <span aria-hidden>{open ? "−" : "+"}</span> {text.title}
      </button>
      {phase === "error" && <p role="alert">{text.error}</p>}
      {phase === "loading" && <p role="status">{text.loading}</p>}
      {phase === "ready" && !stops.length && <p role="status">{text.empty}</p>}
      {stops.length > 0 && (
        <fieldset className="min-w-0 space-y-3 rounded-xl border border-white/10 p-3" disabled={busy}>
          <p>{text.note}</p>
          <label className="grid min-w-0 gap-1">{text.visit}
            <select className={`${control} w-full min-w-0`} value={index} onChange={event => {
              const choice = Number(event.target.value);
              const next = options[choice]?.ambiguous ? -1 : choice;
              setIndex(next);
              edit(stops[next]?.wheels ?? all("unknown"));
            }}>
              <option value={-1}>{text.choose}</option>
              {options.map(({ name, ambiguous }, i) => (
                <option key={i} value={i} disabled={ambiguous}>{name}</option>
              ))}
            </select>
          </label>
          {options.some(option => option.ambiguous) && <p role="alert">{text.ambiguous}</p>}
          {selected && <>
            <div className="flex flex-wrap gap-2">
              <button type="button" className={control} onClick={() => edit(all("new"))}>{text.fresh}</button>
              <button type="button" className={control} onClick={() => edit(all("retained"))}>{text.keep}</button>
            </div>
            <div className="grid gap-2 sm:grid-cols-2">
              {text.corners.map((corner, i) => (
                <label key={i} className="grid min-w-0 gap-1">{corner}
                  <select className={`${control} w-full min-w-0`} value={draft[i]} onChange={event => {
                    const next: Wheels = [...draft];
                    next[i] = choices[event.target.selectedIndex];
                    edit(next);
                  }}>
                    {choices.map(value => <option key={value} value={value}>{text[value]}</option>)}
                  </select>
                </label>
              ))}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button type="button" className="rounded-md bg-orange-500 px-3 py-2 font-semibold text-black disabled:opacity-50"
                disabled={same(draft, original) || same(draft, all("unknown"))} onClick={() => save(false)}>{text.save}</button>
              <button type="button" className={control} disabled={same(original, all("unknown"))} onClick={() => save(true)}>{text.clear}</button>
              {(busy || phase === "saved" || phase === "cleared") && <span role="status">{busy ? text.saving : phase === "saved" ? text.saved : text.cleared}</span>}
            </div>
          </>}
        </fieldset>
      )}
    </section>
  );
}
