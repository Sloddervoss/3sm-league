# Wekelijkse iRacing Endurance-catalogussync

## Secrets

Configureer uitsluitend server-side:

- `IRACING_EMAIL` en `IRACING_PASSWORD`: dezelfde technische login als Track Intelligence;
- `ENDURANCE_IRACING_SYNC_TOKEN`: willekeurig dedicated token van minimaal 32 tekens;
- `ENDURANCE_IRACING_SEASON_MAP_JSON`: expliciete JSON-array met officiële season-ID's en metadata;
- de gebruikelijke `SUPABASE_URL`, `SUPABASE_ANON_KEY` en `SUPABASE_SERVICE_ROLE_KEY`.

## Mappingtypen

Elke mapping-entry heeft een `kind`: `"special"` (default) of `"series"`.

- **`kind: "special"`** — één officieel los special event (bv. Portimão 1000). Exact
  het bestaande model: 1 event met child-slots.
- **`kind: "series"`** — één gewone endurance-serie (de "niet special events").
  De sync haalt de volledige `season_schedule` op en maakt **voor elke individuele
  race (week + circuit) één apart catalog-event** met eigen child-slots. De source_key
  van zo'n serie-race is `iracing:<jaar>:<serie-slug>:week<N>:<track-slug>`.
  - Naam is altijd `Serie — Circuit` (niet de rauwe iRacing `schedule_name`).
  - `event_end_date` wordt afgeleid uit de sessiestarttijden, zodat het catalogus-
    past-filter verlopen races verbergt (net als bij special events).
  - **Klassen + auto's**: de sync laadt per serie de officiële `car_class_ids` uit
    het season-record en resolved die via `/data/carclass/get` (klassenaam) en
    `/data/car/get` (leesbare autonaam) naar `class_ids` + `cars` op elk event.
    Onbekende class-/auto-IDs worden overgeslagen; nooit gegokt.
  - Serie met `"combined": true` (bv. Nürburgring Endurance Championship, die alle
    races op één circuit rijdt) verschijnt als EÉN serieskaart met alle race-weken
    als child-slots, per datum gesorteerd — geen N identieke kaarten. Binnen een
    week worden **alle** officiële racemomenten (alle `session_times`) als slots
    getoond, niet alleen het eerste.

**Slot-zichtbaarheid (UI):** een eventkaart toont alleen `upcoming` slots (sessiestart
>= vandaag, lokale Amsterdam-datum). Verlopen week-slots (bv. maart-juli in de
gecombineerde Nürburgring-kaart) worden verborgen zolang het event actief is. Het
geselecteerde/geactiveerde slot blijft altijd zichtbaar zodat een kaart waarop teams
zijn geregistreerd nooit leeg raakt. Zie `upcomingCatalogSlots()`.

## Timeslot-semantiek (bewezen 13-08-2026)

Het officiële iRacing-timeslot (`race_time_descriptors[].session_times`) is de
**sessiestart**, niet de groene vlag: practice, kwalificatie en een korte
overgang volgen daarna. Er is **geen vaste voorlooptijd**; de API geeft de
onderdelen per evenement (`practice_length`, `qualify_length`, `warmup_length`).
Geverifieerd tegen de geauthenticeerde iRacing Data API:

- Portimão 1000 (season 6578): practice 30 min, kwalificatie 8 min, ~3 min
  overgang → racestart circa 41 min na sessiestart.
- Nürburgring Endurance: practice 10 min + kwalificatie 30 min.

Events zonder exacte sessietijden van iRacing blijven `date_only`; er wordt
nooit een starttijd gegokt.

Events met een expliciete mapping worden geïmporteerd. Sinds de dagelijkse-refresh-reparatie
worden ook al bestaande actieve catalogusevents opnieuw gecontroleerd. Voor die goedgekeurde
events wordt een nieuw gepubliceerd season alleen gebruikt bij een unieke exacte naam/jaar-match
(een voorgevoegd jaartal en `Presented by`-sponsor mogen verschillen). Ambiguïteit faalt gesloten.
Zonder gepubliceerd season worden alleen de officiële kalendergegevens bijgewerkt; bestaande
API-data, lokale automappings en slots blijven behouden. Onbekende events worden niet toegevoegd.
Een gedeeltelijk mislukte sync retourneert HTTP 502 zodat ook systemd de fout ziet.

Voorbeeldmapping (geen secret):

