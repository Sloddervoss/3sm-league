# Tyre Intelligence – offline bewijs en vrijgavepoorten

Basis `75336a7749c7e2103655411cb3c7ec1265271dcd`. Geen productie-GO, geen migratie. Geen aanpassing aan de UI, de bestaande racecron of het rijadvies.

## Reproduceren

- `node --test scripts/tyre-intelligence/*.test.mjs` – synthetische intervallen, voorspellingen en replay.
- `deno test --no-lock --cached-only --deny-net --allow-env --allow-read supabase/functions/simhub-ingest-v3/` – echte handler met gesimuleerde transportlaag. Vereist lokale dependencies.
- Alleen als bevoegde operator, vanuit de repo, met `set -o pipefail`: `ssh 3sm-docker 'docker exec -i supabase-db psql -XqAt -U postgres -d postgres -v ON_ERROR_STOP=1' <scripts/tyre-intelligence/source.sql | node scripts/tyre-intelligence/replay.mjs`. Controleer de hele pipeline-exit. Niet opslaan, loggen of samenvoegen: groepsnummers gelden binnen één snapshot. SQL leest maximaal 30 dagen; alleen geaggregeerde einduitvoer delen. Geen terugvulling.

## Betekenis

De server koppelt toestemming, eigenaar, apparaat, rijder, auto, baan/layout, compound en sessietype. Een wisseling of ontbrekend bewijs splitst de reeks. De connector telt voltooide ronden in de meting en de actuele ronde in de samenvatting. In de replay wordt de eerste waarde daarom één hoger. De connector schrijft positieve pit-/rijderwisselvlaggen en laat negatieve leeg; eis daarnaast complete, geldige en eenduidig gekoppelde binnenronden. In dit contract is een rijdernaam geen UUID. Een `sim_refresh` mag maximaal 25 ms na de frametijd liggen (lokale empirische grens); een herhaling is geen nieuw anker.

Een tellerstap en stijging bewijzen ook samen geen montage of generatie van het gemeten profiel. 0 naar 1 kan initialisatie zijn. Een onbekende stop verbreekt het bewijs; zonder onafhankelijke bevestiging van een tankstop bewijst een gelijke teller geen setcontinuïteit. Geen aanname van 100%.

Per wiel: procentpunt per ronde, minimaal drie ronden, gewichten begrensd op acht ronden. Vergelijk met de gewone mediaan, maximaal dertig beschikbare eerdere intervallen, minimaal drie uit twee andere sessies. Brandstof in liters, niet kilogrammen; baantemperatuur en gemiddelde absolute laterale versnelling alleen indien beschikbaar, geen directe meting van rijstijl. Een bevestiging achteraf kan later trainingsbewijs vormen maar levert geen score op voor een destijds onbekend startanker. De API bevriest in geheugen; replay is geen duurzame uitgifte van een live voorspelling.

## Privédiagnose fysieke band per wiel (alleen offline)

`collect(rows, {diagnoseCycles:true}).tyreCycles` geeft per invoerblok in dezelfde volgorde een lijst per afgesloten bezoek en wiel. Geen CLI-uitvoer, SQL-bron, live SDK-claim, opslag, training, score of advies. Zonder expliciete opt-in blijft ook de vorm van `collect` gelijk. Gebruik alleen lokale synthetische gegevens; de diagnose bevat tijden en is niet voor publicatie.

Optioneel `row.wheelVisits`: lijst onafhankelijke verklaringen van **uitgevoerde** service. De producent moet per wiel de inkomende meting en de volledige historie vanaf `from` tot en met uitrit kunnen attesteren, inclusief afwezigheid van andere wissels, gaten of overdrachten. Geen afleiding uit een verzoek, globaal antwoord, teller, stijging of deze replay. De broncode controleert consistentie, niet de waarheid van die verklaring. Geen gevalideerde leverancier bekend. Voorbeeld van één record uit `scripts/tyre-intelligence/tyrecycle.test.mjs`:

```json
{"kind":"race","group":1,"session":"example","epoch":"abababababababababababababababab","wheel":0,"from":0,"entry":1,"incoming":2,"exit":3,"complete":true,"source":"executed_service","measuredAt":241000,"serviceAt":242000,"knownAt":243110,"action":"replaced","brandNew":true}
```

