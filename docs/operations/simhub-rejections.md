# SimHub: afgekeurde frames en ontbrekende overlaybinding

## 2C — nulmeting, geen uitrol

14 december 2026 09:30 UTC tot 17 december 2026 09:30 UTC. Alleen-lezen geteld op `3sm-docker` in `supabase-kong`: POST op het exacte pad, gegroepeerd naar status en antwoordgrootte. Geen payloads, adressen, tokens of apparaatkenmerken bewaren. Aantallen zijn verzoeken, niet unieke frames, apparaten of retries.

| Pad onder `/functions/v1/` | HTTP | Aantal | Kong-antwoordbytes |
| --- | ---: | ---: | ---: |
| simhub-ingest-v3 | 422 | 20.917 | 47 |
| simhub-overlay | 409 | 12.512 | 41 |

- Alle 422's vielen op 14 en 15 december; laatste uur met afwijzingen: 15 december 21:00–22:00 UTC. In hetzelfde venster beginnen de nog aanwezige `supabase-edge-functions`-logs pas op 16 december in het uur 06:00 UTC. Geen overlappende `payload afgekeurd`-redenen. Het antwoordformaat past bij `invalid_payload`; protocol, veld en versie zijn niet te herleiden uit de grootte. `07d3ce32` behandelt ongeldige tegenstandermetadata, maar bewijst geen oorzaak of live hersteltijd. Geen validator versoepeld. Bij herhaling direct per UTC-uur afzetten tegen vaste categorieën uit `context.ts`; tel ontbrekende of onbekende redenen apart. Geen vrije fouttekst exporteren.
- `simhub-overlay/index.ts` geeft alleen bij `not_bound` een 409. De actieve SQL-functie `simhub_overlay_snapshot` geeft die code als de effectieve binding geen event of team oplevert. Een geldig apparaattoken garandeert geen teamplanning. Dit is geen ingest-replay, storing of reden om opnieuw te pairen. Geen individuele antwoordbody onderzocht.

## Connectorbeleid

- V3 plaatste geen identiek frame opnieuw: bij de volgende gelegenheid maakt de connector een nieuwe momentopname. Na drie HTTP 422-antwoorden in dezelfde transportsessie wacht de centrale zender minimaal twee seconden vanaf het antwoord, vanaf het vierde vijf seconden. Een andere HTTP-status of een nieuwe transport-ID breekt de reeks. De normale minimuminterval en één gelijktijdige verzending blijven gelden. Beide V3-paden gebruiken dezelfde poort, vóór capture en sequentieverhoging. Geen extra timer, geen wijziging aan lokale bridge, authenticatie, ACK, heartbeat of UI. Afweging: minder samples tijdens aanhoudende afwijzing; ook het eerste geldige frame kan daardoor later komen. Geen claim dat alle geweigerde frames vermijdbaar waren.
- Alleen een overlay-409 met `not_bound` wist het plan uit geheugen en verwijdert de schijfcache waar mogelijk. Volgende controle na minimaal 30 seconden, zonder een bestaande langere wachttijd te verkorten. Normaal 5 s in de auto, 15 s in sessie, 60 s daarbuiten. Nieuwe koppeling mag direct controleren; oude antwoorden mogen cache of wachttijd niet wijzigen. Een serverbinding zonder tokenwissel wordt pas bij de volgende controle zichtbaar. Geen wijziging aan het dashboard of de propertynamen.

## Bufferbesluit en controle

Geen FIFO of schijfbuffer voor live frames of mislukte overlayverzoeken. Een oud frame kan de laatste toestand, volgorde en pitovergangen vervalsen. Niet herdateren, hernummeren of opnieuw aanbieden. Na uitval alleen een verse capture. Losse bewijsrijen behouden hun bestaande begrensde mechanismen: `MeasurementOutbox` (standaard 64 events, 32 rondes, 512 KiB, backoff tot 60 s) en `ObservationLedgerStore` (maximaal 1 MiB), met hun eigen identiteit en bevestiging. Geen extra historische aanvulling.

Lokaal: `dotnet run -c Release -- --only-rejections` in `tools/simhub-plugin/3SM.EnduranceConnector.DiagnosticsTests`, daarna zonder selector. De klok- en HTTP-proef controleert herstel, inactiviteit, cache, late antwoorden en beide zenderkoppelingen; geen live rit. Voor vrijgave afzonderlijk Windows-build, normale update en passieve praktijkcontrole: verse 202 na herstel, geldige planning na binding en geen oude planning na ontbinding. Vergelijk afwijzingen én succesvolle verzoeken per UTC-uur met gelijke logdekking; minder verkeer alleen bewijst geen herstel. Terugweg vóór publicatie: draai de connectorcommit terug. Bij latere distributie het bestaande getekende release- en herstelproces volgen; nooit andere bytes onder dezelfde versie aanbieden.
