# Tyre Intelligence – offline bewijs en vrijgavepoorten

Basis `75336a7749c7e2103655411cb3c7ec1265271dcd`. Geen productie-GO, geen migratie. Geen aanpassing aan de UI, de bestaande racecron of het rijadvies.

## Reproduceren

- `node --test scripts/tyre-intelligence/*.test.mjs` – synthetische intervallen, voorspellingen en replay.
- `deno test --no-lock --cached-only --deny-net --allow-env --allow-read supabase/functions/simhub-ingest-v3/` – echte handler met gesimuleerde transportlaag. Vereist lokale dependencies.
- Alleen als bevoegde operator, vanuit de repo, met `set -o pipefail`: `ssh 3sm-docker 'docker exec -i supabase-db psql -XqAt -U postgres -d postgres -v ON_ERROR_STOP=1' <scripts/tyre-intelligence/source.sql | node scripts/tyre-intelligence/replay.mjs`. Controleer de hele pipeline-exit. Niet opslaan, loggen of samenvoegen: groepsnummers gelden binnen één snapshot. SQL leest maximaal 30 dagen; alleen geaggregeerde einduitvoer delen. Geen terugvulling.

## Betekenis

De server koppelt toestemming, eigenaar, apparaat, rijder, auto, baan/layout, compound en sessietype. Een wisseling of ontbrekend bewijs splitst de reeks. De connector telt voltooide ronden in de meting en de actuele ronde in de samenvatting. In de replay wordt de eerste waarde daarom één hoger. De connector schrijft positieve pit-/rijderwisselvlaggen en laat negatieve leeg; eis daarnaast complete, geldige en eenduidig gekoppelde binnenronden. In dit contract is een rijdernaam geen UUID. Een `sim_refresh` mag maximaal 25 ms na de frametijd liggen (lokale empirische grens); een herhaling is geen nieuw anker.

Een tellerstap vanaf een positieve stand plus een verse stijging tijdens het bezoek kan een wiel opnieuw ankeren, niet automatisch de andere drie. 0 naar 1 kan initialisatie zijn. Een onbekende stop verbreekt het bewijs; zonder onafhankelijke bevestiging van een tankstop bewijst een gelijke teller geen setcontinuïteit. Geen aanname van 100%.

Per wiel: procentpunt per ronde, minimaal drie ronden, gewichten begrensd op acht ronden. Vergelijk met de gewone mediaan, maximaal dertig beschikbare eerdere intervallen, minimaal drie uit twee andere sessies. Brandstof in liters, niet kilogrammen; baantemperatuur en gemiddelde absolute laterale versnelling alleen indien beschikbaar, geen directe meting van rijstijl. Een bevestiging achteraf kan later trainingsbewijs vormen maar levert geen score op voor een destijds onbekend startanker. De API bevriest in geheugen; replay is geen duurzame uitgifte van een live voorspelling.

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