- Binnen één vooraf afgebakend blok (o.a. auto, rijder, sessie): exacte `kind/group/session`, epoch, wielindex zoals `zones` (0–3), unieke combinatie `entry/wheel`. `from` is de vorige uitrit of eerste baseline; `entry`, `incoming`, `exit` zijn de exacte framesequenties van inrit, één verse meting in de pit en uitrit. Unieke sequenties, oplopende ontvangst (gelijk mag), aaneengesloten sequenties voor continuïteit. Geen koppeling tussen blokken. Generatienamen zijn uitsluitend lokaal per blok en wiel, geen fysieke serienummers.
- Tijden in gehele ms op dezelfde tijdas. `measuredAt` is exact de meettijd van alle drie tegelijk ververste zones (bestaande versheidscontrole, maximaal 5 s oud); strikt vóór `serviceAt` (uitgevoerde wissel of bevestigd behoud), uiterlijk op uitrit. `knownAt` is beschikbaarheid van het complete bewijs, vanaf uitrit tot maximaal 600 s na uitritontvangst. `incoming.availableAt` omvat ook uitrit en ontvangst/bevestiging; `availableAt` op het bezoek omvat ook benodigd eerder bewijs en binnenronden. `complete:true` en `source:"executed_service"` verplicht.
- Eerst `incoming` met werkelijk gemeten zones en minimum op `generation`, ook zonder gemeten start. Daarna `action` (`retained`, `replaced`, `unknown`), `brandNew` expliciete boolean, alleen waar bij bevestigde gloednieuwe vervanging. `outgoing:null` verbreekt het spoor. Ontbrekend, dubbel, tegenstrijdig of onderbroken bewijs nooit overbruggen. Een tellerstap of gewijzigde totaalteller bij behoud blokkeert de uitgaande koppeling; een globaal `none`/`fuel` conflicteert met vervanging. Een nieuwe montage krijgt geen gemeten beginwaarde.
- `interval` vergelijkt opeenvolgende bewezen bezoekminima op dezelfde band (procentpunt per ronde); ook korte afstanden blijven diagnostisch. Binnenronden moeten uniek, schoon en tijdig afgebakend zijn. `estimate` rekent apart vanaf theoretische 100 bij bewezen gloednieuwe montage, met de uitritronde als afstandsreferentie. A na vier ronden 94, vier nieuw; B twee later 97, behouden; C twee later 94: A→B geen gemeten paar, B→C gemeten 1,5 pp/ronde; theoretisch vanaf A eveneens 1,5. Geen wijziging van de reguliere leergrenzen.

Bij de diagnose gelden ook deze controles:

- Binnen dezelfde scope, epoch en wiel zijn `incoming`, `measuredAt` en `exit` elk uniek. Hergebruik met een andere `entry` blokkeert de koppeling, ongeacht volgorde. Alleen gedeelde `from` is geen bezoekidentiteit.
- Toets binnenronden aan de frametijden én de actuele ronde van elk tussenliggend frame (`started ≤ tijd < ended` voor dezelfde ronde). Inrit en uitrit hoeven niet in dezelfde ronde te vallen.
- Een bevestigde globale bandenwissel (`tyres` of `both`) en vier verklaringen van behoud spreken elkaar tegen. Blokkeer dan de uitgaande koppelingen, niet de bewezen inkomende metingen. De tegenspraak is pas bekend na de laatste verklaring en bevestiging. Een bewezen deelwissel blijft mogelijk.

### Eerste gemeten eindprofiel (alleen offline)

Lees `collect(rows,{diagnoseCycles:true}).tyreCycles.flat().map(r => r.firstEndpoint).filter(Boolean)` op één volledige synthetische snapshot. Dit is een afzonderlijk evaluatiedoel, geen leerinterval. Alleen na bewezen `replaced` én `brandNew:true` op A telt de verse inkomende meting op het direct volgende bezoek B. B mag daarna zelf vervangen of een onbekend vertrek hebben: dat verandert de bewezen aankomst niet. Geen herstel via C bij een onzekere aankomst op B, geen cumulatieve tweede uitkomst bij behoud. Een nieuwe montage op B kan wél een eigen doel krijgen op C.

- Binnen één snapshot en `kind/group/session/epoch/wheel` telt dezelfde montage (`mountExit`, uitritsequentie A) één keer (`duplicate_endpoint`). Controleer elk afgesloten bezoek, ook in een los voor- of achterstuk. Inrit, uitrit, waargenomen `incoming` en `measuredAt` en bewezen `serviceAt` identificeren elk het bezoek; `from` is geen zelfstandige sleutel.
- Tegenstrijdige bezoekgegevens op A of B, afwijkend vertrek op A of afwijkende uitkomsten voor dezelfde montage schrappen het doel (`conflicting_endpoint`), ongeacht blokvolgorde. Alleen een afwijkende vertrekbeslissing op B raakt een eventuele B→C, niet A→B. Fragmenten leveren uitsluitend een veto: nooit bewijs of een paar samenstellen uit meerdere blokken. Geen garantie van identiteit over snapshots.
- Context A: `serviceAt`, `exitAt`, `startFuel` bij uitrit, `startAvailableAt` inclusief bewijs. Dat bewijs moet strikt vóór de meettijd van B beschikbaar zijn, anders `endpointReason: late_mount`. Bij ontbrekende of ongeldige binnenronde blijft `reason: lap_coverage` gelden.
- B: `incoming` (sequentie), `measuredAt`, de drie gemeten `zones` in bronvolgorde en hun minimum `remaining` in procent. Een minimum van 100 blijft uitsluitend in de bezoekmeting (`full_scale`). Geen ingevulde startwaarde, `estimate` of `rate` in dit doel. `availableAt` wacht ook op ontvangst, bevestigingen en binnenronden. `lineCrossings` telt de gepasseerde lijnen van uitrit A tot meting B, ook nul; geen gereden afstand, geen vooraf bekend plan. Pitdelen en een gevalideerde praktijkbron ontbreken. Geen score, advies of wijziging aan reguliere uitvoer.

