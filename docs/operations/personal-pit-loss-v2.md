# Persoonlijk pitverlies v2 — servercontract

`20261216143500_personal_pit_loss_v2.sql` onder `supabase/migrations/` voegt een privé-tabel en een AFTER-trigger op `public.simhub_telemetry_latest` toe. Geen backfill, nieuwe ingest-aanroep, model of koppeling aan advies. V1 blijft apart: zijn rijen missen de vereiste lay-out- en racesleutel. De gelijknamige rollback onder `supabase/rollbacks/` verwijdert de v2-functies, trigger en **alleen de v2-historie**.

## Grens met v1 en rollback

De bestaande v1-trigger vereist nu ook het observatieverzoek, `isInCar` en dezelfde sterke `observedSessionId` als v2. `pitwall_set_pooling` maakt geen persoonlijk beleid aan: zonder beleidsrij heeft uitzetten geen effect en geeft aanzetten `missing_policy`. Expliciet aanzetten verhoogt zo nodig de beleidsversie naar 2; eerdere versiegebonden metingen kunnen daardoor buiten selectie vallen. Het verandert geen persoonlijke leerrechten.

`20261216143700_pitwall_self_owner.sql` projecteert alleen de eigen account-ID bij een overeenkomst met het geselecteerde frame, anders null. De SHA-256 van `pg_get_functiondef` moet vóór uitvoering exact overeenkomen met de migratie; bij afwijking stoppen, niet de controle overslaan. Draai bij herstel eerst de gekoppelde rollback van deze projectie.

De bestaande v1-trigger blijft gescheiden van v2. Op `pit_visits` zelf maakt een BEFORE-trigger bij elke insert `stretch_seconds` leeg, ook bij rechtstreeks gebruik van `ingest_pit_visits`. De v1-route bewaart alleen bruto bezoeken onder actief beleid. Een update kan geen stretch toevoegen. Dit verandert het genormaliseerde latest-frame zelf niet. De nieuwe stretch komt uitsluitend in de persoonlijke **leerhistorie** van v2, nooit in het circuitgemiddelde.

De bestaande tekst-RPC’s behouden parameters, defaults, rechten en antwoordvorm. Privéviews controleren bij lezen eigenaar, apparaat, verloop, intrekking, beleid en retentie. Circuitdeling vereist `pooling_enabled` bij opname én bij lezen; nieuwe rijen dragen `capture_policy_version` en `pool_at_capture`. Historische v1-rijen blijven staan, maar zonder bewijs van delen bij opname tellen ze niet mee voor het circuit. Persoonlijk leren vereist geen pooling. Een onbekende tabelverwijzing in de bestaande lezers breekt de migratie af.

**Eerst de nieuwe producent stoppen en resterende frames afhandelen vóór volledige rollback.** De rollback herstelt de oude lezers en trigger, verwijdert de twee extra beleidskolommen en laat v1-rijen staan. Daarmee gelden weer de oude, ruimere deelregels en kan v1 opnieuw stretches opnemen. Gebruik de volledige rollback dus niet als privacyschakelaar. Beoordeel vooraf de gevolgen voor bewaarde bruto bezoeken.

De offline test gebruikt de account- en runtime-DDL uit de migraties, de echte pooling- en apparaatconstraints, de v1-functies en beide triggers. De upsert draait als `service_role` op een minimale latest-tabel; dit is geen volledige `simhub_persist_v3`- of productieproef.

## Invoer voor de test

`node --test supabase/tests/personal-pit-loss-v2.test.mjs` gebruikt uitsluitend PGlite in geheugen. Optioneel: `PIT_VISITS_JSON=/pad/naar/bezoeken.json node --test supabase/tests/personal-pit-loss-v2.test.mjs`. Het bestand bevat de JSON-array uit het **geparseerde** `pitVisits`-veld, niet de hele envelop. Gebruik een of meer geaccepteerde bezoeken met minstens één geldige stretch. De test hergebruikt de ongewijzigde array in drie aparte testraces; dit bewijst de koppeling, niet drie echte metingen.

- De latest-rij levert `device_id`, `owner_user_id`, `received_at` en dezelfde `sequence`, `session_id`, `current_driver_id`, `car_id` als het genormaliseerde frame. Het apparaat moet bij deze eigenaar horen en mag niet ingetrokken of verlopen zijn.
- `v3_normalized`: `protocolVersion: 3`, door Edge gezette `observationPolicyRequested: true`, `sequence`, niet-lege `transportSessionId`, `identity.currentDriverId` en `identity.carId` (tekst), `identity.trackId` (positieve JSON-integer t/m 2147483647), `session.sessionType: Race`, `session.isInCar: true` en sterke `session.observedSessionId` volgens `BuildObservedSessionId`: `sim-`, `sub`/`event`/`uid`, positief nummer, `-s` en sessienummer. `trackConfig` is geen sleutel. De trigger ziet de genormaliseerde identiteit na de bestaande pace-verwerking, niet de ruwe SDK-waarden.
- `pitVisits` (1–50): numerieke `entryPct` en `exitPct` (0–1, verschillende punten; 1 = 0), `laneSeconds` (3–300), `standingSeconds` (0–180, kleiner dan lane), `stretchSeconds` (null/afwezig of positief en kleiner dan lane), `jumped: false`, `skipped` null/afwezig. Alleen de connector kan de onderliggende groene passages verifiëren. Zonder bezoek-ID geldt binnen één eigenaar/rijder/auto/trackId/race dezelfde combinatie van pitpunten en lane-tijd als retry, ook na opnieuw verbinden.
- `runtime_settings.capture_enabled` en `observation_enabled`, plus `account_policy.capture_enabled`, `personal_fit_enabled` en `serving_enabled` zijn vereist. Lezen controleert opnieuw apparaat, beleid, versie, `updated_at` en `retention_source_days`. Bij nieuwe opname wordt per sleutel opgeruimd tot maximaal 50 recente bezoeken. Verlopen rijen van inactieve sleutels worden niet geserveerd; er is geen nieuwe periodieke opruimtaak. Bij lockconflict mag de optionele opname vervallen.

## Lezen

Alleen `authenticated` kan `public.pitwall_pit_loss_learned_v2(p_car text,p_track_id integer,p_driver text)` uitvoeren, uitsluitend voor `auth.uid()`. `source`: `unauthenticated`, `missing_context`, `none`, `insufficient` of `personal`. `samples` telt de grootste groep gepaarde bezoeken met onderling maximaal 0,01 ronde verschil per pitpunt, ook over start/finish. Bij gelijke grootte wint de recentste groep.

`lastLaneSeconds` en `lastStandingSeconds` horen bij het laatste geldige bruto bezoek. Vanaf drie gepaarde bezoeken zijn `laneSeconds`, `standingSeconds`, `stretchSeconds` en `lossSeconds` medianen van de groep. Netto is de mediaan van **lane − stretch per bezoek**; stilstand zit al in lane. `lastLossSeconds` verschijnt alleen als het laatste bezoek zelf tot die groep behoort. Onbekende tijden zijn JSON-null.