```json
[{
  "seasonId": 6578,
  "localClassIds": [],
  "seed": {
    "sourceKey": "iracing:2026:portimao-1000",
    "year": 2026,
    "name": "Portimao 1000",
    "circuit": "Algarve International Circuit",
    "dateStart": "2026-08-14",
    "dateEnd": "2026-08-15",
    "teamEvent": true,
    "officialUrl": "https://www.iracing.com/special-events/#portimao-1000",
    "posterUrl": "https://www.iracing.com/wp-content/uploads/2025/12/iRSE-2026-Portimao-1000.png",
    "classIds": ["HPD", "GT1", "GT2"]
  }
}]
```

`localClassIds` is bewust apart van de officiële `classIds` en accepteert alleen de lokaal ondersteunde stemklassen `GTP`, `LMP2`, `GT3` (plus legacy `HPD`, `GT1`, `GT2`). Laat deze array leeg als de officiële klassen niet expliciet en inhoudelijk aan de lokale autoselectie zijn gekoppeld; het event blijft dan zichtbaar maar activatie wordt database-side geblokkeerd. Gok bijvoorbeeld niet dat een historische `HPD`-klasse automatisch `GTP` betekent.

## Lokale activatie-mapping (klasse + auto's)

De activatie-RPC (`endurance_activate_iracing_slot`) is fail-closed: een event is pas te activeren wanneer het **expliciet** een geldige lokale mapping heeft:

- `localClassIds` — niet-leeg en een subset van `GTP/LMP2/GT3/HPD/GT1/GT2`;
- `localCarMap` — per officiële `sourceKey` de lokale 3SM auto-ID (uit de RPC-whitelist);
- **elke officiële auto** in `cars` moet een `localCarId` hebben die in `local_car_ids` zit;
- elke toegestane auto hoort bij een lokaal gemapte klasse;
- elke lokale klasse heeft minstens één toegestane auto (geen lege stemkeuze).

De sync schrijft `local_class_ids` uit `localClassIds` en leidt `local_car_ids` + per-auto `localCarId` af uit `localCarMap`. Zonder mapping blijft `local_class_ids`/`local_car_ids` leeg en blokkeert de activatie — dat is het bedoelde fail-closed gedrag.

**Status (2026-08-15):** alle acht endurance-series hebben een volledige lokale mapping gekregen in `ENDURANCE_IRACING_SEASON_MAP_JSON` en zijn daarmee actieveerbaar:

| Serie | `localClassIds` |
|---|---|
| IMSA Endurance Series | `GTP, LMP2, GT3` |
| Global Endurance Tour | `GTP, LMP2, GT3` |
| GT Endurance Series by Simucube | `GT3` |
| Nürburgring EC | `GT3, GT4, TCR, PCUP, M2` |
| Creventic | `GT3, GT4, PCUP` |
| Production Endurance | `M2, PROD` |
| IMSA Michelin Pilot | `GT4, TCR` |
| IMSA Sportscar | `GT4, LMP3` |

De lokale klassen-whitelist is uitgebreid met `GT3`→`GT4`,`TCR`,`PCUP`,`M2`,`LMP3`,`PROD` in
`endurance_activate_iracing_slot` + `endurance_guard_iracing_registration_car`
(migratie `20260815120000_endurance_iracing_class_catalog_expansion.sql`, met rollback).
De andere series (Nürburgring EC, Creventic, Production Endurance, Michelin Pilot,
Sportscar) waren vóór deze migratie fail-closed omdat hun auto's buiten de
oorspronkelijke GTP/LMP2/GT3-whitelist vielen. Losse special events (bv. Suzuka,
Petit Le Mans) gebruiken rauwe feature-artwork auto-sourceKeys en worden apart
gemapt. Na een wijziging in de SEASON_MAP: `docker compose up -d --force-recreate functions` (env-recreate) en de sync opnieuw draaien.