## Poorten

- PASS lokaal op `d6c2eace`: 64 Node-tests, inclusief de grens tussen meettijd en ontvangst bij late stopbevestiging. 9 Deno-tests op `950eb824`, Supabase-bestanden bytegelijk. Geen bewijs voor nauwkeurigheid.
- PASS lokale schaduwwerker op `45aa12cb`: 87 Node-tests inclusief de eerdere 64. Bij 2,5 seconden achterlopende lokale klok blijft de afgeronde database-eindtijd de ondergrens voor uitgifte. Meer dan vijf seconden verschil stopt de verwerking.
- FAIL veldbewijs: 110 raceblokken, 10.406 frames, 949 schoon gemarkeerde rondevermeldingen, nul geldige intervallen. Afwijzingen tellen wielgebeurtenissen, niet unieke stops. De oude Race-bron levert geen bewijs voor Practice/Offline Testing.
- NO-GO productie: `TYRE_SHADOW_SESSIONS_V2` blijft uit. Gecontroleerde proef vereist met echte wissel, stop zonder wissel, verse metingen en tellerstanden. Controleer apart voor Practice en Offline Testing de actieve observatiemodus en toestemming uit dezelfde persist. Geen extra opslag van die context zonder vrijgave. Bij terugkeer vlag uit en vorige Edge-versie herstellen; eerdere opslag verdwijnt niet automatisch.
- Nog nodig voor live leren: goedgekeurde periodieke uitvoering, belastingmeting, gegarandeerde opschoning bij uitval, een gecontroleerde rijproef en onafhankelijk gemeten fouten per wiel versus referentie. Geen adviespromotie op basis van synthetische tests of historische reconstructie.

## Lokale schaduwwerker (niet geïnstalleerd)

Gebruik uitsluitend als bevoegde operator, één proces tegelijk, Node 22.22.2 met experimentele `node:sqlite`. `node scripts/tyre-intelligence/worker.mjs --dry-run` leest de bron alleen-lezen en gebruikt een lege geheugendatabase. Voor opeenvolgende lokale metingen: maak een eigen besloten map buiten de repository (0700), zet `STATE` op het absolute pad en gebruik `flock -n "$STATE/lock" node scripts/tyre-intelligence/worker.mjs --once "$STATE"`. Geen cron installeren. De private variant van source.sql retourneert stabiele pseudoniemen in plaats van rangnummers. Behandel ook die gegevens als privé. Nooit bronuitvoer loggen. De lokale SQLite-database (0600) bewaart voorspellingen, referentiewaarden en fouten, geen frames. Het uitschakelen van de worker is geen verwijdering van data.

Elke geslaagde volledige momentopname trekt scores zonder bewijs in, wist ontbrekende contexten en verwijdert voorspellingen van 30 dagen of ouder. Dezelfde start opnieuw aanbieden overschrijft geen bestaande voorspelling. Alleen een open anker van maximaal 30 seconden oud in de meest recente context kan een voorspelling krijgen. De sluitende slijtagemeting zelf moet later zijn dan uitgifte: een latere pituitgang alleen volstaat niet. Houd rekening met afwijkende bronklokken. De CLI telt wijzigingen in deze uitvoering, niet alle eerder behaalde scores. Bij fout of uitval loopt er geen opschoning; voor een permanente dienst is afzonderlijke bewaking en een verwijderprocedure vereist. De huidige batch leest steeds het volledige toegestane venster; niet zonder belastingproef op een korte timer zetten.

De integratietest gebruikt synthetische sessies: vier uitgiften, nul dubbele uitgiften, vier scores bij een latere meting, vier verwijderingen bij intrekking. De lokale proef met echte brongegevens had nul uitgiften en nul scores. Die proeven bewijzen verschillende zaken.
