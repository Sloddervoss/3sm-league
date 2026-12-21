# Persoonlijke wielnotities — lokale kandidaat

De eigenaar kan een **afgesloten pitbezoek** achteraf beschrijven. Een passage
kan ook een drive-through zijn. V3 bewijst hier geen stilstand, montage, zijde
van een meting of uitvoering per wiel. Ook bij een afwijkend globaal antwoord
blijft de notitie uitsluitend zelfrapportage. Geen schrijfactie naar de globale
ankers en geen koppeling aan training, advies, gedeelde antwoorden of sensordata.

## Contract

Alleen `authenticated` met eigen `auth.uid()`, actief gekoppeld device en
actuele `pit_visit_grants` (account capture, personal fit en serving, runtime
capture en observation; beleidsversie 1 of 2). Pooling is niet nodig. Geen
team- of beheeruitzondering. De UI-vlag is geen SQL-autorisatie: installatie
opent de RPC's ook voor directe aanroep door bevoegde gebruikers.

- `get_personal_wheel_stops(p_device_id uuid)` geeft `{stops:[{sessionKey,
  anchorSeq,lap,exitAt,revision,wheels}]}`. Maximaal vijf recente bezoeken
  per apparaat, nieuwste eerst, ook over sessies heen. `lap` is het laagste
  beschikbare V3-rondenummer in de pit of null. `exitAt` is UTC-ontvangst van
  het eerste expliciete uitritframe, niet het tijdstip van een bandenwissel.
- `sessionKey` is een **ondoorzichtige sleutel per bezoek** (64 hextekens),
  geen transport-ID. Bewaar hem niet als groepssleutel. De server herberekent
  de sleutel uit alle bronrijen inclusief beide grenzen én de actuele generatie.
  `anchorSeq` is het
  eerste pitframe, net als bij de bestaande globale bevestiging.
- `report_personal_wheel_stop(p_device_id uuid,p_session_key text,p_anchor_seq
  bigint,p_expected_revision integer,p_wheels jsonb)` accepteert exact FL, FR,
  RL, RR met `new`, `used`, `retained` of `unknown`. Geen vrije tekst. Viermaal
  `unknown` verwijdert de inhoud; alleen de revisiemarkering blijft. Aanvang
  `revision:0,wheels:null`. Eén rij per anker. Dezelfde inhoud met huidige of
  direct voorafgaande revisie is een retry. Antwoord `{ok:true,revision}` of
  `{ok:false}`. Bij fouten geen succes aannemen. Herlees na opslaan; schrijf
  een gewijzigde keuze nooit automatisch opnieuw bij een conflict.

## Bron en levensduur

De server zoekt in `simhub_tyre_observations` naar aaneengesloten reeksen
`false → 2..600 × true → false`. Ontbrekende nummers, onbekende pitstatus,
teruglopende klokken, meer dan 15 s tussen sim- of frameklokken, een andere
binding/rijder/meetepoch of ontbrekende V3-context sluiten het bezoek uit.
Race gebruikt `shadowRaceV1`, practice en offline testing `shadowSessionV2`
met dezelfde beleidsversie. De meettijd mag gelijk blijven. Er is geen aanname
over de versheid van slijtage. De bestaande observatie-invoer verandert niet.

Ontvangst en frame moeten na koppeling, beleid en de relevante `pit_fact_cutoff_v1`
liggen. Het vroegste frame of ontvangst in de reeks begrenst de 24 uur; wijzigen
verlengt dat niet. De accountretentie is minimaal één dag. Beleidsintrekking,
herkoppeling en runtime-stop wissen via de bestaande cutoff; intrekking van
het apparaat, bronwijziging en verwijdering wissen eveneens transactioneel.
Ook tijdelijk inactief maken en een UPDATE zonder waardewijziging wissen de
notitie. Na heractivering gelden de bestaande toegangs- en tijdgrenzen; dit is
geen nieuwe toestemmingsgrens. Een bezoek kan dus terugkomen, maar na het
wissen van een notitie of intrekkingsmarkering **met een andere sleutel**.
De oude save kan dan niet als eerste invoer worden geaccepteerd. Herlees het
bezoek; de nieuwe generatie start leeg bij revisie nul.

`wheel_private.generations` bewaart daarvoor per gewiste bronversie alleen
de bronhash, een willekeurige generatie en de oorspronkelijke vervalgrens.
Geen wielkeuze, gebruikers-ID of verwijzing die bij bronverwijdering meevalt.
Herstel van exact dezelfde rijen (ook het anker) gebruikt die generatie.
De retentiewerker ruimt per aanroep maximaal de batchlimiet aan verlopen
generaties op, apart van de notities. Alleen de standaardgeneratie met lege
sleutel blijft voor de levensduur van de installatie bestaan.

Na verdringing uit de laatste vijf is geen individuele bewerking meer mogelijk;
opt-out wist nog steeds alle notities. Verlopen rijen zijn direct onzichtbaar.
`fuel_worker_retention(integer)` verwijdert ook bij inactiviteit begrensd per
uitvoering; de fysieke opruiming vereist een draaiende retentiewerker. Deze
krijgt geen leesrecht op `wheel_private`.

## Controle en terugweg

Gebruik vanuit de repository `PGBIN=/absoluut/pad/naar/bin node supabase/tests/personal_wheel_reports.mjs`.
De proef maakt een eigen cluster met alleen een Unix-socket, de schemafixture
van 21 november, gesimuleerde auth-claims, expliciete rolrechten en de relevante
vervolgmigraties tot en met `line_fuel_channel`. Geen live- of HTTP-proef.

Voor eventuele vrijgave: controleer schema-eigendom en standaardrechten, de
cutoff-triggers van `pit_facts_v1`, retentiewerker en querykosten bij echte
volumes afzonderlijk. Houd de UI uit en pauzeer retentie bij schemawissel.
Vooruit: `supabase/migrations/20261221150131_personal_wheel_reports.sql`.
Terug: gelijknamig bestand onder `supabase/rollbacks/` vóór terugdraaien van
`pit_facts_v1`. Dit verwijdert alle privénotities en revisies definitief,
verwijdert de eigen triggers en herstelt de bestaande retentiefunctie.
Herinstallatie begint leeg met een nieuwe standaardgeneratie, zodat oude
sleutels niet terugkeren. Niet herhaald toepassen zonder rollback.