**Losse special events (2026-08-15):** Portimão 1000 is volledig actieveerbaar
(`HPD/GT1/GT2` + 4 auto's via `localCarMap`, 5 exacte slots). De andere losse
specials (Suzuka 1000km, Britcar 24HR, Petit Le Mans, Bathurst 1000, 8 Hours of
Indianapolis) blijven `date_only` omdat iRacing er geen exacte sessietijden/
season-record voor publiceert (alleen datumbereiken); de activatie-RPC eist een
geldig slot + sessieduur, dus die kunnen fail-closed niet geactiveerd worden
zonder dat er exacte tijden beschikbaar komen (nooit gokken).

Voorbeeld serie-mapping (geen secret) — elke individuele race wordt 1 catalog-event:

```json
[{
  "kind": "series",
  "seasonId": 6310,
  "seriesId": 419,
  "localClassIds": ["GTP", "LMP2", "GT3"],
  "localCarMap": {
    "acura-arx-06-gtp": "acura-arx-06",
    "bmw-m-hybrid-v8-evo": "bmw-m-hybrid-v8",
    "cadillac-v-series-r-gtp": "cadillac-v-series-r",
    "ferrari-499p": "ferrari-499p",
    "porsche-963-gtp": "porsche-963",
    "dallara-p217": "dallara-p217"
  },
  "seed": {
    "sourceKey": "iracing:2026:imsa-endurance-series",
    "year": 2026,
    "name": "IMSA Endurance Series",
    "teamEvent": true,
    "officialUrl": "https://www.iracing.com/special-events/"
  }
}]
```

GT3-auto's mappen 1-op-1 (officiële `sourceKey` = lokale ID, bv. `mercedes-amg-gt3-2020`); GTP-auto's hebben in iRacing een `-gtp`/`-evo`-suffix dat lokaal ontbreekt en worden expliciet vertaald.

De serie-logo's zitten hash-bewezen in `public/endurance-assets/official/` en worden in
de frontend per serie via source_key-prefix gekoppeld.

Season-ID's worden expres niet uit namen gegokt. Pas de mapping aan wanneer iRacing een nieuw event/schedule publiceert.

## Handmatige controle

```bash
ENDURANCE_IRACING_SYNC_URL='https://api.example/functions/v1/iracing-special-events-sync' \
ENDURANCE_IRACING_SYNC_TOKEN='...' \
bash scripts/sync-iracing-endurance-events.sh
```

Een ingelogde `super_admin` kan de Edge Function ook handmatig met diens Supabase access-token aanroepen. De service-role key is nooit schedulercredential.

Controleer daarna `endurance_iracing_sync_runs`: `status`, tellingen en `error_summary`. Bij `partial` blijven eerder bekende slots staan.

## Planning

Voorkeur op de bestaande host: de meegeleverde systemd-timer draait **dagelijks** 04:15 `Europe/Amsterdam` (met `RandomizedDelaySec=5m`). De dagelijkse frequentie laat de losse special events zichzelf automatisch activeerbaar maken zodra iRacing exacte sessietijden publiceert (zonder wekelijks te wachten). Gebruik een root-only `EnvironmentFile` met mode `0600`. De servicetemplate draait standaard als root om dit envbestand te lezen; stel via een systemd drop-in pas `User=`/`Group=` in nadat het echte hostserviceaccount en diens leesrechten zijn bewezen. Activeer de timer pas na een handmatige groene run in de doelomgeving. Na het wijzigen van het schema: `systemctl stop`, `reset-failed` en `start` de timer (i.p.v. alleen restart) zodat systemd de volgende `NextElapse` correct herberekent.

## Uitschakelen en rotatie

- timer stoppen/disable; de laatste goede catalogus blijft beschikbaar;
- `ENDURANCE_IRACING_SYNC_TOKEN` in Edge-runtime en host-env tegelijk roteren;
- nooit Authorization-headers of envbestanden loggen.

## Het lopende seizoen wordt automatisch gevolgd (sinds 21-10-2026)

De synchronisatie gebruikt het `seasonId` uit de seizoenskaart niet meer als vast
nummer, maar als **terugval**. Per ronde zoekt hij via de `seriesId` van dezelfde
kaart op welk seizoen iRacing nu publiceert, en gebruikt dat voor de kalender, het
rooster en het jaartal van de rijen.

Wat dat betekent voor het onderhoud:

- **Het jaarlijkse bijwerken van de `seasonId`'s is niet meer nodig.** De kaart
  wijst na een seizoenswissel vanzelf naar het nieuwe seizoen.
- **`seriesId` is verplicht** voor elke entry met `"kind": "series"`. Ontbreekt
  die, dan weigert de functie te starten met `seriesId ontbreekt bij een
  serie-mapping` — dat is bewust: zonder anker zou de kalender stil verouderen.
- **Combined-series volgen bewust niet.** Die beschrijven één seizoensbreed event
  met een begin- en einddatum uit de kaart; een kalender uit een ander seizoen
  valt buiten dat venster. Voor die series blijft handmatig onderhoud nodig.
- **Een rij waar al een 3SM-event aan hangt wordt nooit overschreven.** De
  eventsleutel bevat week en circuit, niet het seizoen, dus bij een herhaling
  blijft de bestaande rij staan en verschijnt er een waarschuwing in de run. Dat
  is geen fout: de run blijft `success`. Lost het op door het oude event te
  ontkoppelen of de sleutel te herbouwen.

Het signaal `season_mapping: ... series volgt het lopende seizoen niet` betekent
dat er voor die serie geen lopend seizoen gevonden is. Dat hangt aan het seizoen
en niet aan het kalenderjaar, zodat een seizoen dat over de jaarwisseling loopt
geen valse melding geeft.

## Seizoenswissel en bewaking

- Een gepubliceerde serie wordt opgezocht op `seriesId`, ook voor gecombineerde
  series. Een niet-gepubliceerd seizoen wordt als ontbrekende dekking gemeld;
  het oude schema wordt niet opnieuw geïmporteerd en bestaande races blijven staan.
- Nieuwe races krijgen een seizoen-gebonden sleutel. Een legacy-rij voor exact
  hetzelfde officiële `season_id` behoudt zijn ID en koppelingen. Geen nieuwe
  edities op bestaande inschrijvingen schrijven.
- De sync leest officiële tijden terug uit de database en telt komende kaarten
  pas na de import. `date_only` betekent dat exacte tijden ontbreken; nooit
  tijden genereren uit alleen een datum. De overeengekomen Special Events-selectie
  blijft onveranderd.
- De onafhankelijke read-only `scripts/monitor-iracing-endurance-sync.py` controleert
  timer, ouderdom, status, waarschuwingen en leeg resultaat. `--report-only` leest
  zonder lokale alertstatus te wijzigen. In Hermes als no-agent-script haalt hij
  alleen het journaal op en meldt veranderingen, herstel, of na 24 uur een herinnering.
- Release: controleer de hash van de live Edge-bestanden vóór wijziging, maak
  een backup van `index.ts`, `discovery.ts` en `normalize.ts`, en herlaad alleen
  `functions`. Verifieer één run via de bestaande timerdienst en vergelijk de
  importstatus, werkelijk zichtbare slots en opgeslagen gekoppelde races. Bij
  regressie herstel de bestanden uit de backup en herlaad dezelfde functiecontainer.

## Voorlopige raceweken vóór de API-publicatie

Voorlopige rondes krijgen gewone kaarten; geen inschrijf-, interesse- of activatieacties.
De ingebouwde seed is een gecontroleerde kopie van het iRacing-PDF voor 2027 S1:
36 rondes in vier teamseries. Solo-series zonder `Team racing` tellen niet mee.
114 voorlopige tijden uit de GMT-regels in de seriekoppen, gekoppeld aan de werkelijke
Week-datum. De klok onder het circuit is simulatietijd en wordt genegeerd. Alleen bekende patronen
met passende weekdag leveren UTC-tijden op; onbekend blijft datum-only met een waarschuwing.
De app toont Nederlandse tijd en sorteert op de eerstvolgende start. Verlopen tijden vervallen
ook bij een geopend venster. De voorlopige tijden blijven buiten de officiële slots en database.
Een actief exact slot in dezelfde serie en week vervangt de voorlopige kaart.

De onafhankelijke previewtaak leest uitsluitend het officiële publieke `SeasonSchedule.pdf`.
De officiële slotimport blijft ongewijzigd. De bestaande kalenderbewaker controleert ook
PDF-timer, resultaat, ouderdom, bron en ontbrekende tijden. Werk bij uitrol zowel het script op
3sm-web als de lokale kopie van de kalenderbewaker bij. Test `--report-only` vóór activering. De previewtaak publiceert uitsluitend
`/var/www/3sm/downloads/iracing-endurance-preview.json`, atomisch en buiten de release-rsync.
Bij een onleesbaar/oud PDF blijft het bestaande bestand intact en wordt de service rood; de app
heeft daarnaast de seed tot de betreffende weken verlopen. Het vaste PDF kan tijdens week 13 nog
niet de komende seizoenspreview bevatten; de forumpublicatie is login-afgeschermd.

Uitrol op 3sm-web na akkoord: plaats het script in `/opt/3sm-iracing-preview/`, maak daar
een Python 3.12-omgeving (hergebruik de aanwezige `venv`) en installeer daarin `pymupdf==2.2` (geteste versie). Installeer de bijbehorende
`.service` en `.timer` uit `scripts/systemd/` in `/etc/systemd/system/`. Bevestig dat de webserver het
JSON-bestand serveert met HTTP 200 en correcte bytes, en dat de timer actief is. Een lege bronrun
is geen groene proef: verifieer dat de laatste preview niet wordt overschreven. Voor de initiële
2027 S1-weergave volstaat de ingebouwde seed. Rollback: stop/disable uitsluitend de previewtimer,
verwijder alleen diens JSON, en pin de vorige siterelease terug indien ook de UI terug moet.
