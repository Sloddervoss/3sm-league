import { useContext, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { LanguageContext } from "@/i18n/languageContextCore";
import { savePolicy, validPolicy, type DeviceUpdate, type Policy } from "./updatePolicy";

export function UpdateNotice({ update, compact = false, personal = false }: {
  update?: DeviceUpdate; compact?: boolean; personal?: boolean;
}) {
  const en = useContext(LanguageContext)?.language === "en";
  const state = update?.state ?? "unknown";
  const label = {
    required: en ? "Update required · telemetry blocked" : "Update verplicht · telemetrie geblokkeerd",
    available: en ? "Update available" : "Update beschikbaar",
    current: en ? "Meets version policy" : "Voldoet aan versiebeleid",
    disabled: en ? "No version policy" : "Geen versiebeleid",
    unknown: en ? "Version status unknown" : "Versiestatus onbekend",
  }[state];
  return <span role="status" className={`block text-xs leading-5 ${state === "required" ? "text-red-300" : state === "available" ? "text-amber-300" : "text-gray-400"}`}>
    <strong>{label}</strong>
    {!compact && update && <span className="block">
      {en ? "Installed" : "Geïnstalleerd"}: {update.installed ?? "—"} · Minimum: {update.minimum ?? "—"} · {en ? "Recommended" : "Aanbevolen"}: {update.recommended ?? "—"}
    </span>}
    {personal && (state === "required" || state === "available") && <span className="block">
      {en ? "Check for updates in the 3SM plugin and restart SimHub after installation." : "Controleer op updates in de 3SM-plugin en herstart SimHub na installatie."}
    </span>}
  </span>;
}

export function PolicyForm({ policy }: { policy?: Policy }) {
  const en = useContext(LanguageContext)?.language === "en";
  const client = useQueryClient();
  const [draft, setDraft] = useState<Policy>();
  const save = useMutation({
    mutationFn: savePolicy,
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ["simhub", "updates"] });
      setDraft(undefined);
    },
  });
  const values = draft ?? policy;
  const valid = validPolicy(values);
  return <form className="space-y-3 rounded-2xl bg-white/[0.025] p-4 text-sm ring-1 ring-white/10" onSubmit={event => {
    event.preventDefault();
    if (policy && draft && valid && !save.isPending) save.mutate(draft);
  }}>
    <h3 className="font-bold text-white">{en ? "Connector version policy" : "Versiebeleid connector"}</h3>
    <p className="text-xs text-gray-400">{en
      ? "Versions below the minimum cannot send telemetry. The recommendation only shows a notice. Leave a field empty to disable it. This does not publish an update."
      : "Onder de minimumversie wordt telemetrie geblokkeerd. De aanbeveling toont alleen een melding. Laat een veld leeg om het uit te schakelen. Dit publiceert geen update."}</p>
    {!policy && <p role="status">{en ? "Version policy unavailable" : "Versiebeleid niet beschikbaar"}</p>}
    {values && <fieldset disabled={!policy || save.isPending} className="flex min-w-0 flex-wrap items-end gap-3">
      {(["minimum", "recommended"] as const).map(field => <label key={field} className="min-w-0 text-xs text-gray-300">
        {field === "minimum" ? (en ? "Minimum version" : "Minimumversie") : (en ? "Recommended version" : "Aanbevolen versie")}
        <input className="mt-1 block w-full rounded-lg bg-black/30 px-3 py-2 font-mono ring-1 ring-white/20" value={values[field] ?? ""}
          onChange={event => { save.reset(); setDraft({ ...values, [field]: event.target.value || null }); }} />
      </label>)}
      <button className="rounded-lg bg-orange-400 px-4 py-2 font-bold text-black disabled:opacity-50" disabled={!draft || !valid || save.isPending}>
        {en ? "Save version policy" : "Versiebeleid opslaan"}
      </button>
    </fieldset>}
    {values && !valid && <p role="alert">{en ? "Use four numeric parts. The recommendation cannot be lower than the minimum." : "Gebruik vier getaldelen. De aanbeveling mag niet lager zijn dan het minimum."}</p>}
    {save.isError && <p role="alert">{en ? "Save not confirmed. Check your permissions and versions." : "Opslaan niet bevestigd. Controleer je rechten en versies."}</p>}
    {save.isSuccess && policy && policy.minimum === save.data.minimum && policy.recommended === save.data.recommended &&
      <p role="status">{en ? "Version policy saved" : "Versiebeleid opgeslagen"}</p>}
  </form>;
}
