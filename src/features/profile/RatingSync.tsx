import { useEffect, useState } from "react";
import { Switch } from "@/components/ui/switch";
import { supabase } from "@/integrations/supabase/client";

type Props = { savedId: string | null; draftId: string; savingProfile: boolean };

// ProfilePage remounts this control when the account or saved link changes.
export function RatingSync({ savedId, draftId, savingProfile }: Props) {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    async function load() {
      try {
        const { data, error } = await supabase.rpc("get_my_rating_sync");
        if (error || typeof data !== "boolean") throw new Error();
        if (active) setEnabled(data);
      } catch {
        if (active) setFailed(true);
      }
    }
    void load();
    return () => { active = false; };
  }, [attempt]);

  const validLink = savedId && /^[1-9]\d*$/.test(savedId) && Number(savedId) <= 2147483647 && draftId.trim() === savedId;
  const disabled = saving || savingProfile || (!enabled && !validLink);

  async function save(next: boolean) {
    if (disabled || enabled === null || next === enabled) return;
    setSaving(true);
    try {
      const { data, error } = await supabase.rpc("set_my_rating_sync", { p_enabled: next });
      if (error || data !== next) throw new Error();
      setEnabled(data);
    } catch {
      setEnabled(null);
      setFailed(true);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="mt-4 space-y-2 border-t border-border pt-4 text-xs text-muted-foreground">
      <div className="flex items-center justify-between gap-3">
        <label htmlFor="rating-sync" className="text-sm font-medium text-foreground">Mijn iRating via SimHub bijwerken</label>
        {enabled !== null && (
          <Switch id="rating-sync" type="button" aria-describedby="rating-sync-info" checked={enabled} disabled={disabled} onCheckedChange={save} />
        )}
      </div>
      <p id="rating-sync-info">Als je zelf rijdt, werkt je gekoppelde SimHub alleen jouw iRating, licentieklasse en Safety Rating voor Sports Car bij op je profiel. Dit is een momentopname tijdens de sessie, geen einduitslag.</p>
      <p>Je keuze geldt direct. Bij een ander Customer ID moet je opnieuw toestemming geven.</p>
      {failed ? (
        <div role="alert" className="text-orange-300">
          <p>Instelling onbekend. Controleer of je Customer ID uniek is en probeer opnieuw.</p>
          <button type="button" className="mt-1 underline" onClick={() => {
            setFailed(false);
            setAttempt(value => value + 1);
          }}>Probeer opnieuw</button>
        </div>
      ) : enabled === null || saving ? (
        <p role="status">{saving ? "Synchronisatie opslaan..." : "Laden..."}</p>
      ) : !enabled && !validLink && <p className="text-orange-300">Sla eerst je eigen geldige iRacing Customer ID op.</p>}
    </div>
  );
}
