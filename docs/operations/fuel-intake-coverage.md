# Brandstof na ontvangst — private operatorcontrole

Alleen voor een al bevoegde databasebeheerder, na afzonderlijke toestemming voor de omgeving.
Geen app-, service- of workeraccount. Open een **nieuwe** sessie als `supabase_admin` of
`postgres` met de normale tijdzone van ingest en worker (de bestaande rijhash bevat tijdstempels).
Gebruik de goedgekeurde lokale verbindingsconfiguratie, geen URL of sleutel op de opdrachtregel.

```sh
psql -X -qAt -v ON_ERROR_STOP=1 -f scripts/fuel-intake/coverage.sql
```

Eén alleen-lezen momentopname, geen argumenten, geen lease, onderhoud of opslag. De private
keten tot en met `20261221121857_line_fuel_channel.sql` moet al aanwezig zijn. Fout, timeout
of geen antwoord is **geen** lege meting. Geen rechten verruimen. Niet in dashboards, logs,
periodieke exports of verschilmetingen opnemen. Geen filter op persoon, installatie, baan of tijd.

## Lezen

`cells` bevat per combinatie `[route, uitkomst, schaduwstatus, aantal rondes]`. Iedere ronde
komt hoogstens eenmaal voor. Een cel verschijnt pas bij vijf verschillende toegestane accounts.
Geen randtotalen, IDs, meetwaarden of vrije fouttekst. Dit is een voorzorg voor interne controle,
geen anonimiteitsgarantie. `observed` toont alle cellen; bij `partial` ontbreken kleine cellen,
bij `suppressed` alle. Een ontbrekende cel is dan **onbekend**, niet nul. `disabled` betekent
geen actieve opname/observatie of geen startgrens. `no_data` betekent geen toegestane actuele
bronrevisies, ook mogelijk na intrekking. Het zegt niets over verzonden pakketten.

De teller begint pas bij een gematerialiseerde `lap_summary` in `source_revisions` met
eigenaar bij ontvangst, dezelfde huidige eigenaar, apparaat, beleidsversie, revisie, hash en
ontvangsttijd. Geen ruwe frames, uitstaande batches of verdwenen bronrijen. Expliciete
vervanging, concurrerende revisies en dubbelzinnige sessierondes vallen buiten de noemer.
Capture en persoonlijke fit zijn verplicht; delen is dat niet. De strengere line-grens geldt
ook voor v2: na beleid, koppeling, intrekkingsgrenzen en start opname, binnen de kortste
persoonlijke bron-/voorspeltermijn. Geen gegevens van verlopen of ingetrokken apparaten.

- `line_race`, `line_practice`, `line_offline`: gescheiden op ontvangen sessietype. `usable`
  vereist actuele `line_current` met beide tankankers en een bijpassend verzegeld feit in
  `line_shadow`. Ontbrekende temperatuur of belasting alleen hoeft brandstof niet te blokkeren.
  `not_sealed` is nog geen bewezen workerresultaat; `line_ineligible` betekent buiten de
  huidige projectie, niet noodzakelijk een bekende oorzaak. `fuel_channel_rejected` betekent
  ankers in de invoer maar niet in de projectie, bijvoorbeeld door onvoldoende dekking.
- `v2`: uitsluitend zonder line-blok. `usable` is een vastgelegde Race-kwalificatie in
  `fuel_visibility.qualified_data` met aflevergetuige, niet een nieuwe reconstructie via het
  veranderlijke laatste frame. `not_qualified` is geen bewijs van definitieve afkeur.
  `incomplete` en `no_delivery_witness` zijn concrete hiaten. `other` zonder ondersteunde
  observatie is geen v2 (ook legacy niet). Geen terugval bij een afgekeurde line.
- Eerste toepasselijke reden: bronverschil, veiligheidsveto (pit, tanken, wissel of reset),
  ontbrekend brandstofkanaal, vervolgens routespecifieke controles zoals ontbrekende ankers.
  Ontbreken is nooit nul verbruik. Niet-zichtbare onderbrekingen tussen monsters zijn niet
  achteraf te bewijzen; deze controle meet geen volledigheid vóór ontvangst.
- Alleen Race-line: `inputs_unavailable`, `no_fit` en andere `refused` zijn geen voorspelling.
  `none` is geen aantoonbare beslissing. Een actuele ronde zonder tankankers mag wel een
  temporeferentie zijn voor een latere beslissing. Ze telt zelf niet als brandstoffeit,
  uitgifte-, tussen- of doelronde. Vervalt die referentie, dan vervallen ook de beslissingen
  die ernaar verwijzen, niet de afzonderlijke brandstofmetingen van die rondes.
  Elke revisie in `features.revisions` of `model.revisions` vereist bovendien een actueel
  verzegeld brandstoffeit in dezelfde context, ook als die ronde tegelijk voor tempo meetelt.
  Vervallen tankankers na een migratie, dan wordt de afhankelijke beslissing `none`, ook
  bij een eerder opgeslagen score. Een uitsluitend voor tempo gebruikte ronde mag blijven.
  Alleen bevestigd `issued` met actuele invoer telt:
  `issued_paired` bij passende latere `attempt` op N+2 met tussenronde, `line_timely`,
  geldige bronverwijzingen en overeenkomende voorspelling, referentie en verbruik; anders
  `issued_unpaired`. Geteld op de uitgifteronde. `not_line`: v2-baselines en voorbeelden
  zijn geen line-schaduwscore. Geen foutmaat, trainingsbesluit, raceadvies of kwaliteitsclaim.

## Lokale controle

Vanaf de repository-root, Linux met libseccomp, lokale PostgreSQL-binaries en gecachte Deno:

```sh
PGBIN=$(dirname ~/.pgbin/*/bin/pg_ctl) python3 -Bu scripts/fuel-intake/test.py
```

Een tijdelijke privésocket zonder IPv4/IPv6, bestaande `linechain`-testbasis met synthetische
accounts, echte SQL-inname met dubbele aflevering en `workers/pitwall-learning/main.ts --once`.
De worker bereikt `no_fit`. Alleen voor de lezer worden daarna uitgifte en score synthetisch
op die feiten gezet. Geen bewijs van echte modeluitgifte, praktijkdekking of schaalbaarheid.
