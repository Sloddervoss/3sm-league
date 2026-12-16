# Intelligence — lokale kandidaat, niet actief

## Vrijgavevoorwaarden

- Geen activering zonder GO per productieonderdeel. Pin broncommit en SHA-256 van migraties, rollback, ingebouwde Edge-imports en distributiebestanden. Controleer actuele functieversies, rechten en herstelkopie vooraf. Stop bij afwijking.
- Volg `personal-pit-loss-v2.md`. Volgorde: `20261216143500` (eerst de privacygrens), `20261216143700` (eigenaarschap), `20261216150000` (beheer). Nieuwe producent nooit vóór de privacygrens. Controleer auth als eigenaar, andere rijder, beheerder en anoniem. Geen historische aanvulling.
- Lever ingest inclusief `tyreLayouts.generated.ts`. Vervang werkercode en `source.sql` als één versie. De persoonlijke bron- en voorspellingstermijn geldt met een maximum van 30 dagen. De lokale SQLite-opruiming gebeurt bij een volledige werkerrun; controleer ook zonder actieve telemetrie of retentieonderhoud plaatsvindt. Houd de ledger privé.
- Alleen-lezen proef: `node scripts/tyre-intelligence/reporter.mjs --dry-run <privé-ledgermap>`. Geen publicatie of mutatie. Controleer lege, verse en verlopen resultaten. Houd stdout buiten publieke logs. `source.sql` zelf bevat een privéstroom; nooit archiveren. `audit.sh` genereert alleen de geaggregeerde SQL voor controle van uitval vóór de replay.
- Publiceren vereist een aparte bewuste keuze voor `--publish` met dezelfde map. Start pas na verificatie van de privé-writer. Plan bijvoorbeeld iedere vijf minuten onder exclusief slot; geen nieuwe timer standaard actief. Bij intrekking moet een vertraagd rapport geweigerd worden. De generatie komt uit hetzelfde SQL-statement als de toestemming. Na 15 minuten zijn bandentotalen niet actueel; pitbezoeken zijn een aparte racebron. Controleer uitlezing via `admin_intelligence_v1` en het super-adminscherm NL/EN.
- Breng de connector pas na Windows-doelbuild, ondertekening en beperkte praktijkcontrole uit. Controleer tijdens een normale race de pitpunten, bruto tijd, stilstand, gepaarde referenties en herlevering. Geen extra pitstop voorschrijven. Nettoresul­taat pas bij voldoende persoonlijke waarnemingen. Beoordeel banden alleen met vooraf opgeslagen voorspellingen en bijbehorende latere metingen. Een afwijzing per wiel is geen afzonderlijke stop. Zonder scores geen uitspraak over nauwkeurigheid.

## Terugval

Stop publicatie, nieuwe producent en resterende uploads. Zet eerdere web-, ingest- en werkerversies gecontroleerd terug; herstel geen verlopen of ingetrokken gegevens. Draai gekoppelde SQL-rollbacks alleen na impactcontrole in omgekeerde volgorde. De laatste herstelstap verwijdert v2-historie en kan oude ruimere deelregels herstellen. Niet gebruiken om delen uit te schakelen. Controleer daarna toegang, telemetrie, bestaande strategie en werkertimers opnieuw.
